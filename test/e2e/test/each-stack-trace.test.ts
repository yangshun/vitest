import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

test('each case of a parameterized test has the location and the timeout error of its definition', async () => {
  const { ctx } = await runInlineTests(
    {
      'basic.test.ts': `
        import { test } from 'vitest'

        const hang = () => new Promise(() => {})

        test.each([1, 2])('each %i', hang)
        test.for([1, 2])('for %i', hang)
        test.extend('fixture', 1).each([1, 2])('extended %i', hang)
        test('single', hang)
        test.each([1, 2])('each after single %i', hang)
      `,
      'custom.test.ts': `
        import { TestRunner } from 'vitest'

        const custom = TestRunner.createTaskCollector(function (name, fn) {
          TestRunner.getCurrentSuite().task(name + ' first', { ...this, handler: fn })
          TestRunner.getCurrentSuite().task(name + ' second', { ...this, handler: fn })
        })

        custom.each([1, 2])('custom %i', () => {})
        custom.extend({ fixture: 1 }).each([1, 2])('extended custom %i', () => {})
      `,
    },
    { includeTaskLocation: true, testTimeout: 10 },
  )

  const tests = ctx!.state
    .getTestModules()
    .sort((a, b) => a.moduleId.localeCompare(b.moduleId))
    .flatMap((testModule) => [...testModule.children.allTests()])
  const lines = tests.map((testCase) => {
    const stack = testCase.result().errors?.[0]?.stacks?.[0]
    return `${testCase.name}: ${testCase.location?.line}:${testCase.location?.column}, timeout at ${stack?.line}:${stack?.column}`
  })
  expect(lines).toMatchInlineSnapshot(`
    [
      "each 1: 6:26, timeout at 6:26",
      "each 2: 6:26, timeout at 6:26",
      "for 1: 7:25, timeout at 7:25",
      "for 2: 7:25, timeout at 7:25",
      "extended 1: 8:47, timeout at 8:47",
      "extended 2: 8:47, timeout at 8:47",
      "single: 9:9, timeout at 9:9",
      "each after single 1: 10:26, timeout at 10:26",
      "each after single 2: 10:26, timeout at 10:26",
      "custom 1 first: 5:40, timeout at undefined:undefined",
      "custom 1 second: 6:40, timeout at undefined:undefined",
      "custom 2 first: 5:40, timeout at undefined:undefined",
      "custom 2 second: 6:40, timeout at undefined:undefined",
      "extended custom 1 first: 5:40, timeout at undefined:undefined",
      "extended custom 1 second: 6:40, timeout at undefined:undefined",
      "extended custom 2 first: 5:40, timeout at undefined:undefined",
      "extended custom 2 second: 6:40, timeout at undefined:undefined",
    ]
  `)
})
