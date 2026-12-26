import type { CachedModuleFile } from './cachedModuleFile'
import { renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { createTmpPath, serializeCachedModule } from './cachedModuleFile'

parentPort!.on('message', (files: CachedModuleFile[]) => {
  parentPort!.postMessage(files.map(writeModule))
})

// returns the error, if there is any
function writeModule(file: CachedModuleFile): unknown {
  const tmpPath = createTmpPath(file.path)
  try {
    writeFileSync(tmpPath, serializeCachedModule(file), 'utf-8')
    renameSync(tmpPath, file.path)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {}
    return error
  }
}
