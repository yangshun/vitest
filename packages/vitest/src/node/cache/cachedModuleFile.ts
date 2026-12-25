import { Buffer } from 'node:buffer'
import { dirname, join } from 'pathe'
import { appendCacheMeta, appendSourceMap } from '../../utils/moduleSourceMap'

export interface CachedModuleFile {
  path: string
  code: string
  sourceMap: string | undefined
  // JSON of the module metadata
  meta: string
}

export function serializeCachedModule({ code, meta, sourceMap }: CachedModuleFile): string {
  return appendSourceMap(appendCacheMeta(code, Buffer.from(meta).toString('base64')), sourceMap)
}

export function createTmpPath(path: string): string {
  return join(dirname(path), `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`)
}
