import type { CachedModuleFile } from './cachedModuleFile'
import { Worker } from 'node:worker_threads'
import { resolve } from 'pathe'
import { distDir } from '../../paths'
import { createDebugger } from '../../utils/debugger'
import { serializeCachedModule } from './cachedModuleFile'

const debugFs = createDebugger('vitest:cache:fs')

// starting a thread is slower than writing a few files
const THREAD_THRESHOLD = 32
const IDLE_TIMEOUT = 500

interface PendingWrite {
  file: CachedModuleFile
  resolve: () => void
  reject: (error: unknown) => void
}

/**
 * Writes cached modules. Big module graphs are written by a thread
 * because the main thread is busy transforming modules.
 */
export class CacheWriter {
  private mainThreadWrites = 0
  private thread: Worker | undefined
  private threadFailed = false
  private queue: PendingWrite[] = []
  // batches that the thread has not confirmed yet, in the order they were sent
  private sent: PendingWrite[][] = []
  private idleTimer: NodeJS.Timeout | undefined

  constructor(private writeFile: (path: string, content: string) => Promise<void>) {}

  write(file: CachedModuleFile): Promise<void> {
    if (this.threadFailed || (!this.thread && this.mainThreadWrites < THREAD_THRESHOLD)) {
      return this.writeInMainThread(file)
    }
    return new Promise((resolve, reject) => {
      if (this.queue.push({ file, resolve, reject }) === 1) {
        setImmediate(() => this.send())
      }
    })
  }

  private async writeInMainThread(file: CachedModuleFile): Promise<void> {
    this.mainThreadWrites++
    try {
      await this.writeFile(file.path, serializeCachedModule(file))
    } finally {
      this.mainThreadWrites--
    }
  }

  private send(): void {
    const batch = this.queue
    this.queue = []
    try {
      this.thread ??= this.startThread()
      this.thread.postMessage(batch.map(({ file }) => file))
    } catch (error) {
      this.sent.push(batch)
      this.onFailure(error)
      return
    }
    clearTimeout(this.idleTimer)
    this.thread.ref()
    this.sent.push(batch)
  }

  private startThread(): Worker {
    const { NODE_OPTIONS: _, ...env } = process.env
    const thread = new Worker(resolve(distDir, 'workers/cacheWriter.js'), {
      // the thread doesn't need the loaders of the main process
      execArgv: [],
      env,
    })
    thread.on('message', (errors: unknown[]) => {
      this.sent.shift()?.forEach(({ resolve, reject }, index) => {
        if (errors[index]) {
          reject(errors[index])
        } else {
          resolve()
        }
      })
      if (!this.sent.length) {
        thread.unref()
        this.idleTimer = setTimeout(() => this.stopThread(), IDLE_TIMEOUT).unref()
      }
    })
    thread.on('error', (error) => this.onFailure(error))
    thread.on('exit', () => {
      if (this.thread === thread) {
        this.onFailure(new Error('the thread exited'))
      }
    })
    return thread
  }

  private stopThread(): void {
    const thread = this.thread
    this.thread = undefined
    thread?.terminate()
  }

  private onFailure(error: unknown): void {
    debugFs?.(`the cache writer thread failed, writing from the main thread: ${error}`)
    this.threadFailed = true
    this.stopThread()
    const pending = this.sent.flat()
    this.sent = []
    pending.forEach(({ file, resolve, reject }) =>
      this.writeInMainThread(file).then(resolve, reject),
    )
  }
}
