import { expect, test } from 'vitest'
import { runInlineTests } from '../../test-utils'

test.for(['forks', 'vmThreads'] as const)(
  'inlined modules get `require` and `import.meta` in %s',
  async (pool) => {
    const meta = `export const meta = { ...import.meta }`
    const { stderr, testTree } = await runInlineTests(
      {
        'eval.js': `export const run = (code) => eval(code)`,
        'escaped.js': `export const join = r\\u0065quire('node:path').join`,
        'src/plain.js': meta,
        'src/.hidden/a@b.js': meta,
        'src/[id] 100%.js': meta,
        'src/(group)/ünicode.js': meta,
        'basic.test.js': `
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { join as escapedJoin } from './escaped.js'
import { run } from './eval.js'

test('eval can use require', () => {
  expect(run('require("node:path").join("a", "b")')).toBe(join('a', 'b'))
})

test('escaped require is defined', () => {
  expect(escapedJoin('a', 'b')).toBe(join('a', 'b'))
})

const modules = import.meta.glob('./src/**/*.js', { eager: true, exhaustive: true })

test('import.meta is correct', () => {
  expect(Object.keys(modules)).toHaveLength(4)
  for (const [path, { meta }] of Object.entries(modules)) {
    const filename = join(import.meta.dirname, path)
    expect(meta.filename).toBe(filename)
    expect(meta.dirname).toBe(dirname(filename))
    expect(new URL(meta.url).href).toBe(meta.url)
    expect(decodeURI(meta.url)).toBe(decodeURI(pathToFileURL(filename).href))
  }
})
`,
      },
      { pool },
    )
    expect(stderr).toBe('')
    expect(testTree()).toMatchInlineSnapshot(`
      {
        "basic.test.js": {
          "escaped require is defined": "passed",
          "eval can use require": "passed",
          "import.meta is correct": "passed",
        },
      }
    `)
  },
)
