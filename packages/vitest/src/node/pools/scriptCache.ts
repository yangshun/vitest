import type { TransformResult } from 'vite'
import type { StoredScript, WriteScriptsRequest, WrittenScript } from '../../types/scripts'
import { join } from 'pathe'

// a worker writes the pack before it stops, these limits keep that under about 100ms
const MAX_PACK_SCRIPTS = 1_000
const MAX_PACK_CODE_LENGTH = 5_000_000

const MAX_PACKS = 256
const MAX_CACHE_SIZE = 128 * 1024 * 1024

// a worker can receive a module that it never evaluates, for example a mocked one
const MAX_SKIPS = 3

interface ModuleScript {
  tmp: string
  codeLength: number
  workers: number
  skips: number
  isWriting: boolean
  stored: StoredScript | null
}

export class ScriptCache {
  // Vite creates a new result when it transforms a module again, so an outdated script is never used
  private scripts = new WeakMap<TransformResult, ModuleScript>()
  private packs = 0
  private size = 0
  private hasFailed = false

  getScript(tmp: string, transformResult: TransformResult): ModuleScript {
    let script = this.scripts.get(transformResult)
    if (!script) {
      script = {
        tmp,
        codeLength: transformResult.code.length,
        workers: 0,
        skips: 0,
        isWriting: false,
        stored: null,
      }
      this.scripts.set(transformResult, script)
    }
    return script
  }

  createPackName(): string | undefined {
    if (this.hasFailed || this.packs >= MAX_PACKS || this.size >= MAX_CACHE_SIZE) {
      return undefined
    }
    return String(this.packs++)
  }

  addScript({ cacheSize, codeSize, sourceMapSize }: WrittenScript): void {
    this.size += cacheSize + codeSize + sourceMapSize
  }

  onWriteFailed(): void {
    this.hasFailed = true
  }
}

export class WorkerScripts {
  private requested = new Set<ModuleScript>()
  private writing: { path: string; scripts: ModuleScript[] } | undefined

  constructor(
    private cache: ScriptCache,
    private directory: string,
  ) {}

  request(tmp: string, transformResult: TransformResult): StoredScript | null {
    const script = this.cache.getScript(tmp, transformResult)
    if (!this.requested.has(script)) {
      this.requested.add(script)
      script.workers++
    }
    return script.stored
  }

  startWriting(): WriteScriptsRequest | undefined {
    const scripts = this.selectScripts()
    const name = scripts.length ? this.cache.createPackName() : undefined
    if (name === undefined) {
      return undefined
    }
    for (const script of scripts) {
      script.isWriting = true
    }
    const path = join(this.directory, name)
    this.writing = { path, scripts }
    return { path, tmpFiles: scripts.map((script) => script.tmp) }
  }

  finishWriting(written: (WrittenScript | null)[] | undefined): void {
    if (!this.writing) {
      return
    }
    const { path, scripts } = this.writing
    this.writing = undefined
    if (!written) {
      this.cache.onWriteFailed()
    }
    const pack = { path }
    scripts.forEach((script, index) => {
      const position = written?.[index]
      script.isWriting = false
      if (position) {
        script.stored = { pack, ...position }
        this.cache.addScript(position)
      } else {
        script.skips++
      }
    })
  }

  private selectScripts(): ModuleScript[] {
    const scripts: ModuleScript[] = []
    let codeLength = 0
    for (const script of this.requested) {
      if (scripts.length >= MAX_PACK_SCRIPTS || codeLength >= MAX_PACK_CODE_LENGTH) {
        break
      }
      if (script.workers > 1 && script.skips < MAX_SKIPS && !script.stored && !script.isWriting) {
        scripts.push(script)
        codeLength += script.codeLength
      }
    }
    return scripts
  }
}
