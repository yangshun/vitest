import type { TestModule, TestUserConfig } from 'vitest/node'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { describe, expect, test } from 'vitest'
import { readModuleCacheFolders, runInlineTests, runVitest } from '../../test-utils'

const probe = `
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'

const require = createRequire(createRequire(import.meta.url).resolve('vitest/package.json'))
const requireFromJsdom = createRequire(require.resolve('jsdom'))

test('probe', async ({ task }) => {
  document.body.innerHTML = '<p>text</p>'
  expect(document.querySelector('p').textContent).toBe('text')
  expect(getComputedStyle(document.querySelector('p')).display).toBe('block')

  const { JSDOM } = await import(pathToFileURL(require.resolve('jsdom')).href)
  expect(jsdom.constructor).toBe(JSDOM)
  expect(require('jsdom').JSDOM).toBe(JSDOM)
  const { CookieJar } = requireFromJsdom('tough-cookie')
  expect(jsdom.cookieJar).toBeInstanceOf(CookieJar)
  const { implForWrapper } = requireFromJsdom('./generated/idl/webidl2js-api.js')
  expect(implForWrapper(document)).toBeDefined()

  let stack
  try {
    new JSDOM('', { url: 'invalid' })
  } catch (error) {
    stack = error.stack
  }
  const [, file, line, column] = stack.match(/\\((.+api\\.js):(\\d+):(\\d+)\\)/)
  const code = requireFromJsdom('node:fs').readFileSync(file, 'utf-8').split('\\n')[line - 1]
  expect(code.slice(column - 1)).toMatch(/^(?:new |transformOptions)/)

  task.meta.isMarked = JSDOM.toString().startsWith('class JSDOM\\t{')
})
`

function probeFiles(count: number) {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`probe-${i}.test.js`, probe]))
}

function results(modules: readonly TestModule[]) {
  return modules.flatMap((module) =>
    Array.from(module.children.allTests(), (test) => ({
      state: test.result().state,
      isMarked: (test.meta() as { isMarked?: boolean }).isMarked,
    })),
  )
}

const config = {
  environment: 'jsdom',
  maxWorkers: 1,
  fsModuleCache: true,
  fsModuleCachePath: './node_modules/.test-module-cache',
} satisfies TestUserConfig

function findCaches(root: string) {
  return readModuleCacheFolders(join(root, config.fsModuleCachePath))
    .map((folder) => join(folder, 'environment-cache'))
    .filter((folder) => existsSync(folder))
    .flatMap((folder) => readdirSync(folder).map((file) => join(folder, file)))
}

function editCache(path: string, edits: [from: string, to: string][]) {
  const content = readFileSync(path)
  for (const [from, to] of edits) {
    const index = content.indexOf(from)
    expect(index).toBeGreaterThan(0)
    expect(to).toHaveLength(from.length)
    content.write(to, index, 'latin1')
  }
  content.writeUInt32LE(crc32(content.subarray(4)), 0)
  writeFileSync(path, content)
}

// only the source in the cache has the tab
const mark: [string, string] = ['class JSDOM {', 'class JSDOM\t{']
const installed = { state: 'passed', isMarked: false }
const cached = { state: 'passed', isMarked: true }

describe.for([
  { pool: 'forks' },
  { pool: 'threads' },
  { pool: 'forks', isolate: false },
  { pool: 'forks', execArgv: ['--conditions=browser'] },
  { pool: 'forks', coverage: { enabled: true, provider: 'v8', reporter: [] } },
] satisfies TestUserConfig[])('%o', (options) => {
  test('the second run writes jsdom to the cache and the next run loads it from there', async () => {
    const files = probeFiles(2)
    const first = await runInlineTests(files, { ...config, ...options })
    expect(first.stderr).toBe('')
    expect(results(first.results)).toEqual([installed, installed])
    expect(findCaches(first.root)).toEqual([])

    const second = await runVitest({ ...config, ...options, root: first.root })
    expect(second.stderr).toBe('')
    expect(results(second.results)).toEqual([installed, installed])
    const caches = findCaches(first.root)
    expect(caches).toHaveLength(1)

    editCache(caches[0], [mark])
    const third = await runVitest({ ...config, ...options, root: first.root })
    expect(third.stderr).toBe('')
    expect(results(third.results)).toEqual([cached, cached])
    expect(findCaches(first.root)).toEqual(caches)
  })
})

async function createCache() {
  const { root, stderr } = await runInlineTests(probeFiles(4), config)
  expect(stderr).toBe('')
  // the first run has enough files
  const caches = findCaches(root)
  expect(caches).toHaveLength(1)
  return { root, path: caches[0] }
}

test('a cache with another source than the installed package is replaced', async () => {
  const { root, path } = await createCache()
  const time = readFileSync(path, 'latin1').match(/"mtimeMs":\d/)![0]
  editCache(path, [mark, [time, time.replace(/\d/, (digit) => (digit === '9' ? '8' : '9'))]])

  const run = await runVitest({ ...config, root }, ['probe-0'])
  expect(run.stderr).toBe('')
  expect(results(run.results)).toEqual([installed])
  expect(readFileSync(path).includes(mark[0])).toBe(true)
})

test('a cache with another version of a dependency is replaced', async () => {
  const { root, path } = await createCache()
  const target = readFileSync(path, 'latin1').match(/"tough-cookie":\d/)![0]
  editCache(path, [mark, [target, target.replace(/\d/, (digit) => (digit === '1' ? '2' : '1'))]])

  const run = await runVitest({ ...config, root }, ['probe-0'])
  expect(run.stderr).toBe('')
  expect(results(run.results)).toEqual([installed])
  expect(readFileSync(path).includes(mark[0])).toBe(true)
})

test.for([
  ['damaged', (content: Buffer) => content.fill(1, content.length / 2, content.length / 2 + 100)],
  ['incomplete', (content: Buffer) => content.subarray(0, content.length / 2)],
  ['empty', () => Buffer.alloc(0)],
] as const)('a cache that is %s is replaced', async ([, damage]) => {
  const { root, path } = await createCache()
  const { size } = statSync(path)
  const damaged = damage(readFileSync(path))
  writeFileSync(path, damaged)

  const run = await runVitest({ ...config, root }, ['probe-0'])
  expect(run.stderr).toBe('')
  expect(results(run.results)).toEqual([installed])
  expect(readFileSync(path).equals(damaged)).toBe(false)
  expect(statSync(path).size).toBeGreaterThan(size / 2)
})

test('code that V8 rejects is compiled and the cache is removed', async () => {
  const { root, path } = await createCache()
  // the length of the index is at 4, the first source and its code cache follow the index
  const content = readFileSync(path)
  const indexEnd = 8 + content.readUInt32LE(4)
  const [entry] = JSON.parse(content.toString('utf-8', 8, indexEnd))
  const align = (length: number) => Math.ceil(length / 8) * 8
  const codeCache = align(indexEnd) + align(entry.sourceLength)
  content.fill(0, codeCache, codeCache + 16)
  writeFileSync(path, content)
  editCache(path, [mark])

  const run = await runVitest({ ...config, root }, ['probe-0'])
  expect(run.stderr).toBe('')
  expect(results(run.results)).toEqual([cached])
  expect(existsSync(path)).toBe(false)
})

test.for([
  ['NODE_DISABLE_COMPILE_CACHE', { env: { NODE_DISABLE_COMPILE_CACHE: '1' } }],
  ['options that load modules before jsdom', { execArgv: ['--import=data:text/javascript,'] }],
  ['vmThreads', { pool: 'vmThreads' }],
] satisfies [string, TestUserConfig][])('%s: the cache is not used', async ([, options]) => {
  const { root, stderr, results } = await runInlineTests(
    Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `basic-${i}.test.js`,
        `import { expect, test } from 'vitest'
test('basic', () => expect(document.body).toBeDefined())`,
      ]),
    ),
    { ...config, ...options },
  )
  expect(stderr).toBe('')
  expect(results.map((module) => module.state())).toEqual(Array.from({ length: 4 }, () => 'passed'))
  expect(findCaches(root)).toEqual([])
})
