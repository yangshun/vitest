import type { TestModule } from 'vitest/node'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { expect, onTestFinished, test } from 'vitest'
import { runInlineTests, StableTestFileOrderSorter } from '#test-utils'

// larger files run first, so the files run in the order of the list
function createFiles(environments: string[], directory = '.') {
  return Object.fromEntries(
    environments.map((environment, index) => [
      `${directory}/${index}-${environment}.test.js`,
      `
        // @vitest-environment-options { "name": "${environment}" }
        import { threadId } from 'node:worker_threads'
        import { test } from 'vitest'

        test('worker', ({ task }) => {
          task.meta.worker = process.pid + ':' + threadId
        })
        // ${'-'.repeat(10 * (environments.length - index))}
      `,
    ]),
  )
}

function createWorkersReporter() {
  const workers: Record<string, string[]> = {}
  return {
    workers,
    onTestModuleEnd(testModule: TestModule) {
      const [testCase] = testModule.children.allTests()
      const { worker } = testCase.meta() as { worker: string }
      workers[worker] ??= []
      workers[worker].push(testModule.relativeModuleId)
    },
  }
}

test('a shared worker runs the files with its environment before a new worker starts', async () => {
  const reporter = createWorkersReporter()
  const { stderr } = await runInlineTests(createFiles(['a', 'b', 'c', 'a', 'b', 'c']), {
    isolate: false,
    maxWorkers: 1,
    reporters: [reporter],
  })

  expect(stderr).toBe('')
  expect(Object.values(reporter.workers)).toMatchInlineSnapshot(`
    [
      [
        "0-a.test.js",
        "3-a.test.js",
      ],
      [
        "1-b.test.js",
        "4-b.test.js",
      ],
      [
        "2-c.test.js",
        "5-c.test.js",
      ],
    ]
  `)
})

test('a file that needs another worker is not delayed until the end of the run', async () => {
  const reporter = createWorkersReporter()
  const { stderr } = await runInlineTests(createFiles(['a', 'b', 'c', 'b', 'b']), {
    isolate: false,
    maxWorkers: 1,
    reporters: [reporter],
  })

  expect(stderr).toBe('')
  expect(Object.values(reporter.workers)).toMatchInlineSnapshot(`
    [
      [
        "0-a.test.js",
      ],
      [
        "1-b.test.js",
        "3-b.test.js",
      ],
      [
        "2-c.test.js",
      ],
      [
        "4-b.test.js",
      ],
    ]
  `)
})

test('a worker keeps its environment while another worker has the environment of the next file', async () => {
  const reporter = createWorkersReporter()
  // the first `b` file runs until the last `a` file finishes
  const setup = `
    import { existsSync, writeFileSync } from 'node:fs'
    import { afterAll, beforeAll, expect, vi } from 'vitest'

    const done = new URL('./done', import.meta.url)
    beforeAll(async () => {
      if (import.meta.url.endsWith('/1-b.test.js')) {
        await vi.waitFor(() => expect(existsSync(done)).toBe(true), { timeout: 20_000 })
      }
    }, 30_000)
    afterAll(() => {
      if (import.meta.url.endsWith('/7-a.test.js')) {
        writeFileSync(done, '')
      }
    })
  `
  const files = Object.entries(createFiles(['a', 'b', 'b', 'a', 'a', 'a', 'a', 'a']))
  const { stderr, results } = await runInlineTests(
    Object.fromEntries(files.map(([file, content]) => [file, content + setup])),
    { isolate: false, maxWorkers: 2, reporters: [reporter] },
  )

  expect(stderr).toBe('')
  expect(results.every((module) => module.ok())).toBe(true)
  expect(Object.values(reporter.workers)).toContainEqual([
    '0-a.test.js',
    '3-a.test.js',
    '4-a.test.js',
    '5-a.test.js',
    '6-a.test.js',
    '7-a.test.js',
  ])
})

test.each([
  {
    name: 'a custom sequencer',
    sequence: { sequencer: StableTestFileOrderSorter },
    order: ['0-a', '1-b', '2-c', '3-b', '4-c'],
  },
  {
    name: 'shuffled files',
    sequence: { shuffle: { files: true } },
    order: ['0-a', '3-b', '2-c', '1-b', '4-c'],
  },
])('shared workers keep the order of $name', async ({ sequence, order }) => {
  const reporter = createWorkersReporter()
  const { stderr } = await runInlineTests(createFiles(['a', 'b', 'c', 'b', 'c']), {
    isolate: false,
    maxWorkers: 1,
    seed: 6,
    reporters: [reporter],
    sequence,
  })

  expect(stderr).toBe('')
  expect(Object.values(reporter.workers)).toEqual(order.map((name) => [`${name}.test.js`]))
})

test('every worker runs a file when only some projects are isolated', async () => {
  const reporter = createWorkersReporter()
  let spawned = 0
  const onWorker = () => {
    spawned++
  }
  subscribe('worker_threads', onWorker)
  onTestFinished(() => {
    unsubscribe('worker_threads', onWorker)
  })

  const { stderr } = await runInlineTests(
    {
      ...createFiles(['a', 'b', 'c'], 'first'),
      ...createFiles(['a', 'b', 'c', 'a', 'b', 'c'], 'second'),
      ...createFiles(['a', 'b', 'c'], 'third'),
      'vitest.config.js': {
        test: {
          projects: [
            { test: { name: 'first', include: ['first/*'], pool: 'threads', isolate: true } },
            { test: { name: 'second', include: ['second/*'], pool: 'threads', isolate: false } },
            { test: { name: 'third', include: ['third/*'], pool: 'threads', isolate: true } },
          ],
        },
      },
    },
    { maxWorkers: 2, reporters: [reporter] },
  )

  expect(stderr).toBe('')
  expect(Object.values(reporter.workers).flat()).toHaveLength(12)
  expect(Object.keys(reporter.workers)).toHaveLength(spawned)
})
