import type { Readable } from 'node:stream'
import type { PoolOptions } from '../types'

// After a worker dies, its remaining stdio is drained into the parent-side
// readables asynchronously. Waiting for `end`/`close` before unpiping ensures
// the tail of the output still reaches the shared logger streams.
export function streamFlushed(stream: Readable): Promise<unknown> {
  if (stream.readableEnded || stream.destroyed) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    stream.once('end', resolve)
    stream.once('close', resolve)
  })
}

/**
 * V8 starts with a small young generation, so loading the modules of a test file
 * runs many garbage collections. A larger one pays off in short-lived workers.
 */
export function shouldResizeYoungGeneration({
  project,
  environment,
  execArgv,
  env,
}: PoolOptions): boolean {
  const { isolate, benchmark } = project.config
  if (!isolate || benchmark.enabled || process.versions.bun || 'Deno' in globalThis) {
    return false
  }
  // jsdom is slower with it on Node 22
  if (environment.name === 'jsdom' && process.versions.node.startsWith('22.')) {
    return false
  }
  return ![...process.execArgv, ...execArgv, env.NODE_OPTIONS ?? ''].some((option) =>
    /semi[-_]space/.test(option),
  )
}
