import type { FetchCachedFileSystemResult } from '../../types/general'
import type { WriteScriptsRequest, WrittenScript } from '../../types/scripts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import vm from 'node:vm'
import { dirname } from 'pathe'

// tests can replace the methods of these modules
const { closeSync, mkdirSync, openSync, readvSync, unlinkSync, writeSync } = fs
const { Script } = vm

interface ModuleCode {
  code: string
  readonly sourceMap: string | undefined
}

interface CompiledScript extends ModuleCode {
  script: vm.Script
}

interface StoredModule extends ModuleCode {
  sharedScript: SharedScript
}

const compiledScripts = new Map<string, CompiledScript>()
const openPacks = new Map<string, number>()

export class SharedScript {
  constructor(
    private tmp: string,
    private module: ModuleCode,
    private cachedData?: Buffer,
  ) {}

  compile(code: string, wrappedCode: string, options: vm.ScriptOptions): vm.Script {
    // the code has a source map when a debugger is open. V8 compares only the length
    // of the source, so the cached data must never be used with different code
    if (code !== this.module.code) {
      return new Script(wrappedCode, options)
    }
    const { cachedData } = this
    this.cachedData = undefined
    const script = new Script(wrappedCode, { ...options, cachedData })
    if (!cachedData) {
      compiledScripts.set(this.tmp, { ...this.module, script })
    }
    return script
  }
}

export function readStoredModule({
  tmp,
  script,
}: FetchCachedFileSystemResult): StoredModule | undefined {
  if (!script) {
    return undefined
  }
  const { pack, offset, cacheSize, codeSize, sourceMapSize } = script
  const size = cacheSize + codeSize
  const content = readPack(pack.path, offset, size)
  if (!content) {
    return undefined
  }
  let sourceMap: string | undefined
  const module: ModuleCode = {
    code: content.toString('utf-8', cacheSize),
    // only stack traces need the source map
    get sourceMap() {
      sourceMap ??= readPack(pack.path, offset + size, sourceMapSize)?.toString('utf-8')
      return sourceMap || undefined
    },
  }
  const cachedData = content.subarray(0, cacheSize)
  return Object.assign(module, { sharedScript: new SharedScript(tmp, module, cachedData) })
}

function readPack(path: string, offset: number, size: number): Buffer | undefined {
  try {
    let fd = openPacks.get(path)
    if (fd === undefined) {
      fd = openSync(path, 'r')
      openPacks.set(path, fd)
    }
    const content = Buffer.allocUnsafeSlow(size)
    // `mock-fs` doesn't replace this method, so it can also read the source map during a test
    return readvSync(fd, [content], offset) === size ? content : undefined
  } catch {
    return undefined
  }
}

export function writeScripts({
  path,
  tmpFiles,
}: WriteScriptsRequest): (WrittenScript | null)[] | undefined {
  try {
    const chunks: Buffer[] = []
    let offset = 0
    const written = tmpFiles.map((tmp) => {
      const compiled = compiledScripts.get(tmp)
      if (!compiled) {
        return null
      }
      const cachedData = compiled.script.createCachedData()
      const code = Buffer.from(compiled.code)
      const sourceMap = Buffer.from(compiled.sourceMap ?? '')
      chunks.push(cachedData, code, sourceMap)
      const position = {
        offset,
        cacheSize: cachedData.length,
        codeSize: code.length,
        sourceMapSize: sourceMap.length,
      }
      offset += cachedData.length + code.length + sourceMap.length
      return position
    })
    if (chunks.length) {
      writePack(path, Buffer.concat(chunks))
    }
    return written
  } catch {
    return undefined
  }
}

function writePack(path: string, content: Buffer) {
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'wx')
  let position = 0
  try {
    while (position < content.length) {
      position += writeSync(fd, content, position)
    }
  } finally {
    closeSync(fd)
    // the disk is probably full
    if (position < content.length) {
      unlinkSync(path)
    }
  }
}
