import type { TransformResult } from 'vite'
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { ScriptCache, WorkerScripts } from '../../../packages/vitest/src/node/pools/scriptCache'
import {
  readStoredModule,
  SharedScript,
  writeScripts,
} from '../../../packages/vitest/src/runtime/moduleRunner/scriptCache'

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

function useDirectory() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'vitest-script-cache-')))
  onTestFinished(() => rmSync(directory, { recursive: true }))
  return directory
}

function writePack(path: string, modules: { tmp: string; code: string; sourceMap?: string }[]) {
  for (const { tmp, code, sourceMap } of modules) {
    new SharedScript(tmp, { code, sourceMap }).compile(code, code, { filename: tmp })
  }
  const positions = writeScripts({ path, tmpFiles: modules.map(({ tmp }) => tmp) })!
  return modules.map(({ tmp }, index) =>
    readStoredModule({
      id: tmp,
      file: tmp,
      url: tmp,
      tmp,
      cached: true,
      invalidate: false,
      script: { pack: { path }, ...positions[index]! },
    }),
  )
}

test('reads the code and the source map of every module', () => {
  const modules = writePack(join(useDirectory(), 'pack'), [
    { tmp: '/first €', code: 'const first = "€"', sourceMap: '{"mappings":"€"}' },
    { tmp: '/second', code: 'const second = 2' },
  ])
  expect(modules.map((module) => module && { ...module, sharedScript: undefined })).toEqual([
    { code: 'const first = "€"', sourceMap: '{"mappings":"€"}', sharedScript: undefined },
    { code: 'const second = 2', sourceMap: undefined, sharedScript: undefined },
  ])
})

test.runIf(process.platform === 'linux')(
  'a descriptor that belongs to another file is not used',
  () => {
    const directory = useDirectory()
    const path = join(directory, 'pack')
    const [module] = writePack(path, [
      { tmp: '/closed', code: 'const value = 1', sourceMap: '{"mappings":""}' },
    ])
    const pack = readdirSync('/proc/self/fd').find((fd) => {
      try {
        return readlinkSync(`/proc/self/fd/${fd}`) === path
      } catch {
        return false
      }
    })
    closeSync(Number(pack))
    const other = join(directory, 'other')
    writeFileSync(other, 'x'.repeat(100_000))
    const descriptors = [openSync(other, 'r'), openSync(other, 'r')]
    onTestFinished(() => descriptors.forEach((fd) => closeSync(fd)))

    expect(module!.sourceMap).toBe('{"mappings":""}')
  },
)
