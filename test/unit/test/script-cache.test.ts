import type { TransformResult } from 'vite'
import { expect, test } from 'vitest'
import { ScriptCache, WorkerScripts } from '../../../packages/vitest/src/node/pools/scriptCache'

const scriptSize = { cacheSize: 200, codeSize: 100, sourceMapSize: 300 }

function createModule(code = 'code'): TransformResult {
  return { code, map: null }
}

function createWorker(cache: ScriptCache, modules: Record<string, TransformResult>) {
  const worker = new WorkerScripts(cache, '/scripts')
  const received = Object.entries(modules).map(([tmp, module]) => worker.request(tmp, module))
  return { worker, received }
}

test('one worker writes the scripts that several workers need', () => {
  const cache = new ScriptCache()
  const shared = createModule()
  const first = createWorker(cache, { shared, own: createModule() })
  expect(first.received).toEqual([null, null])
  expect(first.worker.startWriting()).toBe(undefined)

  const second = createWorker(cache, { shared })
  expect(first.worker.startWriting()).toEqual({ path: '/scripts/0', tmpFiles: ['shared'] })
  expect(second.worker.startWriting()).toBe(undefined)
  first.worker.finishWriting([{ offset: 0, ...scriptSize }])

  const third = createWorker(cache, { shared })
  expect(third.received).toEqual([{ pack: { path: '/scripts/0' }, offset: 0, ...scriptSize }])
  expect(third.worker.startWriting()).toBe(undefined)
})

test('a module gets a new script when it is transformed again', () => {
  const cache = new ScriptCache()
  const { worker } = createWorker(cache, { shared: createModule() })
  createWorker(cache, { shared: createModule() })
  expect(worker.startWriting()).toBe(undefined)
})

test('another worker writes a script that the first one did not compile', () => {
  const cache = new ScriptCache()
  const shared = createModule()
  const first = createWorker(cache, { shared })
  const second = createWorker(cache, { shared })

  first.worker.startWriting()
  first.worker.finishWriting([null])
  expect(second.worker.startWriting()).toEqual({ path: '/scripts/1', tmpFiles: ['shared'] })
})

test('workers stop writing scripts after a failed write', () => {
  const cache = new ScriptCache()
  const shared = createModule()
  const first = createWorker(cache, { shared })
  const second = createWorker(cache, { shared })

  first.worker.startWriting()
  first.worker.finishWriting(undefined)
  expect(second.worker.startWriting()).toBe(undefined)
})

test('limits the size of all scripts and of one pack', () => {
  const cache = new ScriptCache()
  const modules = {
    first: createModule('a'.repeat(4_000_000)),
    second: createModule('b'.repeat(4_000_000)),
    third: createModule('c'.repeat(4_000_000)),
  }
  const { worker } = createWorker(cache, modules)
  const next = createWorker(cache, modules)
  expect(worker.startWriting()?.tmpFiles).toEqual(['first', 'second'])
  worker.finishWriting([
    { offset: 0, cacheSize: 60_000_000, codeSize: 4_000_000, sourceMapSize: 10_000_000 },
    { offset: 74_000_000, cacheSize: 50_000_000, codeSize: 4_000_000, sourceMapSize: 10_000_000 },
  ])
  expect(next.worker.startWriting()).toBe(undefined)
})
