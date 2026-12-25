import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { resolve } from 'node:path'
import { createDefer } from '@vitest/utils/helpers'
import { expect, onTestFinished, test, vi } from 'vitest'
import { runInlineTests, runVitest, useFS } from '#test-utils'

function countThreads() {
  const count = { value: 0 }
  const onWorker = () => {
    count.value++
  }
  subscribe('worker_threads', onWorker)
  onTestFinished(() => {
    unsubscribe('worker_threads', onWorker)
  })
  return count
}

const basicTest = `
import { test } from 'vitest'

test('basic', ({ task }) => {
  task.meta.info = [globalThis.leaked, process.env.SPARE_WORKER, process.env.VITEST_WORKER_ID].join(':')
  globalThis.leaked = true
})
`

type RunResult = Awaited<ReturnType<typeof runInlineTests>>

async function rerun({ ctx }: Pick<RunResult, 'ctx'>) {
  const { testModules, unhandledErrors } = await ctx!.runTestSpecifications(
    await ctx!.globTestSpecifications(),
  )
  expect(unhandledErrors).toEqual([])
  return testModules
    .flatMap((module) => [...module.children.allTests()])
    .map((testCase) => (testCase.meta() as { info?: string }).info)
}

test('a rerun uses the worker that was spawned after the previous run', async () => {
  const threads = countThreads()
  const result = await runInlineTests(
    { 'basic.test.js': basicTest },
    { pool: 'threads', maxWorkers: 1, watch: true },
  )
  expect(result.stderr).toBe('')
  expect(threads.value).toBe(2)

  expect(await rerun(result)).toEqual(['::1'])
  expect(threads.value).toBe(3)
})

test.for(['forks', 'threads'] as const)(
  '%s: a rerun sees the environment variables that changed after the previous run',
  async (pool) => {
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    vi.stubEnv('SPARE_WORKER', 'first')
    const result = await runInlineTests(
      { 'basic.test.js': basicTest },
      { pool, maxWorkers: 1, watch: true },
    )
    expect(result.stderr).toBe('')
    expect(await rerun(result)).toEqual([':first:1'])

    vi.stubEnv('SPARE_WORKER', 'second')
    expect(await rerun(result)).toEqual([':second:1'])
  },
)

test('a rerun sees the env file that changed after the previous run', async () => {
  const root = resolve(import.meta.dirname, `../../vitest-test-${crypto.randomUUID()}`)
  const fs = useFS(root, { 'basic.test.js': basicTest, 'worker.env': 'SPARE_WORKER=first' })
  const result = await runVitest({
    root,
    config: false,
    pool: 'forks',
    maxWorkers: 1,
    watch: true,
    execArgv: [`--env-file=${resolve(root, 'worker.env')}`],
  })
  expect(result.stderr).toBe('')
  expect(await rerun(result)).toEqual([':first:1'])

  fs.editFile('worker.env', () => 'SPARE_WORKER=second')
  expect(await rerun(result)).toEqual([':second:1'])
})

test('no worker waits for a rerun outside of watch mode or when it would run a preload', async () => {
  const threads = countThreads()
  const files = { 'basic.test.js': basicTest, 'preload.cjs': '' }

  await runInlineTests(files, { pool: 'threads', maxWorkers: 1 })
  expect(threads.value).toBe(1)

  await runInlineTests(files, {
    pool: 'threads',
    maxWorkers: 1,
    watch: true,
    execArgv: ['--require', 'node:fs'],
  })
  expect(threads.value).toBe(2)
})

test.for(['forks', 'threads'] as const)('%s: a rerun can be cancelled', async (pool) => {
  const started = createDefer<void>()
  let blocked = false
  const result = await runInlineTests(
    {
      'basic.test.js': `
        import { existsSync } from 'node:fs'
        import { test } from 'vitest'

        test('waits for the signal', { timeout: 20_000 }, async ({ signal }) => {
          if (existsSync(new URL('./block', import.meta.url))) {
            await new Promise((resolve) => signal.addEventListener('abort', resolve))
          }
        })
        test('second', () => {})
      `,
    },
    {
      pool,
      maxWorkers: 1,
      watch: true,
      reporters: [
        {
          onTestCaseReady() {
            if (blocked) {
              started.resolve()
            }
          },
        },
      ],
    },
  )
  expect(result.stderr).toBe('')
  const { ctx } = result

  result.fs.createFile('block', '')
  blocked = true
  const first = ctx!.runTestSpecifications(await ctx!.globTestSpecifications())
  await started
  await ctx!.cancelCurrentRun('keyboard-input')
  const { testModules } = await first

  expect(
    testModules.flatMap((module) =>
      Array.from(module.children.allTests(), (testCase) => testCase.result().state),
    ),
  ).toEqual(['skipped', 'skipped'])
})
