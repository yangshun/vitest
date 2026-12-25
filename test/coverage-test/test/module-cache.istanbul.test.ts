import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished } from 'vitest'
import { readCoverageJson, runVitest, test } from '../utils'

test('hits of multiple test files are the same when modules are loaded from fsModuleCache', async () => {
  const fsModuleCachePath = mkdtempSync(join(tmpdir(), 'vitest-coverage-'))
  onTestFinished(() => rmSync(fsModuleCachePath, { recursive: true, force: true }))

  async function getCoverage() {
    await runVitest({
      include: ['fixtures/test/merge-fixture-*.test.ts'],
      fsModuleCache: true,
      fsModuleCachePath,
      coverage: { reporter: 'json' },
    })

    return readCoverageJson()
  }

  const transformed = await getCoverage()
  const cached = await getCoverage()

  const { f, s, fnMap } = transformed['<process-cwd>/fixtures/src/math.ts']

  expect(Object.values(fnMap).map(({ name }) => name)).toEqual([
    'sum',
    'subtract',
    'multiply',
    'remainder',
  ])
  expect(Object.values(f)).toEqual([1, 0, 2, 0])
  expect(Object.values(s)).toEqual([1, 0, 2, 0])
  expect(cached).toEqual(transformed)
})
