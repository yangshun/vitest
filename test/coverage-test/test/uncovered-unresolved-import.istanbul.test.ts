import { basename } from 'node:path'
import { expect } from 'vitest'
import { runInlineTests } from '../../test-utils'
import { test } from '../utils'

function runWithUnresolvedImport(environment: string) {
  return runInlineTests(
    {
      'basic.test.js': `
        import { test } from 'vitest'
        test('basic', () => {})
      `,
      'src/untested.js': `
        import missing from './missing'
        export function untested() { return missing }
      `,
    },
    {
      environment,
      coverage: {
        enabled: true,
        provider: 'istanbul',
        include: ['src/**'],
        reporter: [['text-summary', { file: 'summary.txt' }]],
      },
    },
  )
}

test('untested file with an unresolved import is reported in node', async () => {
  const { stderr, fs } = await runWithUnresolvedImport('node')

  expect(stderr).toBe('')
  expect(fs.readFile('coverage/summary.txt')).toMatchInlineSnapshot(`
    "
    =============================== Coverage summary ===============================
    Statements   : 0% ( 0/1 )
    Branches     : 100% ( 0/0 )
    Functions    : 0% ( 0/1 )
    Lines        : 0% ( 0/1 )
    ================================================================================
    "
  `)
})

test('untested file with an unresolved import fails the run in happy-dom', async () => {
  const { stderr, fs } = await runWithUnresolvedImport('happy-dom')
  const error = stderr.split('\n').find((line) => line.includes('Failed to resolve'))

  expect(
    error?.replace(basename(fs.root), '<root>').replace(/cache=[\d-]+/, 'cache=<key>'),
  ).toMatchInlineSnapshot(
    `"Error: Failed to resolve import "./missing" from "<root>/src/untested.js?cache=<key>&vitest-uncovered-coverage=true". Does the file exist?"`,
  )
})
