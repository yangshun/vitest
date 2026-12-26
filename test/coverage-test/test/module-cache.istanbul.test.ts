import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished } from 'vitest'
import { readCoverageJson, runVitest, test } from '../utils'

function useModuleCache() {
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

  return { fsModuleCachePath, getCoverage }
}

test('hits of multiple test files are the same when modules are loaded from fsModuleCache', async () => {
  const { getCoverage } = useModuleCache()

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

test('a cached module is transformed again when its coverage data is missing', async () => {
  const { fsModuleCachePath, getCoverage } = useModuleCache()

  const transformed = await getCoverage()

  const files = readdirSync(fsModuleCachePath, { recursive: true, encoding: 'utf-8' })
  const coverageFiles = files.filter((file) => file.endsWith('.coverage.json'))
  expect(coverageFiles).not.toHaveLength(0)
  coverageFiles.forEach((file) => rmSync(join(fsModuleCachePath, file)))

  expect(await getCoverage()).toEqual(transformed)
})
