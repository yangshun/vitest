import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

test.for(['forks', 'threads'] as const)(
  '%s pool workers do not fetch modules that the server already processed',
  async (pool) => {
    const testFile = `
      import { expect, test } from 'vitest'
      import { value } from './dep.js'
      import constructor from 'virtual:constructor'
      import { external } from 'external'

      test('imports', () => {
        expect([value, constructor, external]).toEqual(['nested', 'virtual', 'external'])
      })
    `
    const { stderr, testTree, ctx } = await runInlineTests(
      {
        'node_modules/external/package.json': '{ "type": "module", "exports": "./index.js" }',
        'node_modules/external/index.js': `export const external = 'external'`,
        'nested.js': `export const value = 'nested'`,
        'dep.js': `export { value } from './nested.js'`,
        'a.test.js': testFile,
        'b.test.js': testFile,
        'c.test.js': testFile,
        'vitest.config.js': `
          export default {
            plugins: [{
              name: 'virtual',
              resolveId: (id) => id === 'virtual:constructor' ? '\\0constructor' : undefined,
              load: (id) => id === '\\0constructor' ? 'export default "virtual"' : undefined,
            }],
          }
        `,
      },
      { pool, maxWorkers: 1, fsModuleCache: true },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "a.test.js": {
          "imports": "passed",
        },
        "b.test.js": {
          "imports": "passed",
        },
        "c.test.js": {
          "imports": "passed",
        },
      }
    `)

    const fetches = Object.entries(ctx!.state.metadata[''].duration)
      .map(([url, durations]) => `${url.replace(/^.*\/(?=[^/]+$)/, '')}: ${durations.length}`)
      .filter((line) => !line.includes('.test.js'))
      .sort()
    expect(fetches).toMatchInlineSnapshot(`
      [
        "__x00__constructor: 1",
        "dep.js: 1",
        "index.js: 3",
        "nested.js: 1",
      ]
    `)
  },
)
