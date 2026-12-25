import { describe, expect, test } from 'vitest'
import { runInlineTests } from '../../../test-utils'

const testFile = `
  import { afterEach, beforeEach, test } from 'vitest'
  beforeEach(() => {})
  afterEach(() => {})
  test('first', () => {})
  test('second', () => {})
`

describe('errors of reporters', () => {
  test.for(['throws', 'rejects'] as const)(
    'every event is reported when a reporter %s',
    async (type) => {
      const events: string[] = []
      function report(event: string) {
        events.push(event)
        if (type === 'rejects') {
          return Promise.reject(new Error(event))
        }
        throw new Error(event)
      }
      const { errorTree, exitCode } = await runInlineTests(
        { 'basic.test.js': testFile },
        {
          reporters: [
            {
              onTestModuleStart: () => report('module start'),
              onTestCaseReady: (testCase) => report(`${testCase.name} ready`),
              onHookStart: (hook) => report(`${hook.name} start`),
              onHookEnd: (hook) => report(`${hook.name} end`),
              onTestCaseResult: (testCase) => report(`${testCase.name} result`),
              onTestModuleEnd: () => report('module end'),
            },
          ],
        },
      )

      expect(events).toMatchInlineSnapshot(`
        [
          "module start",
          "first ready",
          "beforeEach start",
          "beforeEach end",
          "afterEach start",
          "afterEach end",
          "first result",
          "second ready",
          "beforeEach start",
          "beforeEach end",
          "afterEach start",
          "afterEach end",
          "second result",
          "module end",
        ]
      `)
      expect(errorTree()).toEqual({
        __unhandled_errors__: events,
        'basic.test.js': { first: 'passed', second: 'passed' },
      })
      expect(exitCode).toBe(1)
    },
  )
})

test('an event waits for the promise that a reporter returned for the previous event', async () => {
  const events: string[] = []
  const report = async (event: string) => {
    events.push(`${event} start`)
    await new Promise((resolve) => setTimeout(resolve, 5))
    events.push(`${event} end`)
  }
  await runInlineTests(
    { 'basic.test.js': testFile },
    {
      reporters: [
        {
          onTestCaseReady: (testCase) => report(`${testCase.name} ready`),
          onTestCaseResult: (testCase) => report(`${testCase.name} result`),
        },
      ],
    },
  )
  expect(events).toMatchInlineSnapshot(`
    [
      "first ready start",
      "first ready end",
      "first result start",
      "first result end",
      "second ready start",
      "second ready end",
      "second result start",
      "second result end",
    ]
  `)
})

test('synchronous reporters get the events of a single update without waiting', async () => {
  const events: string[] = []
  await runInlineTests(
    { 'basic.test.js': testFile },
    {
      reporters: [
        {
          onTestCaseReady(testCase) {
            events.push(`${testCase.name} ready`)
            queueMicrotask(() => events.push(`microtask of ${testCase.name}`))
          },
          onTestCaseResult: (testCase) => void events.push(`${testCase.name} result`),
        },
      ],
    },
  )
  expect(events.indexOf('microtask of second')).toBeGreaterThan(events.indexOf('second result'))
})
