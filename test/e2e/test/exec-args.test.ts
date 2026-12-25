import { x } from 'tinyexec'
import { expect, test } from 'vitest'
import { runInlineTests, runVitest } from '../../test-utils'

const [nodeMajor, nodeMinor] = process.version.slice(1).split('.').map(Number)

test.each([
  { pool: 'forks', execArgv: ['--hash-seed=1', '--random-seed=1', '--no-opt'] },
  { pool: 'threads', execArgv: ['--inspect-brk'] },
  { pool: 'vmThreads', execArgv: ['--inspect-brk'] },
] as const)('should pass execArgv to { pool: $pool } ', async ({ pool, execArgv }) => {
  const root = './fixtures/exec-args-fixtures'
  const fileToTest = `${pool}.test.ts`

  // TODO: node.js has a bug that makes --inspect-brk not work on worker threads
  if (pool !== 'forks') {
    if ((nodeMajor === 20 && nodeMinor > 14) || nodeMajor > 20) {
      return
    }
  }

  const vitest = await runVitest({
    root,
    include: [fileToTest],
    pool,
    execArgv: [...execArgv],
  })

  expect(vitest.stdout).toContain(`✓ ${fileToTest}`)
  expect(vitest.stderr).toBe('')
})

test('should not pass execArgv to workers when not specified in the config', async () => {
  const { stdout, stderr } = await x(
    'node',
    [
      '--title',
      'this-works-only-on-main-thread',
      '../../../../node_modules/vitest/vitest.mjs',
      '--run',
    ],
    {
      nodeOptions: {
        cwd: `${process.cwd()}/fixtures/no-exec-args-fixtures`,
        env: {
          VITEST_MODULE_DIRECTORIES: '/node_modules/,/packages/',
          NO_COLOR: '1',
        },
      },
      throwOnError: false,
    },
  )

  expect(stderr).not.toContain('Error: Initiated Worker with invalid execArgv flags: --title')
  expect(stderr).not.toContain('ERR_WORKER_INVALID_EXEC_ARGV')
  expect(stdout).toContain('✓ no-exec-argv.test.ts')
})

test('should let allowed args pass to workers', async () => {
  const { stdout, stderr } = await x(
    'node',
    [
      '--heap-prof',
      '--diagnostic-dir=/tmp/vitest-diagnostics',
      '--heap-prof-name=heap.prof',
      '../../../../node_modules/vitest/vitest.mjs',
      '--run',
    ],
    {
      nodeOptions: {
        cwd: `${process.cwd()}/fixtures/allowed-exec-args-fixtures`,
        env: {
          VITEST_MODULE_DIRECTORIES: '/node_modules/,/packages/',
          NO_COLOR: '1',
        },
      },
      throwOnError: false,
    },
  )

  expect(stderr).toBe('')
  expect(stdout).toContain('✓ allowed-exec-argv.test.ts')
})

test('threads start with a larger young generation', async () => {
  const { stderr, results } = await runInlineTests(
    {
      'basic.test.js': `
        import { PerformanceObserver } from 'node:perf_hooks'
        import { setTimeout } from 'node:timers/promises'
        import { test } from 'vitest'

        test('allocates 40MB', async ({ task }) => {
          task.meta.collections = 0
          new PerformanceObserver((list) => {
            task.meta.collections += list.getEntries().length
          }).observe({ entryTypes: ['gc'] })
          for (let i = 0; i < 400_000; i++) {
            globalThis.garbage = Array.from({ length: 10 }, () => i)
          }
          await setTimeout(50)
        })
      `,
    },
    { pool: 'threads' },
  )

  expect(stderr).toBe('')
  const [testCase] = results[0].children.allTests()
  const { collections } = testCase.meta() as { collections: number }
  // 8 to 9 collections, 24 to 25 with the default size
  expect(collections).toBeLessThan(16)
})
