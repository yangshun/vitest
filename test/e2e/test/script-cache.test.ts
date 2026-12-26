import type { Reporter } from 'vitest/node'
import type { RunVitestConfig } from '#test-utils'
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'pathe'
import { expect, test } from 'vitest'
import { readModuleCacheFolders, runInlineTests, StableTestFileOrderSorter, ts } from '#test-utils'

const testFile = ts`
import { test } from 'vitest'
import { getValue } from './shared'

test('value', ({ task }) => {
  Object.assign(task.meta, { value: getValue(), cachedModules: globalThis.cachedModules })
})
`

const files = {
  'shared.ts': ts`
import { value } from './value'

export function getValue(): string {
  return value + ' €'
}
`,
  'value.ts': `export const value: string = 'first'`,
  '1.test.ts': testFile,
  '2.test.ts': testFile,
  '3.test.ts': testFile,
  '4.test.ts': testFile,
  '5.test.ts': testFile,
  '6.test.ts': testFile,
}

const structure = {
  ...files,
  // remembers which modules V8 compiled from the code cache
  'record.cjs': `
const { basename } = require('node:path')
const vm = require('node:vm')

globalThis.cachedModules = []

vm.Script = class extends vm.Script {
  constructor(code, options) {
    super(code, options)
    if (options.cachedData && !this.cachedDataRejected) {
      globalThis.cachedModules.push(basename(options.filename))
    }
  }
}
`,
  'vitest.config.js': `
import { resolve } from 'node:path'

export default {
  test: { execArgv: ['--require', resolve(import.meta.dirname, 'record.cjs')] },
}
`,
}

const v8CoverageDirectory = resolve(
  import.meta.dirname,
  '../fixtures/compile-cache/node_modules/.cache/v8-coverage',
)

const config: RunVitestConfig = {
  maxWorkers: 1,
  sequence: { sequencer: StableTestFileOrderSorter },
}

function createPackReader() {
  const packs: string[] = []
  const reporter: Reporter = {
    onTestRunEnd([{ project }]) {
      const directory = join(project.tmpDir, 'scripts')
      if (existsSync(directory)) {
        packs.push(
          ...readdirSync(directory).map((file) => readFileSync(join(directory, file), 'utf-8')),
        )
      }
    },
  }
  return { packs, reporter }
}

function getMeta(result: Awaited<ReturnType<typeof runInlineTests>>, file: string) {
  const { [file]: module } = result.buildTree((testCase) => testCase.meta())
  return module.value
}

test.for(['forks', 'threads'] as const)(
  '%s workers reuse the scripts that an earlier worker compiled',
  async (pool) => {
    const { packs, reporter } = createPackReader()
    const result = await runInlineTests(
      {
        ...structure,
        '1.test.ts': `import './own'\n${testFile}`,
        'own.ts': `export const own: string = 'only one file imports this module'`,
      },
      { ...config, pool, reporters: [reporter] },
    )

    expect(result.stderr).toBe('')
    expect(getMeta(result, '1.test.ts')).toEqual({ value: 'first €', cachedModules: [] })
    expect(getMeta(result, '6.test.ts')).toEqual({
      value: 'first €',
      cachedModules: ['shared.ts', 'value.ts'],
    })

    expect(packs).toHaveLength(1)
    expect(packs[0].includes('function getValue')).toBe(true)
    expect(packs[0].includes('only one file imports this module')).toBe(false)
  },
)

// `--require` prevents that workers start in advance, so this test doesn't record the modules
test.for(['forks', 'threads'] as const)(
  '%s that start in advance read shared modules only from the pack',
  async (pool) => {
    let isReplaced = false
    const result = await runInlineTests(files, {
      ...config,
      pool,
      fsModuleCache: true,
      fsModuleCachePath: './node_modules/.test-module-cache',
      reporters: [
        {
          onTestModuleStart({ project }) {
            if (isReplaced || !existsSync(join(project.tmpDir, 'scripts'))) {
              return
            }
            isReplaced = true
            const cachePath = join(project.config.root, 'node_modules/.test-module-cache')
            const [directory] = readModuleCacheFolders(cachePath)
            for (const file of readdirSync(directory)) {
              const path = join(directory, file)
              if (statSync(path).isFile()) {
                writeFileSync(path, readFileSync(path, 'utf-8').replace('first', 'other'))
              }
            }
          },
        },
      ],
    })

    expect(result.stderr).toBe('')
    expect(isReplaced).toBe(true)
    expect(getMeta(result, '6.test.ts')).toEqual({ value: 'first €' })
  },
)

test('workers do not reuse the script of an edited module in watch mode', async () => {
  const result = await runInlineTests(structure, { ...config, watch: true })
  const { fs, vitest } = result
  await vitest.waitForStdout('Waiting for file changes')
  expect(getMeta(result, '6.test.ts')).toEqual({
    value: 'first €',
    cachedModules: ['shared.ts', 'value.ts'],
  })

  vitest.resetOutput()
  // V8 accepts cached data for any source of the same length
  fs.editFile('value.ts', (content) => content.replace('first', 'other'))
  await vitest.waitForStdout('Waiting for file changes')

  expect(vitest.stderr).toBe('')
  expect(getMeta(result, '1.test.ts')).toMatchObject({ value: 'other €' })
  expect(getMeta(result, '6.test.ts')).toEqual({
    value: 'other €',
    cachedModules: ['shared.ts', 'value.ts'],
  })
})

test('errors from a reused script point to the original source', async () => {
  const failingTest = ts`
import { rmSync } from 'node:fs'
import { test } from 'vitest'
import { fail } from './fail'

test('value', ({ task }) => {
  Object.assign(task.meta, { cachedModules: globalThis.cachedModules })
  if (task.file.name === '6.test.ts') {
    rmSync(new URL('./module-cache', import.meta.url), { recursive: true })
  }
  fail({ message: 'failed' })
})
`
  const result = await runInlineTests(
    {
      ...structure,
      'fail.ts': ts`
interface Options {
  message: string
}

export function fail(options: Options): never {
  throw new Error(options.message)
}
`,
      '1.test.ts': failingTest,
      '6.test.ts': failingTest,
      '2.test.ts': failingTest,
      '3.test.ts': failingTest,
      '4.test.ts': failingTest,
      '5.test.ts': failingTest,
    },
    { ...config, pool: 'forks', fsModuleCache: true, fsModuleCachePath: 'module-cache' },
  )

  expect(getMeta(result, '6.test.ts')).toEqual({ cachedModules: ['fail.ts'] })
  const errors = result.errorTree({ stackTrace: true })
  expect([errors['1.test.ts'], errors['6.test.ts']]).toMatchInlineSnapshot(`
    [
      {
        "value": [
          "failed
        at fail (fail.ts:7:9)
        at 1.test.ts:11:3",
        ],
      },
      {
        "value": [
          "failed
        at fail (fail.ts:7:9)
        at 6.test.ts:11:3",
        ],
      },
    ]
  `)
})

test('workers compile the modules themselves when a pack cannot be read', async () => {
  let packs = 0
  const result = await runInlineTests(structure, {
    ...config,
    reporters: [
      {
        onTestModuleStart({ project }) {
          const directory = join(project.tmpDir, 'scripts')
          if (packs || !existsSync(directory)) {
            return
          }
          for (const pack of readdirSync(directory)) {
            truncateSync(join(directory, pack))
            packs++
          }
        },
      },
    ],
  })

  expect(result.stderr).toBe('')
  expect(packs).toBe(1)
  expect(getMeta(result, '6.test.ts')).toEqual({ value: 'first €', cachedModules: [] })
})

test.for<[string, RunVitestConfig]>([
  ['isolate: false', { isolate: false }],
  ['NODE_DISABLE_COMPILE_CACHE', { env: { NODE_DISABLE_COMPILE_CACHE: '1' } }],
  ['NODE_V8_COVERAGE', { env: { NODE_V8_COVERAGE: v8CoverageDirectory } }],
  ['v8 coverage', { coverage: { enabled: true, provider: 'v8', reporter: [] } }],
])('%s turns the shared scripts off', async ([, options]) => {
  const { packs, reporter } = createPackReader()
  const result = await runInlineTests(structure, { ...config, ...options, reporters: [reporter] })

  expect(result.stderr).toBe('')
  expect(getMeta(result, '6.test.ts')).toEqual({ value: 'first €', cachedModules: [] })
  expect(packs).toEqual([])
})
