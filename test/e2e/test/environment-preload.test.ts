import { pathToFileURL } from 'node:url'
import { resolve } from 'pathe'
import { expect, test } from 'vitest'
import { runInlineTests, useTmpFS } from '#test-utils'

const failingPackage = `
import { register } from 'node:module'

register('data:text/javascript,' + encodeURIComponent(\`
  export function resolve(specifier, context, next) {
    if (specifier === 'jsdom') {
      throw new Error('cannot load jsdom')
    }
    return next(specifier, context)
  }
\`))
`

const domTest = `
import { expect, test } from 'vitest'

test('dom', () => {
  expect(document.body.innerHTML).toBe('')
  document.body.innerHTML = 'leaked'
})
`

test.for(['forks', 'threads'] as const)(
  '%s report an environment package that cannot be loaded once per test file',
  async (pool) => {
    const { root } = useTmpFS({ 'register.mjs': failingPackage })
    const {
      stderr,
      exitCode,
      root: testRoot,
    } = await runInlineTests(
      { '1.test.js': domTest, '2.test.js': domTest },
      {
        pool,
        maxWorkers: 1,
        environment: 'jsdom',
        execArgv: ['--import', pathToFileURL(resolve(root, 'register.mjs')).href],
      },
    )

    const errors = stderr
      .replaceAll(testRoot, '<root>')
      .replaceAll(pool, '<pool>')
      .match(/^(?:Caused by: )?Error: .*$/gm)

    expect(exitCode).toBe(1)
    expect(errors).toEqual([
      'Error: [vitest-pool]: Failed to start <pool> worker for test files <root>/1.test.js.',
      'Caused by: Error: cannot load jsdom',
      'Error: [vitest-pool]: Failed to start <pool> worker for test files <root>/2.test.js.',
      'Caused by: Error: cannot load jsdom',
    ])
  },
)

test.for([
  ['forks', 'jsdom'],
  ['forks', 'happy-dom'],
  ['threads', 'jsdom'],
  ['threads', 'happy-dom'],
] as const)('%s with %s start every test file with a new window', async ([pool, environment]) => {
  const { stderr, testTree } = await runInlineTests(
    { '1.test.js': domTest, '2.test.js': domTest, '3.test.js': domTest },
    { pool, maxWorkers: 1, environment },
  )

  expect(stderr).toBe('')
  expect(testTree()).toEqual({
    '1.test.js': { dom: 'passed' },
    '2.test.js': { dom: 'passed' },
    '3.test.js': { dom: 'passed' },
  })
})
