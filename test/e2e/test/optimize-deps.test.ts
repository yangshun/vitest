import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { playwright } from '@vitest/browser-playwright'
import { expect, test } from 'vitest'
import { runInlineTests, runVitest } from '../../test-utils'

test.for(['forks', 'threads', 'vmThreads', 'vmForks'])(
  'optimize deps optimizes them into node_modules/.vite - %s',
  async (pool) => {
    const { errorTree, stderr } = await runVitest({
      root: './fixtures/optimize-deps',
      pool,
    })

    expect(stderr).toBe('')
    expect(errorTree()).toMatchInlineSnapshot(`
    {
      "ssr.test.ts": {
        "import.meta.url": "passed",
      },
      "web.test.ts": {
        "import.meta.url": "passed",
      },
    }
  `)
  },
)

test.for([
  { name: 'default', define: undefined, nodeEnv: process.env.NODE_ENV },
  { name: 'define', define: { 'process.env.NODE_ENV': '"custom"' }, nodeEnv: 'custom' },
])(
  'browser mode replaces process.env.NODE_ENV in optimized dependencies - $name',
  async ({ define, nodeEnv }) => {
    const { stderr, errorTree, root } = await runInlineTests(
      {
        'vitest.config.js': { define, optimizeDeps: { include: ['env-package'] } },
        'node_modules/env-package/package.json':
          '{ "name": "env-package", "version": "1.0.0", "main": "./index.js" }',
        'node_modules/env-package/index.js': `exports.nodeEnv = process.env.NODE_ENV`,
        'basic.test.js': `
        import { expect, test } from 'vitest'
        import { nodeEnv } from 'env-package'

        test('has the same value everywhere', () => {
          expect(nodeEnv).toBe(${JSON.stringify(nodeEnv)})
          expect(process.env.NODE_ENV).toBe(${JSON.stringify(nodeEnv)})
        })
      `,
      },
      {
        browser: {
          enabled: true,
          headless: true,
          provider: playwright(),
          instances: [{ browser: 'chromium' }],
        },
      },
    )

    expect(stderr).toBe('')
    expect(errorTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "has the same value everywhere": "passed",
        },
      }
    `)
    if (!define) {
      const [file] = globSync('node_modules/.vite/**/deps/env-package.js', { cwd: root })
      expect(readFileSync(join(root, file), 'utf-8')).not.toContain('process.env.NODE_ENV')
    }
  },
)
