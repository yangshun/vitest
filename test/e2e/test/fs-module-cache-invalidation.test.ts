import { readdirSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'pathe'
import { describe, expect, test } from 'vitest'
import { readModuleCacheFolders, runInlineTests, runVitest, useTmpFS } from '#test-utils'

function cacheTimestamps(cachePath: string) {
  const folders = readModuleCacheFolders(cachePath)
  expect(folders).toHaveLength(1)
  return readdirSync(folders[0])
    .filter((file) => file !== 'compile-cache')
    .map((file) => [file, statSync(join(folders[0], file)).mtimeMs])
}

// The import check must not report a false miss, or the cache is rewritten on
// every run: virtual modules resolve to ids that are not files.
test('an unchanged module graph is served from the cache', async () => {
  const cold = await runInlineTests({
    'vitest.config.js': /* js */ `
      export default {
        plugins: [
          {
            name: 'answer',
            resolveId(id) {
              if (id === 'virtual:answer') return '\\0virtual:answer'
            },
            load(id) {
              if (id === '\\0virtual:answer') return 'export const answer = 42'
            },
          },
        ],
        test: {
          fsModuleCache: true,
          fsModuleCachePath: './node_modules/.vitest-fs-cache',
        },
      }
    `,
    'src/a.ts': /* ts */ `
      import { answer } from 'virtual:answer'
      import { value } from './b'
      export const sum = answer + value
    `,
    'src/b.ts': `export const value = 1`,
    'src/a.test.ts': /* ts */ `
      import { expect, it } from 'vitest'
      import { sum } from './a'
      it('reads it', () => {
        expect(sum).toBe(43)
      })
    `,
  })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  const cachePath = join(cold.root, 'node_modules/.vitest-fs-cache')
  const timestamps = cacheTimestamps(cachePath)
  expect(timestamps.length).toBeGreaterThan(1)

  const warm = await runVitest({ root: cold.root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  expect(cacheTimestamps(cachePath)).toEqual(timestamps)
})

// An id can look like an absolute path without being a file, so the url does
// not give it back. Windows cannot run such a module: its url has no drive
// letter, which is not a valid file url there.
test.skipIf(process.platform === 'win32')(
  'an import with an id that its url does not give back is served from the cache',
  async () => {
    const cold = await runInlineTests({
      'vitest.config.js': /* js */ `
        export default {
          plugins: [
            {
              name: 'base',
              resolveId(id) {
                if (id === 'virtual:base' || id === '/virtual/base') return '/virtual/base'
              },
              load(id) {
                if (id === '/virtual/base') return 'export const base = 42'
              },
            },
          ],
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'src/a.ts': /* ts */ `
        import { base } from 'virtual:base'
        export const sum = base + 1
      `,
      'src/a.test.ts': /* ts */ `
        import { expect, it } from 'vitest'
        import { sum } from './a'
        it('reads it', () => {
          expect(sum).toBe(43)
        })
      `,
    })
    expect(cold.stderr).toBe('')
    expect(cold.errorTree()).toMatchInlineSnapshot(`
      {
        "src/a.test.ts": {
          "reads it": "passed",
        },
      }
    `)
    await cold.ctx?.close()

    const cachePath = join(cold.root, 'node_modules/.vitest-fs-cache')
    const timestamps = cacheTimestamps(cachePath)
    expect(timestamps.length).toBeGreaterThan(1)

    const warm = await runVitest({ root: cold.root })
    expect(warm.stderr).toBe('')
    expect(warm.errorTree()).toMatchInlineSnapshot(`
      {
        "src/a.test.ts": {
          "reads it": "passed",
        },
      }
    `)
    expect(cacheTimestamps(cachePath)).toEqual(timestamps)
  },
)

// A cached transform embeds the resolved URLs of its imports, so it has to be
// dropped when those imports no longer resolve to the same modules, even if
// the importer's own source did not change (a branch switch renames a file).
test('a cached importer is re-transformed after its dependency is renamed', async () => {
  const structure = {
    'src/a.ts': `export { value } from './b'`,
    'src/b.ts': `export const value = 1`,
    'src/a.test.ts': /* ts */ `
      import { expect, it } from 'vitest'
      import { value } from './a'
      it('reads it', () => {
        expect(value).toBe(1)
      })
    `,
  }
  const config = {
    fsModuleCache: true,
    fsModuleCachePath: './node_modules/.vitest-fs-cache',
  }

  const cold = await runInlineTests(structure, config)
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  cold.fs.renameFile('src/b.ts', 'src/b.tsx')

  const warm = await runVitest({ root: cold.root, ...config })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
})

// Vite only lets a client environment read files outside `server.fs.allow`
// when import analysis saw them being imported. A cached importer skips import
// analysis, so its out-of-root imports have to be registered by the cache.
test('a changed dependency outside the root loads after its importer is served from the cache', async () => {
  const fs = useTmpFS(
    {
      'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
      // keeps the workspace root at app/, so shared/ is outside `server.fs.allow`
      'app/pnpm-workspace.yaml': '',
      'app/vitest.config.mjs': /* js */ `
        export default {
          test: {
            environment: 'jsdom',
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'app/src/a.test.ts': /* ts */ `
        import { expect, it } from 'vitest'
        import { value } from '../../shared/index'
        it('reads it', () => {
          expect(value).toBe(1)
        })
      `,
      'shared/index.ts': `export * from './b'`,
      'shared/b.ts': `export const value = 1`,
    },
    false,
  )
  const root = join(fs.root, 'app')

  const cold = await runVitest({ root })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  fs.editFile('shared/b.ts', (content) => `${content}\nexport const probe = 2\n`)

  const warm = await runVitest({ root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
})

// Imports from outside the root are rewritten to /@fs/ urls, which the
// resolver accepts without checking that the file still exists.
test('a cached importer is re-transformed after a dependency outside the root is renamed', async () => {
  const fs = useTmpFS(
    {
      'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
      'app/vitest.config.mjs': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'app/src/a.test.ts': /* ts */ `
        import { expect, it } from 'vitest'
        import { value } from '../../shared/index'
        it('reads it', () => {
          expect(value).toBe(1)
        })
      `,
      'shared/index.ts': `export * from './b'`,
      'shared/b.ts': `export const value = 1`,
    },
    false,
  )
  const root = join(fs.root, 'app')

  const cold = await runVitest({ root })
  expect(cold.stderr).toBe('')
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
  await cold.ctx?.close()

  fs.renameFile('shared/b.ts', 'shared/b.tsx')

  const warm = await runVitest({ root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/a.test.ts": {
        "reads it": "passed",
      },
    }
  `)
})

// Vite keeps a dynamic import that does not resolve as written, and the
// mocker turns static imports into dynamic ones.
test('a cached importer is re-transformed after its unresolved import is created', async () => {
  const fs = useTmpFS(
    {
      'app/package.json': JSON.stringify({ name: 'app', type: 'module' }),
      'app/pnpm-workspace.yaml': '',
      'app/vitest.config.mjs': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'app/src/nested.test.js': /* js */ `
        import { expect, it } from 'vitest'
        it('loads the shared value', async () => {
          const { value } = await import('../../shared/value.js')
          expect(value).toBe(1)
        })
      `,
      'app/src/format.js': `export const format = (value) => String(value)`,
      'app/src/mocked.test.js': /* js */ `
        import { expect, it, vi } from 'vitest'
        import { value } from '../../shared/value.js'
        import { format } from './format.js'

        vi.mock('./format.js', () => ({ format: (value) => 'mocked ' + value }))

        it('formats the shared value', () => {
          expect(format(value)).toBe('mocked 1')
        })
      `,
    },
    false,
  )
  const root = join(fs.root, 'app')

  const cold = await runVitest({ root })
  expect(cold.errorTree()).toMatchInlineSnapshot(`
    {
      "src/mocked.test.js": {
        "__module_errors__": [
          "Cannot find module '/shared/value.js' imported from <root>/src/mocked.test.js",
        ],
      },
      "src/nested.test.js": {
        "loads the shared value": [
          "Cannot find module '/shared/value.js' imported from <root>/src/nested.test.js",
        ],
      },
    }
  `)
  await cold.ctx?.close()

  fs.createFile('shared/value.js', `export const value = 1`)

  const warm = await runVitest({ root })
  expect(warm.stderr).toBe('')
  expect(warm.errorTree()).toMatchInlineSnapshot(`
    {
      "src/mocked.test.js": {
        "formats the shared value": "passed",
      },
      "src/nested.test.js": {
        "loads the shared value": "passed",
      },
    }
  `)
})

// The urls of these imports stay the same, but the files behind them don't.
describe('a cached importer is re-transformed after its import resolves to another file', () => {
  const importer = (specifier: string) => ({
    'src/a.ts': `export { value } from '${specifier}'`,
    'src/a.test.ts': /* ts */ `
      import { expect, inject, it } from 'vitest'
      import { value } from './a'
      it('reads it', () => {
        expect(value).toBe(inject('expected'))
      })
    `,
  })

  test.for<{
    name: string
    structure: Record<string, string>
    change: (fs: ReturnType<typeof useTmpFS>) => void
  }>([
    {
      name: 'a file is replaced by a folder with an index file',
      structure: { ...importer('./b.ts'), 'src/b.ts': `export const value = 1` },
      change(fs) {
        rmSync(fs.resolveFile('src/b.ts'))
        fs.createFile('src/b.ts/index.ts', `export const value = 2`)
      },
    },
    {
      name: 'a file is replaced by a link',
      structure: {
        ...importer('./b'),
        'src/b.ts': `export const value = 1`,
        // only the real location of the linked file can import this
        'src/nested/c.ts': `export { value } from './value'`,
        'src/nested/value.ts': `export const value = 2`,
      },
      change(fs) {
        rmSync(fs.resolveFile('src/b.ts'))
        symlinkSync(fs.resolveFile('src/nested/c.ts'), fs.resolveFile('src/b.ts'), 'file')
      },
    },
    {
      name: 'a folder is replaced by a link',
      structure: {
        ...importer('./b/index'),
        'src/b/index.ts': `export const value = 1`,
        'src/nested/c/index.ts': `export { value } from '../value'`,
        'src/nested/value.ts': `export const value = 2`,
      },
      change(fs) {
        rmSync(fs.resolveFile('src/b'), { recursive: true })
        symlinkSync(fs.resolveFile('src/nested/c'), fs.resolveFile('src/b'), 'junction')
      },
    },
    {
      name: 'a deleted folder is replaced by a file',
      structure: { ...importer('./b'), 'src/b/index.ts': `export const value = 1` },
      change(fs) {
        rmSync(fs.resolveFile('src/b'), { recursive: true })
        fs.createFile('src/b.ts', `export const value = 2`)
      },
    },
    {
      name: 'a plugin changes the file that Vite resolves',
      structure: {
        ...importer('./b'),
        'src/b.ts': `export const value = 1`,
        'src/b.override.ts': `export const value = 2`,
        'overrides.txt': '',
      },
      change(fs) {
        fs.editFile('overrides.txt', () => 'enabled')
      },
    },
  ])('$name', async ({ structure, change }) => {
    const fs = useTmpFS(
      {
        'package.json': JSON.stringify({ type: 'module' }),
        'vitest.config.js': /* js */ `
          import { readFileSync } from 'node:fs'

          export default {
            plugins: [
              {
                name: 'overrides',
                enforce: 'pre',
                async resolveId(id, importer, options) {
                  const resolved = await this.resolve(id, importer, { ...options, skipSelf: true })
                  if (resolved?.id.endsWith('/b.ts') && isEnabled()) {
                    return resolved.id.replace('/b.ts', '/b.override.ts')
                  }
                },
              },
            ],
            test: {
              fsModuleCache: true,
              fsModuleCachePath: './node_modules/.vitest-fs-cache',
            },
          }

          function isEnabled() {
            try {
              return !!readFileSync(new URL('./overrides.txt', import.meta.url), 'utf-8')
            } catch {
              return false
            }
          }
        `,
        ...structure,
      },
      false,
    )

    for (const expected of [1, 2]) {
      const { stderr, errorTree, ctx } = await runVitest({
        root: fs.root,
        provide: { expected } as any,
      })
      expect(stderr).toBe('')
      expect(errorTree()).toEqual({ 'src/a.test.ts': { 'reads it': 'passed' } })
      await ctx?.close()
      if (expected === 1) {
        change(fs)
      }
    }
  })
})
