import type { JsdomCacheModule, JsdomCacheRequest } from '../../integrations/env/jsdomCache'
import { hash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { arch, version } from 'node:process'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import { join, normalize } from 'pathe'
import { parseJsdomCache, unwrapSource } from '../../integrations/env/jsdomCache'

const CACHE_VERSION = 1
const PACKAGE_RE = /^.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+/

interface CacheFile {
  isClaimed: boolean
  isValid: boolean
  // the file that was checked, another worker or process can replace it
  signature: string | undefined
}

export class JsdomCacheFiles {
  private files = new Map<string, CacheFile>()
  private entry: string | null | undefined

  /** Installed packages can change between the runs in watch mode */
  reset(): void {
    this.files.clear()
    this.entry = undefined
  }

  /**
   * @param canWrite if there is no cache yet, one worker of the run creates it
   */
  getRequest(
    directory: string,
    options: unknown,
    canWrite: boolean,
  ): JsdomCacheRequest | undefined {
    this.entry ??= resolveJsdom()
    const { entry } = this
    if (!entry) {
      return
    }
    const key = JSON.stringify([CACHE_VERSION, version, arch, entry, options])
    const path = join(directory, `jsdom-${hash('sha1', key)}.bin`)
    let file = this.files.get(path)
    if (!file) {
      file = { isClaimed: false, isValid: false, signature: undefined }
      this.files.set(path, file)
    }
    const signature = getSignature(path)
    if (signature !== file.signature) {
      file.signature = signature
      file.isValid = signature !== undefined && isValidCache(path, entry)
    }
    if (file.isValid) {
      return { path, entry, mode: 'read' }
    }
    if (canWrite && !file.isClaimed) {
      file.isClaimed = true
      return { path, entry, mode: 'write' }
    }
  }
}

function resolveJsdom(): string | null {
  try {
    const entry = createRequire(import.meta.url).resolve('jsdom')
    // files of a linked package can be a part of the coverage report
    return normalize(entry).includes('/node_modules/') &&
      entry === fileURLToPath(import.meta.resolve('jsdom'))
      ? entry
      : null
  } catch {
    return null
  }
}

function getSignature(path: string): string | undefined {
  try {
    const stats = statSync(path, { throwIfNoEntry: false })
    return stats && `${stats.ino}:${stats.size}:${stats.mtimeMs}`
  } catch {}
}

// V8 doesn't detect a damaged code cache, so the workers read only files that were checked here
function isValidCache(path: string, entry: string): boolean {
  try {
    const content = readFileSync(path)
    if (content.readUInt32LE(0) !== crc32(content.subarray(4))) {
      return false
    }
    const { modules, readSource } = parseJsdomCache(content)
    return (
      modules[0]?.file === entry &&
      modules.every((module) => {
        const stats = statSync(module.file)
        return (
          stats.size === module.size &&
          ((stats.mtimeMs === module.mtimeMs && stats.ctimeMs === module.ctimeMs) ||
            readFileSync(module.file, 'utf-8') === unwrapSource(readSource(module)))
        )
      }) &&
      hasSameDependencies(modules)
    )
  } catch {
    return false
  }
}

function hasSameDependencies(modules: JsdomCacheModule[]): boolean {
  const checked = new Set<string>()
  return modules.every(({ file, requires }) =>
    Object.entries(requires).every(([id, target]) => {
      const key = `${getPackageDirectory(file)}:${id}`
      if (id[0] === '.' || checked.has(key)) {
        return true
      }
      checked.add(key)
      const resolved = createRequire(file).resolve(id)
      // the file inside of the package depends on the conditions of the worker
      return (
        getPackageDirectory(resolved) ===
        getPackageDirectory(typeof target === 'number' ? modules[target].file : target)
      )
    }),
  )
}

function getPackageDirectory(file: string): string | undefined {
  return PACKAGE_RE.exec(file)?.[0]
}
