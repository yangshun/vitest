import { takeCoverage } from 'node:v8'
// oxlint-disable-next-line no-restricted-imports
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// the worker is killed before Node.js writes the coverage, and this is its last message
process.on('message', (message) => {
  if (message.type === 'stop') {
    takeCoverage()
  }
})

describe('suite', () => {
  beforeEach(() => {})
  afterEach(() => {})

  it('sync', () => {
    expect(1).toBe(1)
    expect({ a: [1] }).toEqual({ a: [1] })
  })

  it('async', async () => {
    const fn = vi.fn(() => 1)
    fn()
    expect(fn).toHaveBeenCalledTimes(1)
    await expect(Promise.resolve(1)).resolves.toBe(1)
  })
})
