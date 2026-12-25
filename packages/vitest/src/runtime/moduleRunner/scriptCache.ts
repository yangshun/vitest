import type { FetchCachedFileSystemResult } from '../../types/general'
import type { StoredScript, WriteScriptsRequest, WrittenScript } from '../../types/scripts'
import { Buffer } from 'node:buffer'
import fs from 'node:fs'
import vm from 'node:vm'
import { dirname } from 'pathe'
import { splitSourceMap } from '../../utils/moduleSourceMap'

// tests can replace the methods of these modules
const { closeSync, mkdirSync, openSync, readFileSync, readSync, unlinkSync, writeSync } = fs
const { Script } = vm

interface CompiledScript {
  code: string
  script: vm.Script
}

interface StoredModule {
  code: string
  readonly sourceMap: string | undefined
  sharedScript: SharedScript
}

const compiledScripts = new Map<string, CompiledScript>()
const openPacks = new Map<string, number>()

export class SharedScript {
  constructor(
    private tmp: string,
    private code: string,
    private cachedData?: Buffer,
  ) {}

  compile(code: string, wrappedCode: string, options: vm.ScriptOptions): vm.Script {
    // the code has a source map when a debugger is open. V8 compares only the length
    // of the source, so the cached data must never be used with different code
    if (code !== this.code) {
      return new Script(wrappedCode, options)
    }
    const { cachedData } = this
    this.cachedData = undefined
    const script = new Script(wrappedCode, { ...options, cachedData })
    if (!cachedData) {
      compiledScripts.set(this.tmp, { code, script })
    }
    return script
  }
}

export function readStoredModule({
  tmp,
  script,
}: FetchCachedFileSystemResult): StoredModule | undefined {
  const content = script && readPack(script)
  if (!content) {
    return undefined
  }
  const code = content.toString('utf-8', script.cacheSize)
  let file: ReturnType<typeof splitSourceMap> | undefined
  return {
    code,
    // only stack traces need the source map
    get sourceMap() {
      file ??= readModuleFile(tmp)
      return file?.sourceMap
    },
    sharedScript: new SharedScript(tmp, code, content.subarray(0, script.cacheSize)),
  }
}

function readPack({ pack, offset, cacheSize, codeSize }: StoredScript): Buffer | undefined {
  try {
    let fd = openPacks.get(pack.path)
    if (fd === undefined) {
      fd = openSync(pack.path, 'r')
      openPacks.set(pack.path, fd)
    }
    const content = Buffer.allocUnsafeSlow(cacheSize + codeSize)
    const size = readSync(fd, content, 0, content.length, offset)
    return size === content.length ? content : undefined
  } catch {
    return undefined
  }
}

function readModuleFile(file: string): ReturnType<typeof splitSourceMap> | undefined {
  try {
    return splitSourceMap(readFileSync(file, 'utf-8'))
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
      chunks.push(cachedData, code)
      const position = { offset, cacheSize: cachedData.length, codeSize: code.length }
      offset += cachedData.length + code.length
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
