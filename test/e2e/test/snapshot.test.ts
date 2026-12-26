import { describe, expect, test } from 'vitest'
import { runInlineTests, runVitest } from '../../test-utils'

test('resolveSnapshotPath context', async () => {
  const { stderr, ctx } = await runVitest({
    root: './fixtures/snapshot-path-context',
  })
  expect(stderr).toBe('')
  expect(
    Object.fromEntries(
      ctx!.state.getFiles().map((f) => [`${f.projectName}|${f.name}`, f.result?.state]),
    ),
  ).toMatchInlineSnapshot(`
    {
      "project1|basic.test.ts": "pass",
      "project2|basic.test.ts": "pass",
    }
  `)
})

describe.for(['forks', 'threads', 'vmThreads'] as const)('snapshot path in %s', (pool) => {
  const snapshotTest = `
    import { expect, test } from 'vitest'
    test('basic', () => { expect(1).toMatchSnapshot() })
  `

  test('is the default one if only a project has resolveSnapshotPath', async () => {
    const { stderr, fs } = await runInlineTests(
      {
        'vitest.config.js': `
          export default {
            test: {
              projects: [{ test: { name: 'project', resolveSnapshotPath: () => 'ignored' } }],
            },
          }
        `,
        'a.test.js': snapshotTest,
        'nested/b.test.js': snapshotTest,
      },
      { pool, isolate: false, update: true },
    )

    expect(stderr).toBe('')
    expect(fs.readdir('__snapshots__')).toEqual(['a.test.js.snap'])
    expect(fs.readdir('nested/__snapshots__')).toEqual(['b.test.js.snap'])
  })

  test('is the one returned from the root resolveSnapshotPath', async () => {
    const { stderr, fs } = await runInlineTests(
      {
        'vitest.config.js': `
          import { basename, join } from 'node:path'
          export default {
            test: {
              projects: [{ test: { name: 'project' } }],
              resolveSnapshotPath: (testPath, extension, { config }) =>
                join(import.meta.dirname, config.name, basename(testPath) + extension),
            },
          }
        `,
        'a.test.js': snapshotTest,
        'nested/b.test.js': snapshotTest,
      },
      { pool, isolate: false, update: true },
    )

    expect(stderr).toBe('')
    expect(fs.readdir('project')).toEqual(['a.test.js.snap', 'b.test.js.snap'])
    expect(fs.readdir('nested')).toEqual(['b.test.js'])
  })
})
