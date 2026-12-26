import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

test.for(['forks', 'vmForks'] as const)(
  'V8 stores the exports of modules as fast properties (%s)',
  async (pool) => {
    const { stderr, testTree } = await runInlineTests(
      {
        'math.js': `
          export const value = 1
          export function add(a, b) { return a + b }
        `,
        'named.js': `export { value } from './math.js'`,
        'all.js': `export * from './math.js'`,
        'basic.test.js': `
          import { expect, test } from 'vitest'
          import * as all from './all.js'
          import * as math from './math.js'
          import * as named from './named.js'

          const hasFastProperties = new Function('object', 'return %HasFastProperties(object)')

          test.for(Object.entries({ all, math, named }))('%s', ([_, module]) => {
            let sum = 0
            // V8 changes the object when the code that reads it runs often
            for (let i = 0; i < 10_000; i++) {
              sum += module.value
            }
            expect(sum).toBe(10_000)
            expect(hasFastProperties(module)).toBe(true)
          })
        `,
      },
      { pool, execArgv: ['--allow-natives-syntax'] },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "all": "passed",
          "math": "passed",
          "named": "passed",
        },
      }
    `)
  },
)
