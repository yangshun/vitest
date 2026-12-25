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

const modulesTest = `
import { createRequire } from 'node:module'
import { expect, test } from 'vitest'

test('modules', () => {
  const modules = Object.keys(createRequire(import.meta.url).cache)
  expect(modules.some((file) => file.split(/[\\\\/]/).includes('jsdom'))).toBe(typeof window !== 'undefined')
})
`

test.for([
  ['comments', {}],
  [
    'projects',
    {
      projects: [
        { test: { name: 'node', include: ['*.test.js'] } },
        { test: { name: 'dom', include: ['*.test.js'], environment: 'jsdom' } },
      ],
    },
  ],
] as const)('environments from %s are preloaded only for their files', async ([, config]) => {
  const { stderr, results } = await runInlineTests(
    {
      '1.test.js': modulesTest,
      '2.test.js': `// @vitest-environment ${'jsdom'}\n${modulesTest}`,
      '3.test.js': modulesTest,
      '4.test.js': `// @vitest-environment ${'jsdom'}\n${modulesTest}`,
      '5.test.js': modulesTest,
      'vitest.config.js': `export default { test: ${JSON.stringify(config)} }`,
    },
    { pool: 'forks', maxWorkers: 2 },
  )

  expect(stderr).toBe('')
  expect(results.every((module) => module.ok())).toBe(true)
})
