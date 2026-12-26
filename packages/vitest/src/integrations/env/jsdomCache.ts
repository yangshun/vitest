import type { Script } from 'node:vm'
import { Buffer } from 'node:buffer'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import Module, { createRequire, isBuiltin } from 'node:module'
// CommonJS modules see the native paths
import { dirname, extname } from 'node:path'
import { constants, Script as VMScript } from 'node:vm'
import { lookupPackageScopeType } from '@vitest/utils/resolver'
import { createTmpPath } from '../../node/cache/cachedModuleFile'

export interface JsdomCacheRequest {
  path: string
  entry: string
  mode: 'read' | 'write'
}

export interface JsdomCacheModule {
  file: string
  size: number
  mtimeMs: number
  ctimeMs: number
  isLatin1: boolean
  sourceLength: number
  codeCacheLength: number
  /** the code also uses `require.resolve` or passes `require` around */
  usesRequireObject: boolean
  /** specifier -> index of the cached module, or the resolved file that Node loads */
  requires: Record<string, number | string>
}

interface CjsModule {
  id: string
  filename: string
  loaded: boolean
  exports: any
  paths: string[]
}

interface CjsModuleConstructor {
  new (id: string, parent?: CjsModule): CjsModule
  _cache: Record<string, CjsModule | undefined>
  _resolveFilename: (id: string, parent: CjsModule) => string
  _nodeModulePaths: (directory: string) => string[]
}

interface LoadedModule extends Omit<
  JsdomCacheModule,
  'requires' | 'isLatin1' | 'sourceLength' | 'codeCacheLength'
> {
  source: string
  codeCache?: Buffer
  requires: Map<string, string>
  script?: Script
}

const NodeModule = Module as unknown as CjsModuleConstructor

const WRAPPER_START = '(function (exports, require, module, __filename, __dirname) { '
const WRAPPER_END = '\n})'
const HEADER_LENGTH = 8
const REQUIRE_OBJECT_RE = /\brequire\b(?!\s*\()/
const NON_LATIN1_RE = /[^\0-\xFF]/

export function unwrapSource(source: string): string {
  return source.slice(WRAPPER_START.length, -WRAPPER_END.length)
}

// V8 copies a code cache that is not aligned
function align(length: number): number {
  return Math.ceil(length / 8) * 8
}

/**
 * The file has a checksum, the length of the index, the index as JSON,
 * and then the source and the V8 code cache of every module.
 */
export function parseJsdomCache(content: Buffer): {
  modules: JsdomCacheModule[]
  readSource: (module: JsdomCacheModule) => string
  readCodeCache: (module: JsdomCacheModule) => Buffer
} {
  const indexEnd = HEADER_LENGTH + content.readUInt32LE(4)
  const modules: JsdomCacheModule[] = JSON.parse(content.toString('utf-8', HEADER_LENGTH, indexEnd))
  const offsets = new Map<JsdomCacheModule, number>()
  let offset = align(indexEnd)
  for (const module of modules) {
    offsets.set(module, offset)
    offset += align(module.sourceLength) + align(module.codeCacheLength)
  }
  if (offset !== content.length) {
    throw new Error('The jsdom cache is incomplete.')
  }
  return {
    modules,
    readSource(module) {
      const start = offsets.get(module)!
      return content.toString(
        module.isLatin1 ? 'latin1' : 'utf16le',
        start,
        start + module.sourceLength,
      )
    },
    readCodeCache(module) {
      const start = offsets.get(module)! + align(module.sourceLength)
      return content.subarray(start, start + module.codeCacheLength)
    },
  }
}

async function serializeJsdomCache(
  modules: (Omit<JsdomCacheModule, 'isLatin1' | 'sourceLength' | 'codeCacheLength'> & {
    source: string
    codeCache: Buffer
  })[],
): Promise<Buffer> {
  const { crc32 } = await import('node:zlib')
  const index: JsdomCacheModule[] = []
  const chunks: Buffer[] = []
  const addChunk = (chunk: Buffer) => {
    chunks.push(chunk, Buffer.alloc(align(chunk.length) - chunk.length))
  }
  for (const { source, codeCache, ...module } of modules) {
    const isLatin1 = !NON_LATIN1_RE.test(source)
    const content = Buffer.from(source, isLatin1 ? 'latin1' : 'utf16le')
    index.push({
      ...module,
      isLatin1,
      sourceLength: content.length,
      codeCacheLength: codeCache.length,
    })
    addChunk(content)
    addChunk(codeCache)
  }
  const serializedIndex = Buffer.from(JSON.stringify(index))
  const header = Buffer.alloc(HEADER_LENGTH)
  header.writeUInt32LE(serializedIndex.length, 4)
  const result = Buffer.concat([
    header,
    serializedIndex,
    Buffer.alloc(
      align(HEADER_LENGTH + serializedIndex.length) - header.length - serializedIndex.length,
    ),
    ...chunks,
  ])
  result.writeUInt32LE(crc32(result.subarray(4)), 0)
  return result
}

/**
 * Loads jsdom like `require` does, but takes the sources, the resolved files and the compiled
 * code from one file. The modules are in Node's own cache, so every other import of jsdom
 * or its dependencies gets the same instances.
 */
class JsdomLoader {
  private modules = new Map<string, LoadedModule>()
  private isRejected = false

  constructor(private request: JsdomCacheRequest) {
    if (request.mode === 'read') {
      this.readCache()
    }
  }

  load(): typeof import('jsdom') {
    const { entry, path } = this.request
    const exports = this.requireFile(entry, undefined, createRequire(entry))
    if (this.isRejected) {
      // V8 compiled the sources instead, the next run writes the cache again
      rmSync(path, { force: true })
    }
    this.releaseCache()
    return exports
  }

  async write(): Promise<void> {
    const modules = Array.from(this.modules.values()).filter((module) => module.script)
    const indexes = new Map(modules.map((module, index) => [module.file, index]))
    const content = await serializeJsdomCache(
      modules.map(({ script, requires, ...module }) => ({
        ...module,
        codeCache: script!.createCachedData(),
        requires: Object.fromEntries(
          Array.from(requires, ([id, file]) => [id, indexes.get(file) ?? file]),
        ),
      })),
    )
    const { path } = this.request
    const tmpPath = createTmpPath(path)
    mkdirSync(dirname(path), { recursive: true })
    try {
      writeFileSync(tmpPath, content)
      renameSync(tmpPath, path)
    } catch (error) {
      rmSync(tmpPath, { force: true })
      throw error
    }
  }

  private readCache() {
    const { modules, readSource, readCodeCache } = parseJsdomCache(readFileSync(this.request.path))
    for (const module of modules) {
      this.modules.set(module.file, {
        ...module,
        source: readSource(module),
        codeCache: readCodeCache(module),
        requires: new Map(
          Object.entries(module.requires).map(([id, target]) => [
            id,
            typeof target === 'number' ? modules[target].file : target,
          ]),
        ),
      })
    }
  }

  // a slice of the code cache keeps the whole file in memory
  private releaseCache() {
    for (const module of this.modules.values()) {
      if (module.script && this.request.mode === 'read') {
        this.modules.delete(module.file)
      } else if (module.codeCache) {
        module.codeCache = Buffer.from(module.codeCache)
      }
    }
  }

  private requireFile(
    file: string,
    parent: CjsModule | undefined,
    nativeRequire: NodeJS.Require,
  ): any {
    const loaded = NodeModule._cache[file]
    if (loaded) {
      return loaded.exports
    }
    const cached = this.modules.get(file) ?? this.readModule(file)
    const script = cached && this.compile(cached)
    if (!script) {
      return nativeRequire(file)
    }

    const directory = dirname(file)
    const module = new NodeModule(file, parent)
    module.filename = file
    module.paths = NodeModule._nodeModulePaths(directory)
    NodeModule._cache[file] = module
    let isEvaluated = false
    try {
      script
        .runInThisContext()
        .call(
          module.exports,
          module.exports,
          this.createRequire(cached, module),
          module,
          file,
          directory,
        )
      isEvaluated = true
    } finally {
      if (!isEvaluated) {
        delete NodeModule._cache[file]
      }
    }
    module.loaded = true
    return module.exports
  }

  private createRequire({ file, requires, usesRequireObject }: LoadedModule, module: CjsModule) {
    let nativeRequire: NodeJS.Require | undefined
    const getNativeRequire = () => (nativeRequire ??= createRequire(file))
    const require = (id: string) => {
      let target = requires.get(id)
      if (target === undefined) {
        // a failed `require` of an optional package is not cached, it can be installed later
        if (this.request.mode === 'read' || isBuiltin(id)) {
          return getNativeRequire()(id)
        }
        target = NodeModule._resolveFilename(id, module)
        requires.set(id, target)
      }
      return this.requireFile(target, module, getNativeRequire())
    }
    return usesRequireObject ? Object.assign(require, getNativeRequire()) : require
  }

  private readModule(file: string): LoadedModule | undefined {
    const extension = extname(file)
    if (
      this.request.mode === 'read' ||
      (extension !== '.cjs' &&
        (extension !== '.js' || lookupPackageScopeType(dirname(file)) === 'esm'))
    ) {
      return
    }
    const { size, mtimeMs, ctimeMs } = statSync(file)
    const source = readFileSync(file, 'utf-8')
    const module: LoadedModule = {
      file,
      size,
      mtimeMs,
      ctimeMs,
      source: `${WRAPPER_START}${source}${WRAPPER_END}`,
      usesRequireObject: REQUIRE_OBJECT_RE.test(source),
      requires: new Map(),
    }
    this.modules.set(file, module)
    return module
  }

  private compile(module: LoadedModule): Script | undefined {
    try {
      module.script = new VMScript(module.source, {
        filename: module.file,
        // positions in stack traces are the same as without the wrapper
        columnOffset: -WRAPPER_START.length,
        cachedData: module.codeCache,
        importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      })
    } catch {
      // Node also supports files that only look like CommonJS
      return
    }
    this.isRejected ||= module.script.cachedDataRejected === true
    return module.script
  }
}

let loader: JsdomLoader | undefined
let jsdom: typeof import('jsdom') | undefined
let isUsed = false

/** Any problem with the cache is ignored because `importJsdom` can load the installed package */
export function loadJsdomFromCache(request: JsdomCacheRequest): boolean {
  try {
    loader = new JsdomLoader(request)
    jsdom = loader.load()
  } catch {
    loader = undefined
  }
  if (request.mode === 'read') {
    loader = undefined
  }
  return jsdom !== undefined
}

export async function importJsdom(): Promise<typeof import('jsdom')> {
  isUsed = true
  return jsdom ?? (await import('jsdom'))
}

/** V8 compiles functions when they run, so this is called after the tests */
export async function writeJsdomCache(): Promise<void> {
  const writer = loader
  loader = undefined
  if (isUsed) {
    await writer?.write().catch(() => {})
  }
}
