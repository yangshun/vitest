import { symlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'
import { runInlineTests, runVitest, useFS } from '../../test-utils'

const hasRegisterHooks = 'registerHooks' in process.getBuiltinModule('node:module')
const nodeMajor = Number.parseInt(process.versions.node)

const entries = Object.fromEntries(
  Array.from({ length: 1000 }, (_, i) => [`./entry-${i}`, { import: './index.js' }]),
)

function largePackage(name: string, type?: 'module' | 'commonjs') {
  return JSON.stringify({ name, type, exports: { '.': './index.js', './*': './*', ...entries } })
}

const esmPackage = {
  'node_modules/large/package.json': largePackage('large', 'module'),
  'node_modules/large/index.js': `
    export * from './a.js'
    export * from './b.js'
    export * from './nested/c.js'
    export const url = import.meta.url
  `,
  'node_modules/large/a.js': `
    export { shared as fromA } from './shared.js'
    export const urlA = import.meta.url
  `,
  'node_modules/large/b.js': `
    export { shared as fromB } from './shared.js'
    export const urlB = import.meta.url
  `,
  'node_modules/large/nested/package.json': '{ "type": "commonjs" }',
  'node_modules/large/nested/c.js': `
    exports.c = __filename
  `,
  'node_modules/large/shared.js': `
    globalThis.sharedCount = (globalThis.sharedCount || 0) + 1
    export const shared = { url: import.meta.url }
  `,
}

test('loads the files of a package with a large package.json once', async () => {
  const { stderr, testTree } = await runInlineTests(
    {
      ...esmPackage,
      'basic.test.js': `
      import { expect, test } from 'vitest'
      import * as large from 'large'

      test('resolves relative imports', async () => {
        const base = new URL('.', large.url).href
        expect(large.urlA).toBe(base + 'a.js')
        expect(large.urlB).toBe(base + 'b.js')
        expect(large.fromA.url).toBe(base + 'shared.js')
        expect(large.fromA).toBe(large.fromB)
        expect(large.c.replaceAll('\\\\', '/')).toMatch(/large\\/nested\\/c\\.js$/)
        expect((await import('large/shared.js')).shared).toBe(large.fromA)
        expect(globalThis.sharedCount).toBe(1)
      })
    `,
    },
    { pool: 'forks' },
  )
  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "resolves relative imports": "passed",
      },
    }
  `)
})

// the hook is only visible in the stack of a failed require
test.runIf(hasRegisterHooks && nodeMajor < 26)(
  'uses a module hook only while a package with a large package.json is imported',
  async () => {
    const { stderr, testTree } = await runInlineTests(
      {
        'node_modules/large/package.json': largePackage('large', 'module'),
        'node_modules/large/index.js': `
          import { createRequire } from 'node:module'
          import './a.js'

          const require = createRequire(import.meta.url)

          export function hasHook() {
            try {
              require('./missing.cjs')
            } catch (error) {
              return error.stack.includes('customization_hooks')
            }
          }
          export const duringImport = hasHook()
        `,
        'node_modules/large/a.js': ``,
        'node_modules/small/package.json':
          '{ "name": "small", "type": "module", "main": "./index.js" }',
        'node_modules/small/index.js': `
          import { createRequire } from 'node:module'

          export let hasHook = false
          try {
            createRequire(import.meta.url)('./missing.cjs')
          } catch (error) {
            hasHook = error.stack.includes('customization_hooks')
          }
        `,
        'basic.test.js': `
          import { expect, test } from 'vitest'

          test('uses a hook', async () => {
            const small = await import('small')
            const large = await import('large')
            expect(small.hasHook).toBe(false)
            expect(large.duringImport).toBe(true)
            expect(large.hasHook()).toBe(false)
          })
        `,
      },
      { pool: 'forks' },
    )
    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'basic.test.js': { 'uses a hook': 'passed' } })
  },
)

test.for(['missing.js', 'nested/missing.js'])(
  'reports the missing file %s of a package with a large package.json',
  async (file) => {
    const { stderr, testTree } = await runInlineTests(
      {
        'node_modules/large/package.json': largePackage('large', 'module'),
        'node_modules/large/index.js': `import './a.js'; import './${file}'`,
        'node_modules/large/a.js': ``,
        'basic.test.js': `
          import { expect, test } from 'vitest'

          test('fails', async () => {
            const error = await import('large').catch((error) => error)
            expect(error.code).toBe('ERR_MODULE_NOT_FOUND')
            const root = import.meta.dirname.replaceAll('\\\\', '/')
            expect(error.message.replaceAll('\\\\', '/').replaceAll(root, '<root>')).toBe(
              "Cannot find module '<root>/node_modules/large/${file}' imported from <root>/node_modules/large/index.js",
            )
          })
        `,
      },
      { pool: 'forks' },
    )
    expect(stderr).toBe('')
    expect(testTree()).toEqual({ 'basic.test.js': { fails: 'passed' } })
  },
)

test('a failed require has a location after a package with a large package.json is imported', async () => {
  const { errorTree } = await runInlineTests(
    {
      ...esmPackage,
      'basic.test.js': `
import { createRequire } from 'node:module'
import { test } from 'vitest'
import 'large'

const require = createRequire(import.meta.url)

test('fails', () => {
  require('./missing.cjs')
})
      `,
    },
    { pool: 'forks' },
  )
  expect(errorTree({ stackTrace: true })).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "fails": [
          "Cannot find module './missing.cjs'
    Require stack:
    - <root>/basic.test.js
        at basic.test.js:9:3",
        ],
      },
    }
  `)
})

test.skipIf(process.platform === 'win32')(
  'resolves symlinks inside a package with a large package.json',
  async () => {
    const root = resolve(import.meta.dirname, `../vitest-test-${crypto.randomUUID()}`)
    useFS(root, {
      'node_modules/large/package.json': largePackage('large', 'module'),
      'node_modules/large/index.js': `
        export { url as a } from './a.js'
        export { url as link } from './link.js'
        export { url as b } from './b.js'
      `,
      'node_modules/large/a.js': `export const url = import.meta.url`,
      'node_modules/large/b.js': `export const url = import.meta.url`,
      'node_modules/large/real/target.js': `export const url = import.meta.url`,
      'basic.test.js': `
        import { expect, test } from 'vitest'
        import { a, b, link } from 'large'

        test('uses real paths', () => {
          const base = new URL('.', a).href
          expect(link).toBe(base + 'real/target.js')
          expect(b).toBe(base + 'b.js')
        })
      `,
    })
    symlinkSync('real/target.js', resolve(root, 'node_modules/large/link.js'))
    const { stderr, errorTree } = await runVitest({ root, pool: 'forks' })
    expect(stderr).toBe('')
    expect(errorTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "uses real paths": "passed",
        },
      }
    `)
  },
)

test.runIf(hasRegisterHooks)(
  'module hooks of the user see the imports of a package with a large package.json',
  async () => {
    const other = {
      'node_modules/other/package.json': largePackage('other', 'module'),
      'node_modules/other/index.js': `import './sibling.js'; export { value } from './value.js'`,
      'node_modules/other/sibling.js': ``,
      'node_modules/other/value.js': `export const value = 'original'`,
    }
    const hooks = `
      export function resolve(specifier, context, nextResolve) {
        const result = nextResolve(specifier, context)
        const replace = (result) => result.url.endsWith('other/value.js')
          ? { ...result, url: 'data:text/javascript,export const value = "hooked"' }
          : result
        return result instanceof Promise ? result.then(replace) : replace(result)
      }
    `
    const { stderr, testTree } = await runInlineTests(
      {
        ...esmPackage,
        ...other,
        'hooks.mjs': hooks,
        'sync.test.js': `
        import module, { registerHooks } from 'node:module'
        import { expect, test } from 'vitest'
        import 'large'

        test('registerHooks', async () => {
          expect(registerHooks).toBe(module.registerHooks)
          registerHooks(await import('./hooks.mjs'))
          expect((await import('other')).value).toBe('hooked')
        })
      `,
        'async.test.js': `
        import { register } from 'node:module'
        import { expect, test } from 'vitest'
        import 'large'

        test('register', async () => {
          register(new URL('./hooks.mjs', import.meta.url))
          expect((await import('other')).value).toBe('hooked')
        })
      `,
        'sync-before.test.js': `
        import { registerHooks } from 'node:module'
        import { expect, test } from 'vitest'

        test('registerHooks before the first import', async () => {
          registerHooks(await import('./hooks.mjs'))
          await import('large')
          expect((await import('other')).value).toBe('hooked')
        })
      `,
        'async-before.test.js': `
        import { register } from 'node:module'
        import { expect, test } from 'vitest'

        test('register before the first import', async () => {
          register(new URL('./hooks.mjs', import.meta.url))
          await import('large')
          expect((await import('other')).value).toBe('hooked')
        })
      `,
      },
      { pool: 'forks', execArgv: ['--disable-warning=DEP0205'] },
    )
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "async-before.test.js": {
          "register before the first import": "passed",
        },
        "async.test.js": {
          "register": "passed",
        },
        "sync-before.test.js": {
          "registerHooks before the first import": "passed",
        },
        "sync.test.js": {
          "registerHooks": "passed",
        },
      }
    `)
  },
)

function pkg(name: string, version: string, rest: object = {}) {
  return {
    [`package.json`]: JSON.stringify({ name, version, type: 'module', ...rest }),
    [`value.js`]: `export default '${name}@${version}'`,
  }
}

function at(folder: string, files: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(files).map(([file, content]) => [`node_modules/${folder}/${file}`, content]),
  )
}

const importDep = `export { default } from 'dep/value'`
const depExports = { exports: { './value': './value.js' } }

const packages = {
  ...at('dep', pkg('dep', '1.0.0', depExports)),
  ...at('app', {
    ...pkg('app', '1.0.0', {
      exports: { '.': './index.js', './value': './self.js' },
      // Vitest shares the resolved imports only inside packages with a large `package.json`
      padding: 'x'.repeat(20_000),
    }),
    'self.js': `export default 'app itself'`,
    'index.js': `
      export { default as first } from './first.js'
      export { default as second } from './deep/second.js'
      export { default as nested } from './nested/index.js'
      export { default as nestedDeep } from './nested/deep/index.js'
      export { default as self } from './deep/self.js'
      export { default as unnamed } from './unnamed/index.js'
    `,
    'first.js': importDep,
    'deep/second.js': importDep,
    'deep/self.js': `export { default } from 'app/value'`,
    'nested/index.js': importDep,
    'nested/deep/index.js': importDep,
    // it hides the name of the package, so the import finds the package in \`node_modules\`
    'unnamed/package.json': `{ "type": "module" }`,
    'unnamed/index.js': `export { default } from 'app/value'`,
  }),
  ...at('app/nested/node_modules/dep', pkg('dep', '2.0.0', depExports)),
  ...at(
    'app/unnamed/node_modules/app',
    pkg('app', '2.0.0', { exports: { './value': './value.js' } }),
  ),
}

test.for(['forks', 'threads'] as const)(
  '%s pool resolves the packages of every file like Node.js',
  async (pool) => {
    const { stderr, testTree } = await runInlineTests(
      {
        ...packages,
        'basic.test.js': `
          import { expect, test } from 'vitest'
          import * as app from 'app'

          test('versions', () => {
            expect({ ...app }).toEqual({
              first: 'dep@1.0.0',
              second: 'dep@1.0.0',
              nested: 'dep@2.0.0',
              nestedDeep: 'dep@2.0.0',
              self: 'app itself',
              unnamed: 'app@2.0.0',
            })
          })
        `,
      },
      { pool },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "versions": "passed",
        },
      }
    `)
  },
)

test.runIf(hasRegisterHooks)('a preloaded loader is asked for every import', async () => {
  const { stderr, testTree } = await runInlineTests({
    ...packages,
    'loader.mjs': `
      import module from 'node:module'

      module.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === 'dep/value') {
            const importer = context.parentURL.split('/').pop()
            return { url: 'data:text/javascript,export default "' + importer + '"', shortCircuit: true }
          }
          return nextResolve(specifier, context)
        },
      })
    `,
    'vitest.config.js': `
      export default {
        test: { pool: 'forks', execArgv: ['--import', new URL('./loader.mjs', import.meta.url).href] },
      }
    `,
    'basic.test.js': `
      import { expect, test } from 'vitest'
      import { first, second } from 'app'

      test('importers', () => {
        expect([first, second]).toEqual(['first.js', 'second.js'])
      })
    `,
  })

  expect(stderr).toBe('')
  expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "importers": "passed",
      },
    }
  `)
})

test.runIf(hasRegisterHooks && nodeMajor < 26)(
  'a package is resolved once while a large package is imported',
  async () => {
    const { stderr, testTree } = await runInlineTests(
      {
        ...packages,
        ...at('app', {
          'index.js': `
          import { rmSync } from 'node:fs'

          const { default: first } = await import('./first.js')
          // Node.js does not find the file again, but the module is already loaded
          rmSync(new URL('../dep/value.js', import.meta.url))
          const { default: second } = await import('./deep/second.js')
          export { first, second }
        `,
        }),
        'basic.test.js': `
        import { expect, test } from 'vitest'
        import { first, second } from 'app'

        test('values', () => {
          expect([first, second]).toEqual(['dep@1.0.0', 'dep@1.0.0'])
        })
      `,
      },
      { pool: 'forks' },
    )

    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
    {
      "basic.test.js": {
        "values": "passed",
      },
    }
  `)
  },
)

test('a failed require in a large package keeps its location', async () => {
  const { stderr } = await runInlineTests(
    {
      ...packages,
      ...at('app', {
        'index.js': `import './fail.cjs'`,
        'fail.cjs': `
function load() {
  return require('missing-package')
}
load()
`,
      }),
      'basic.test.js': `import 'app'`,
    },
    { pool: 'forks' },
  )

  const frames = stderr.split('\n').filter((line) => line.includes('❯'))
  expect(frames).toMatchInlineSnapshot(`
    [
      " ❯ load node_modules/app/fail.cjs:3:10",
      " ❯ Object.<anonymous> node_modules/app/fail.cjs:5:1",
    ]
  `)
})
