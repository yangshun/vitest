import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

test.for(['forks', 'threads'])(
  'static imports of available modules are handled without a long promise chain in %s',
  async (pool) => {
    const names = Array.from({ length: 10 }, (_, i) => `dep${i}`)
    const { stderr, testTree } = await runInlineTests(
      {
        ...Object.fromEntries(names.map((name) => [`${name}.js`, `export const name = '${name}'`])),
        'start.js': `
          export const ticks = { count: 0, stopped: false }

          async function countTicks() {
            // the limit lets the worker continue if an import waits for the server
            while (!ticks.stopped && ticks.count < 1000) {
              await null
              ticks.count++
            }
          }
          countTicks()
        `,
        'stop.js': `
          import { ticks } from './start.js'
          ticks.stopped = true
        `,
        'graph.js': ['start', ...names, 'stop'].map((name) => `import './${name}.js'`).join('\n'),
        'basic.test.js': `
          import { expect, test } from 'vitest'
          import './graph.js'
          import { ticks } from './start.js'

          test('ticks', () => {
            // the promise chain of Vite and the mocker takes more than 200
            expect(ticks.count).toBeGreaterThan(0)
            expect(ticks.count).toBeLessThan(100)
          })
        `,
      },
      { pool },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "ticks": "passed",
        },
      }
    `)
  },
)

test('an import that is not awaited runs after the importer', async () => {
  const { stderr, testTree } = await runInlineTests({
    'log.js': `export const log = []`,
    'lazy.js': `
      import { log } from './log.js'
      log.push('lazy')
    `,
    'dep.js': `
      import { log } from './log.js'
      import('./lazy.js')
      log.push('dep')
    `,
    'entry.js': `
      import './dep.js'
      import { log } from './log.js'
      log.push('entry')
    `,
    'basic.test.js': `
      import { expect, test } from 'vitest'
      import './entry.js'
      import './lazy.js'
      import { log } from './log.js'

      test('order', () => {
        expect(log).toEqual(['dep', 'entry', 'lazy'])
      })
    `,
  })

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "order": "passed",
      },
    }
  `)
})

test('graphs that are imported in parallel run level by level', async () => {
  const module = (name: string, dep?: string) => `
    ${dep ? `import './${dep}.js'` : ''}
    globalThis.order?.push('${name}')
  `
  const { stderr, testTree } = await runInlineTests({
    'a.js': module('a', 'a1'),
    'a1.js': module('a1'),
    'b.js': module('b', 'b1'),
    'b1.js': module('b1', 'b2'),
    'b2.js': module('b2', 'b3'),
    'b3.js': module('b3', 'b4'),
    'b4.js': module('b4'),
    'basic.test.js': `
      import { expect, test, vi } from 'vitest'
      import './a.js'
      import './b.js'

      test('order', async () => {
        vi.resetModules()
        globalThis.order = []
        await Promise.all([import('./a.js'), import('./b.js')])
        expect(globalThis.order).toEqual(['a1', 'a', 'b4', 'b3', 'b2', 'b1', 'b'])
      })
    `,
  })

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "order": "passed",
      },
    }
  `)
})
