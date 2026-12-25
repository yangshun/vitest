import type { Reporter, TestUserConfig } from 'vitest/node'
import { describe, expect, test } from 'vitest'
import { DefaultReporter, ForksPoolWorker } from 'vitest/node'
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

describe('hook events', () => {
  async function getSentEvents(reporters: Reporter[], config: TestUserConfig = {}, files = {}) {
    const sent = new Set<string>()
    class RecordingWorker extends ForksPoolWorker {
      name = 'recording'
      deserialize(data: any) {
        if (data.m === 'onTaskUpdate') {
          data.a[1].forEach(([, event]: [string, string]) => sent.add(event))
        }
        return super.deserialize(data)
      }
    }
    const { stderr, results } = await runInlineTests(
      { 'basic.test.js': testFile, ...files },
      {
        ...config,
        pool: {
          name: 'recording',
          createPoolWorker: (options) => new RecordingWorker(options),
        },
        reporters,
      },
    )
    expect(stderr).toBe('')
    expect(results[0].task.tasks[0].result?.hooks).toEqual({
      beforeEach: 'pass',
      afterEach: 'pass',
    })
    return Array.from(sent).filter((event) => event.includes('hook'))
  }

  const hookEvents = ['before-hook-start', 'before-hook-end', 'after-hook-start', 'after-hook-end']

  test('are not sent if no reporter reads them', async () => {
    expect(await getSentEvents([{ onTestCaseResult() {} }, new DefaultReporter()])).toEqual([])
  })

  test.for<[string, Reporter]>([
    ['onHookStart', { onHookStart() {} }],
    ['onHookEnd', { onHookEnd() {} }],
    ['onTaskUpdate', { onTaskUpdate() {} }],
    [
      'onHookEnd of a class that extends DefaultReporter',
      new (class extends DefaultReporter {
        onHookEnd() {}
      })(),
    ],
    [
      'the verbose summary',
      new DefaultReporter({ isTTY: true, summaryOptions: { verbose: true } }),
    ],
  ])('are sent for %s', async ([, reporter]) => {
    expect(await getSentEvents([reporter])).toEqual(hookEvents)
  })

  test('are sent if a custom runner reads the updates', async () => {
    const events = await getSentEvents(
      [{ onTestCaseResult() {} }],
      { runner: './runner.js' },
      {
        'runner.js': `
          import { TestRunner } from 'vitest'
          export default class extends TestRunner {
            onTaskUpdate() {}
          }
        `,
      },
    )
    expect(events).toEqual(hookEvents)
  })
})
