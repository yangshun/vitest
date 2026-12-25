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

        const hang = () => new Promise(() => {})

        const custom = TestRunner.createTaskCollector(function (name, fn) {
          TestRunner.getCurrentSuite().task(name + ' first', { ...this, handler: fn })
          TestRunner.getCurrentSuite().task(name + ' second', { ...this, handler: fn })
        })

        custom.each([1, 2])('custom %i', hang)
        custom.extend({ fixture: 1 }).each([1, 2])('extended custom %i', hang)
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
    return `${testCase.name}: line ${testCase.location?.line}, timeout at line ${stack?.line}`
  })
  expect(lines).toMatchInlineSnapshot(`
    [
      "each 1: line 6, timeout at line 6",
      "each 2: line 6, timeout at line 6",
      "for 1: line 7, timeout at line 7",
      "for 2: line 7, timeout at line 7",
      "extended 1: line 8, timeout at line 8",
      "extended 2: line 8, timeout at line 8",
      "single: line 9, timeout at line 9",
      "each after single 1: line 10, timeout at line 10",
      "each after single 2: line 10, timeout at line 10",
      "custom 1 first: line 7, timeout at line 7",
      "custom 1 second: line 8, timeout at line 8",
      "custom 2 first: line 7, timeout at line 7",
      "custom 2 second: line 8, timeout at line 8",
      "extended custom 1 first: line 7, timeout at line 7",
      "extended custom 1 second: line 8, timeout at line 8",
      "extended custom 2 first: line 7, timeout at line 7",
      "extended custom 2 second: line 8, timeout at line 8",
    ]
  `)
})

test('task locations are found in files with special characters and in helpers', async () => {
  const content = `
    import { describe, test, vi } from 'vitest'
    import { defineTest, defineHelperTest } from './basic.helper.js'

    describe('suite', () => {
      test('test', () => {})
      test.each([1, 2])('each %i', () => {})
    })
    defineTest('from another file')
    vi.defineHelper(() => test('from a helper', () => {}))()
    defineHelperTest('from a helper of another file')
  `
  const { ctx, stderr } = await runInlineTests(
    {
      'basic.helper.js': `
        import { test, vi } from 'vitest'
        export const defineTest = name => test(name, () => {})
        export const defineHelperTest = vi.defineHelper(name => test(name, () => {}))
      `,
      'basic.test.js': content,
      'with (space) é.test.js': content,
    },
    { includeTaskLocation: true },
  )

  expect(stderr).toBe('')
  const locations = ctx!.state.getTestModules().map((testModule) =>
    [...testModule.children.allSuites(), ...testModule.children.allTests()].map(
      // the columns depend on the version of Vite
      ({ name, location }) => `${name}: line ${location?.line}`,
    ),
  )
  expect(locations).toHaveLength(2)
  expect(locations[1]).toEqual(locations[0])
  expect(locations[0]).toMatchInlineSnapshot(`
    [
      "suite: line 5",
      "test: line 6",
      "each 1: line 7",
      "each 2: line 7",
      "from another file: line 9",
      "from a helper: line 10",
      "from a helper of another file: line 11",
    ]
  `)
})
