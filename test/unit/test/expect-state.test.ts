import { expect, test } from 'vitest'

test('the global and the local expect of a test share the state', (context) => {
  expect(1).toBe(1)
  context.expect(1).toBe(1)
  expect(1).toBe(1)

  expect(context.expect.getState()).toBe(expect.getState())
  expect(context.expect.getState().assertionCalls).toBe(4)
  expect(expect.getState().currentTestName).toBe(context.task.fullTestName)
  expect(expect.getState().testPath).toBe(context.task.file.filepath)

  context.expect.setState({ environment: 'custom' })
  expect(expect.getState()).toMatchObject({ environment: 'custom' })
})

test('the state does not leak to the next test', (context) => {
  expect(expect.getState().environment).not.toBe('custom')
  expect(context.expect.getState().assertionCalls).toBe(1)
})

let attempts = 0
test('each attempt counts its own assertions', { retry: 1 }, () => {
  expect.assertions(1)
  expect(++attempts).toBe(2)
})

test.fails('`expect.assertions` counts the global and the local expect', (context) => {
  expect.assertions(3)
  expect(1).toBe(1)
  context.expect(1).toBe(1)
})
