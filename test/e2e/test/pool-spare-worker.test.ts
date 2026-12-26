import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'pathe'
import { expect, onTestFinished, test } from 'vitest'
import { runInlineTests, StableTestFileOrderSorter, useTmpFS } from '#test-utils'

const idsTest = `
import { expect, test } from 'vitest'

test('ids', ({ task }) => {
  expect(globalThis.leaked).toBeUndefined()
  globalThis.leaked = true
  task.meta.ids = [process.env.VITEST_POOL_ID, process.env.VITEST_WORKER_ID].join(':')
})
`

function markWorker(index: number) {
  const { root } = useTmpFS({})
  const marker = resolve(root, 'spawned')
  let workers = 0
  const onWorker = () => {
    if (++workers === index) {
      writeFileSync(marker, '')
    }
  }
  subscribe('worker_threads', onWorker)
  onTestFinished(() => {
    unsubscribe('worker_threads', onWorker)
  })
  return { marker, getWorkers: () => workers }
}

test('the next two workers spawn while the current test file is running', async () => {
  const { marker, getWorkers } = markWorker(3)

  const { stderr, testTree } = await runInlineTests(
    {
      '1-first.test.js': `
        import { existsSync } from 'node:fs'
        import { expect, test } from 'vitest'

        test('waits for the next workers', async () => {
          await expect.poll(() => existsSync(${JSON.stringify(marker)}), { timeout: 10_000 }).toBe(true)
        }, 15_000)
      `,
      '2-second.test.js': idsTest,
      '3-third.test.js': idsTest,
      '4-fourth.test.js': idsTest,
    },
    { pool: 'threads', maxWorkers: 1, sequence: { sequencer: StableTestFileOrderSorter } },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-first.test.js": {
        "waits for the next workers": "passed",
      },
      "2-second.test.js": {
        "ids": "passed",
      },
      "3-third.test.js": {
        "ids": "passed",
      },
      "4-fourth.test.js": {
        "ids": "passed",
      },
    }
  `)
  expect(getWorkers()).toBe(4)
})

test('the next worker does not spawn while a benchmark is running', async () => {
  const { marker, getWorkers } = markWorker(2)

  const { stderr, testTree } = await runInlineTests(
    {
      '1-first.bench.js': `
        import { existsSync } from 'node:fs'
        import { expect, test } from 'vitest'

        test('runs alone', () => {
          expect(existsSync(${JSON.stringify(marker)})).toBe(false)
        })
      `,
      '2-second.bench.js': idsTest,
    },
    {
      pool: 'threads',
      benchmark: { enabled: true },
      sequence: { sequencer: StableTestFileOrderSorter },
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-first.bench.js": {
        "runs alone": "passed",
      },
      "2-second.bench.js": {
        "ids": "passed",
      },
    }
  `)
  expect(getWorkers()).toBe(2)
})

test('the next worker does not spawn while a worker is profiled', async () => {
  const { marker, getWorkers } = markWorker(2)
  const { root: profiles } = useTmpFS({})

  const { stderr, testTree } = await runInlineTests(
    {
      '1-first.test.js': `
        import { existsSync } from 'node:fs'
        import { expect, test } from 'vitest'

        test('runs alone', async () => {
          await new Promise((resolve) => setTimeout(resolve, 200))
          expect(existsSync(${JSON.stringify(marker)})).toBe(false)
        })
      `,
      '2-second.test.js': idsTest,
    },
    {
      pool: 'threads',
      maxWorkers: 1,
      execArgv: ['--cpu-prof', `--cpu-prof-dir=${profiles}`],
      sequence: { sequencer: StableTestFileOrderSorter },
    },
  )

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "1-first.test.js": {
        "runs alone": "passed",
      },
      "2-second.test.js": {
        "ids": "passed",
      },
    }
  `)
  expect(getWorkers()).toBe(2)
  expect(readdirSync(profiles).filter((file) => file.endsWith('.cpuprofile'))).toHaveLength(2)
})

test.for(['forks', 'threads'] as const)(
  '%s workers are isolated and get their ids in order',
  async (pool) => {
    const { stderr, results } = await runInlineTests(
      { '1.test.js': idsTest, '2.test.js': idsTest, '3.test.js': idsTest },
      { pool, maxWorkers: 1, sequence: { sequencer: StableTestFileOrderSorter } },
    )

    expect(stderr).toBe('')
    expect(
      results
        .flatMap((module) => [...module.children.allTests()])
        .map((testCase) => (testCase.meta() as { ids?: string }).ids)
        .sort(),
    ).toEqual(['1:1', '1:2', '1:3'])
  },
)

test.for(['forks', 'threads'] as const)(
  '%s pool does not run a user preload before the previous test file finishes',
  async (pool) => {
    const { root } = useTmpFS({ 'log.txt': '' })
    const log = JSON.stringify(resolve(root, 'log.txt'))
    const file = (name: string) => `
      import { appendFileSync } from 'node:fs'
      import { test } from 'vitest'

      test('${name}', async () => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        appendFileSync(${log}, '${name}\\n')
      })
    `
    const { stderr } = await runInlineTests(
      {
        'preload.cjs': `require('node:fs').appendFileSync(${log}, 'preload\\n')`,
        'vitest.config.js': `
          export default {
            test: {
              pool: '${pool}',
              maxWorkers: 1,
              execArgv: ['--require', new URL('./preload.cjs', import.meta.url).pathname.replace(/^\\/(\\w:)/, '$1')],
            },
          }
        `,
        '1.test.js': file('first'),
        '2.test.js': file('second'),
      },
      { sequence: { sequencer: StableTestFileOrderSorter } },
    )

    expect(stderr).toBe('')
    expect(readFileSync(resolve(root, 'log.txt'), 'utf-8')).toMatchInlineSnapshot(`
      "preload
      first
      preload
      second
      "
    `)
  },
)

test.for(['forks', 'threads'] as const)(
  '%s pool stops the worker of a file that is skipped by bail',
  async (pool) => {
    const { stderr, exitCode, testTree } = await runInlineTests(
      {
        '1.test.js': `
          import { test } from 'vitest'

          test('fails', () => {
            throw new Error('expected')
          })
        `,
        '2.test.js': idsTest,
        '3.test.js': idsTest,
      },
      { pool, bail: 1, maxWorkers: 1, sequence: { sequencer: StableTestFileOrderSorter } },
    )

    expect(exitCode).toBe(1)
    expect(stderr).not.toContain('vitest-pool')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1.test.js": {
          "fails": "failed",
        },
        "2.test.js": {},
        "3.test.js": {},
      }
    `)
  },
)

test.for(['forks', 'threads'] as const)(
  'a test file starts after the environment of the previous one is torn down in %s',
  { retry: 2 },
  async (pool) => {
    const { stderr, testTree } = await runInlineTests(
      {
        'environment.js': `
          import { rmSync, writeFileSync } from 'node:fs'
          import { setTimeout } from 'node:timers/promises'

          const lock = new URL('./lock', import.meta.url)

          export default {
            name: 'locked',
            viteEnvironment: 'ssr',
            setup() {
              writeFileSync(lock, '', { flag: 'wx' })
              return {
                async teardown() {
                  await setTimeout(40)
                  rmSync(lock)
                },
              }
            },
          }
        `,
        '1.test.js': idsTest,
        '2.test.js': idsTest,
        '3.test.js': idsTest,
        '4.test.js': idsTest,
      },
      { pool, environment: './environment.js', fileParallelism: false },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1.test.js": {
          "ids": "passed",
        },
        "2.test.js": {
          "ids": "passed",
        },
        "3.test.js": {
          "ids": "passed",
        },
        "4.test.js": {
          "ids": "passed",
        },
      }
    `)
  },
)

test.for(['forks', 'threads'] as const)(
  'a test file starts after the worker fixtures of the previous one are cleaned up in %s',
  { retry: 2 },
  async (pool) => {
    const { stderr, testTree } = await runInlineTests(
      {
        'fixture.js': `
          import { rmSync, writeFileSync } from 'node:fs'
          import { setTimeout } from 'node:timers/promises'
          import { test as base } from 'vitest'

          export const lock = new URL('./lock', import.meta.url)

          export const test = base.extend({
            lock: [
              async ({}, use) => {
                writeFileSync(lock, '')
                await use(lock)
                await setTimeout(40)
                rmSync(lock)
              },
              { scope: 'worker', auto: true },
            ],
          })
        `,
        ...Object.fromEntries(
          [1, 2, 3, 4].map((index) => [
            `${index}.test.js`,
            `
              import { existsSync } from 'node:fs'
              import { expect } from 'vitest'
              import { lock, test } from './fixture.js'

              const isLocked = existsSync(lock)

              test('the lock is free', () => {
                expect(isLocked).toBe(false)
              })
            `,
          ]),
        ),
      },
      { pool, fileParallelism: false },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "1.test.js": {
          "the lock is free": "passed",
        },
        "2.test.js": {
          "the lock is free": "passed",
        },
        "3.test.js": {
          "the lock is free": "passed",
        },
        "4.test.js": {
          "the lock is free": "passed",
        },
      }
    `)
  },
)
