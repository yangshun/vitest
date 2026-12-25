import type { TestModule } from 'vitest/node'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import {
  readModuleCacheFolders,
  runInlineTests,
  runVitest,
  runVitestCli,
  useTmpFS,
} from '../../test-utils'

const fixture = resolve(import.meta.dirname, '../fixtures/compile-cache')
const cacheDir = resolve(fixture, 'node_modules/.cache/compile-cache-test')

function cacheEntries(directory = cacheDir): string[] {
  return readdirSync(directory, { recursive: true, encoding: 'utf-8' }).filter((file) =>
    statSync(join(directory, file)).isFile(),
  )
}

test('NODE_COMPILE_CACHE redirects the compile cache and the worker persists its graph', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  // the fixture test asserts that the worker sees this exact NODE_COMPILE_CACHE
  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          EXPECTED_COMPILE_CACHE_DIR: cacheDir,
        },
      },
    },
    'run',
    '--root',
    fixture,
  )

  expect(exitCode).toBe(0)

  // jsdom is only loaded inside the worker, so its modules can reach the
  // cache only through the worker flush — the CLI graph alone is ~150 entries,
  // the worker graph pushes it past 1000
  expect(cacheEntries().length).toBeGreaterThan(300)
})

test('NODE_DISABLE_COMPILE_CACHE wins over NODE_COMPILE_CACHE', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          NODE_DISABLE_COMPILE_CACHE: '1',
        },
      },
    },
    'run',
    '--root',
    fixture,
  )

  expect(exitCode).toBe(0)
  expect(existsSync(cacheDir)).toBe(false)
})

test('the cache is stripped from workers when v8 coverage is enabled', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          EXPECT_COVERAGE_STRIPPED: '1',
        },
      },
    },
    'run',
    '--root',
    fixture,
    '--coverage.enabled',
    '--coverage.provider=v8',
    '--coverage.reporter=text',
  )

  expect(exitCode).toBe(0)

  // the CLI process itself still persists its own graph (Node enabled its
  // cache from the env var at startup, before coverage is known), but the
  // worker's jsdom graph must not reach the cache
  const entries = existsSync(cacheDir) ? cacheEntries() : []
  expect(entries.length).toBeLessThan(300)
})

test.for<[string, NodeJS.ProcessEnv, boolean]>([
  ['by default', {}, true],
  ['NODE_DISABLE_COMPILE_CACHE', { NODE_DISABLE_COMPILE_CACHE: '1' }, false],
  ['NODE_V8_COVERAGE', { NODE_V8_COVERAGE: 'tmp/v8-coverage' }, false],
])('the CLI process caches its own modules: %s', async ([, env, isEnabled]) => {
  const { root } = useTmpFS({
    'vitest.config.js': `
      import module from 'node:module'

      process.env.CLI_CACHE = module.getCompileCacheDir() ?? 'none'
      export default { test: { maxWorkers: 1, fsModuleCache: false } }
    `,
    ...Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `basic-${i}.test.js`,
        `
          import module from 'node:module'
          import { expect, test } from 'vitest'

          test('the worker does not use the cache of the CLI process', () => {
            expect(module.getCompileCacheDir()).not.toBe(process.env.CLI_CACHE)
          })
        `,
      ]),
    ),
  })
  const tmp = join(root, 'tmp')
  const cliCache = join(tmp, 'node-compile-cache')

  const run = async () => {
    const { stderr, exitCode } = await runVitestCli(
      { nodeOptions: { cwd: root, env: { TMPDIR: tmp, TMP: tmp, TEMP: tmp, ...env } } },
      'run',
    )
    expect(stderr).toBe('')
    expect(exitCode).toBe(0)
  }

  await run()
  expect(existsSync(cliCache)).toBe(isEnabled)
  if (!isEnabled) {
    return
  }
  const modified = () =>
    Object.fromEntries(
      cacheEntries(cliCache).map((file) => [file, statSync(join(cliCache, file)).mtimeMs]),
    )
  const entries = modified()
  // Vitest and Vite
  expect(Object.keys(entries).length).toBeGreaterThan(20)

  await run()
  expect(modified()).toMatchObject(entries)
})

const probe = `
import module from 'node:module'
import { test } from 'vitest'

test('probe', ({ task }) => {
  const cache = module.getCompileCacheDir() ? 'on' : 'off'
  const variables = [process.env.NODE_COMPILE_CACHE, process.env.VITEST_INTERNAL_COMPILE_CACHE].filter(Boolean)
  task.meta.probe = 'cache ' + cache + ', variables ' + variables.length
})
`

function probeFiles(count: number) {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`probe-${i}.test.js`, probe]))
}

function probeResults(modules: readonly TestModule[]) {
  const results = modules.flatMap((module) =>
    Array.from(module.children.allTests(), (test) => (test.meta() as { probe?: string }).probe),
  )
  return [...new Set(results)]
}

async function rerunFirstProbe(result: Awaited<ReturnType<typeof runInlineTests>>) {
  const file = result.fs.resolveFile('probe-0.test.js')
  const { testModules } = await result.ctx!.runTestSpecifications(
    result.ctx!.getModuleSpecifications(file),
  )
  return probeResults(testModules.filter((module) => module.moduleId === file))
}

// the shared cache is used only on Linux
const cacheWithManyFiles = process.platform === 'linux' ? 'cache on' : 'cache off'

test.for([
  ['forks', 4, `${cacheWithManyFiles}, variables 0`],
  ['forks', 3, 'cache off, variables 0'],
  ['threads', 4, `${cacheWithManyFiles}, variables 0`],
  ['threads', 3, 'cache off, variables 0'],
] as const)(
  '%s: %i test files with maxWorkers 1 in watch mode without fsModuleCache: %s',
  async ([pool, count, expected]) => {
    const result = await runInlineTests(probeFiles(count), {
      pool,
      maxWorkers: 1,
      fsModuleCache: false,
      watch: true,
    })

    expect(result.stderr).toBe('')
    expect(probeResults(result.results)).toEqual([expected])
    // a rerun of one file uses the cache only if the previous run created it
    expect(await rerunFirstProbe(result)).toEqual([expected])
  },
)

test('type checking in the same project keeps the shared compile cache', async () => {
  vi.stubEnv('VITEST_DISABLE_EXPERIMENTAL_LOG', '1')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const { stderr, results } = await runInlineTests(
    {
      ...probeFiles(10),
      'types.test-d.ts': `
import { expectTypeOf, test } from 'vitest'

test('types', () => {
  expectTypeOf(1).toBeNumber()
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'esnext',
          module: 'esnext',
          moduleResolution: 'bundler',
          skipLibCheck: true,
        },
        include: ['./*.test-d.ts'],
      }),
    },
    { pool: 'forks', maxWorkers: 1, fsModuleCache: false, typecheck: { enabled: true } },
  )

  expect(stderr).toBe('')
  const probes = results.filter((module) => module.moduleId.endsWith('.test.js'))
  expect(probeResults(probes)).toEqual([`${cacheWithManyFiles}, variables 0`])
})

test.for([
  ['isolate: false', { isolate: false }],
  ['NODE_DISABLE_COMPILE_CACHE', { env: { NODE_DISABLE_COMPILE_CACHE: '1' } }],
] as const)('%s keeps the shared compile cache off', async ([, config]) => {
  const { stderr, results } = await runInlineTests(probeFiles(10), {
    pool: 'forks',
    maxWorkers: 1,
    ...config,
  })

  expect(stderr).toBe('')
  expect(probeResults(results)).toEqual(['cache off, variables 0'])
})

test('NODE_V8_COVERAGE keeps the shared compile cache off', async () => {
  vi.stubEnv('NODE_V8_COVERAGE', resolve(fixture, 'node_modules/.cache/v8-coverage'))
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const { stderr, results } = await runInlineTests(probeFiles(4), { pool: 'forks', maxWorkers: 1 })

  expect(stderr).toBe('')
  expect(probeResults(results)).toEqual(['cache off, variables 0'])
})

function probeProjects(count: number, configs: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(configs).flatMap(([name, config]) => [
      [`${name}/vitest.config.js`, `export default ${config}`],
      ...Object.entries(probeFiles(count)).map(([file, code]) => [`${name}/${file}`, code]),
    ]),
  )
}

function probeResultsByProject(modules: readonly TestModule[]) {
  const names = [...new Set(modules.map((module) => module.project.name))].sort()
  return Object.fromEntries(
    names.map((name) => [
      name,
      probeResults(modules.filter((module) => module.project.name === name)),
    ]),
  )
}

test.for([
  [true, 2, `${cacheWithManyFiles}, variables 0`],
  [true, 1, 'cache off, variables 0'],
  [false, 2, `${cacheWithManyFiles}, variables 0`],
  [false, 1, 'cache off, variables 0'],
] as const)(
  'first run of two projects with fsModuleCache: %s and %i test files each: %s',
  async ([fsModuleCache, count, expected]) => {
    const fsModuleCachePath = join(tmpdir(), `vitest-module-cache-${crypto.randomUUID()}`)
    onTestFinished(() => rmSync(fsModuleCachePath, { recursive: true, force: true }))
    const { stderr, results } = await runInlineTests(
      probeProjects(count, {
        a: `{ test: { execArgv: ['--conditions=custom'] } }`,
        b: '{}',
      }),
      {
        projects: ['./a', './b'],
        maxWorkers: 1,
        fsModuleCache,
        $cliOptions: { fsModuleCachePath },
      },
    )

    expect(stderr).toBe('')
    expect(results).toHaveLength(count * 2)
    expect(probeResultsByProject(results)).toEqual({ a: [expected], b: [expected] })
  },
)

test('projects with their own fsModuleCachePath do not share the compile cache', async () => {
  const config = `{ test: { fsModuleCachePath: './node_modules/.test-module-cache' } }`
  const { stderr, results } = await runInlineTests(probeProjects(2, { a: config, b: config }), {
    projects: ['./a', './b'],
    maxWorkers: 1,
    fsModuleCache: true,
  })

  expect(stderr).toBe('')
  expect(probeResultsByProject(results)).toEqual({
    a: ['cache off, variables 0'],
    b: ['cache off, variables 0'],
  })
})

test('projects can opt out of the shared compile cache', async () => {
  const ownCache = join(tmpdir(), `vitest-compile-cache-${crypto.randomUUID()}`)
  onTestFinished(() => rmSync(ownCache, { recursive: true, force: true }))
  const { stderr, results } = await runInlineTests(
    probeProjects(4, {
      disabled: `{ test: { env: { NODE_DISABLE_COMPILE_CACHE: '1' } } }`,
      own: `{ test: { env: { NODE_COMPILE_CACHE: ${JSON.stringify(ownCache)} } } }`,
      shared: '{}',
    }),
    {
      projects: ['./disabled', './own', './shared'],
      maxWorkers: 1,
      fsModuleCache: false,
    },
  )

  expect(stderr).toBe('')
  expect(probeResultsByProject(results)).toEqual({
    disabled: ['cache off, variables 0'],
    own: ['cache on, variables 1'],
    shared: [`${cacheWithManyFiles}, variables 0`],
  })
})

const persistentCache = {
  maxWorkers: 1,
  fsModuleCache: true,
  fsModuleCachePath: './node_modules/.test-module-cache',
}

function compileCacheDir(root: string) {
  const folders = readModuleCacheFolders(join(root, persistentCache.fsModuleCachePath))
  expect(folders).toHaveLength(1)
  return join(folders[0], 'compile-cache')
}

describe.runIf(process.platform === 'linux')('compile cache next to the module cache', () => {
  test.for(['forks', 'threads'] as const)(
    '%s: many test files fill it and the next run reuses it',
    async (pool) => {
      const config = { ...persistentCache, pool }
      const first = await runInlineTests(probeFiles(4), config)
      expect(first.stderr).toBe('')
      expect(probeResults(first.results)).toEqual(['cache on, variables 0'])

      const directory = compileCacheDir(first.root)
      const modified = () =>
        cacheEntries(directory).map((file) => [file, statSync(join(directory, file)).mtimeMs])
      const entries = modified()
      expect(entries.length).toBeGreaterThan(5)

      const second = await runVitest({ ...config, root: first.root })
      expect(second.stderr).toBe('')
      expect(modified()).toEqual(entries)
    },
  )

  test('it has the functions that every worker calls', async () => {
    const logs = mkdtempSync(join(tmpdir(), 'vitest-v8-log-'))
    onTestFinished(() => rmSync(logs, { recursive: true }))
    const config = {
      ...persistentCache,
      pool: 'forks',
      execArgv: ['--log-function-events', '--no-logfile-per-isolate', `--logfile=${logs}/%p.log`],
    } as const
    const { root } = await runInlineTests(probeFiles(4), config)
    readdirSync(logs).forEach((log) => rmSync(join(logs, log)))

    const { stderr } = await runVitest({ ...config, root }, ['probe-0.test.js'])
    expect(stderr).toBe('')
    const [log] = readdirSync(logs)
    const events = readFileSync(join(logs, log), 'utf-8')
      .split('\n')
      .map((line) => line.split(','))
    const functions = ['startTests', 'collectTests', 'runSuite', 'runTest'].map((name) => {
      const find = (event: string, position?: string) =>
        events.find(
          (line) =>
            line[1] === event &&
            line.at(-1) === name &&
            (!position || line.slice(2, 5).join() === position),
        )
      // callbacks inside of the function can have the same name
      const position = find('first-execution')?.slice(2, 5).join()
      const isCompiled = position && find('interpreter', position)
      return `${name}: ${position ? 'called' : 'not called'}, ${isCompiled ? 'compiled' : 'cached'}`
    })
    expect(functions).toMatchInlineSnapshot(`
      [
        "startTests: called, cached",
        "collectTests: called, cached",
        "runSuite: called, cached",
        "runTest: called, cached",
      ]
    `)
  })

  test('a few test files use it from the second run', async () => {
    const config = { ...persistentCache, pool: 'forks' } as const
    const { root, stderr, results } = await runInlineTests(probeFiles(3), config)
    expect(stderr).toBe('')
    expect(probeResults(results)).toEqual(['cache off, variables 0'])

    const second = await runVitest({ ...config, root })
    expect(second.stderr).toBe('')
    expect(probeResults(second.results)).toEqual(['cache on, variables 0'])
  })

  test('a lockfile change and clearCache remove it', async () => {
    const config = { ...persistentCache, pool: 'forks' } as const
    const { fs, root, stderr } = await runInlineTests(
      { ...probeFiles(4), 'node_modules/.pnpm/lock.yaml': 'lockfile generation 1' },
      config,
    )
    expect(stderr).toBe('')
    const outdated = compileCacheDir(root)

    fs.editFile('node_modules/.pnpm/lock.yaml', () => 'lockfile generation 2')
    const { ctx } = await runVitest({ ...config, root })
    const current = compileCacheDir(root)
    expect(current).not.toBe(outdated)
    expect(existsSync(outdated)).toBe(false)
    expect(existsSync(current)).toBe(true)

    await ctx!.clearCache()
    expect(existsSync(current)).toBe(false)
  })

  test('a path that cannot be used does not fail the run', async () => {
    const config = { ...persistentCache, pool: 'forks' } as const
    const { root } = await runInlineTests(probeFiles(4), config)
    const directory = compileCacheDir(root)
    rmSync(directory, { recursive: true })
    writeFileSync(directory, 'not a directory')

    const { stderr, results } = await runVitest({ ...config, root })
    expect(stderr).toBe('')
    expect(probeResults(results)).toEqual(['cache off, variables 0'])
  })

  test('v8 coverage does not create it', async () => {
    const { stderr, results, root } = await runInlineTests(probeFiles(4), {
      ...persistentCache,
      pool: 'forks',
      coverage: { enabled: true, provider: 'v8', reporter: [] },
    })
    expect(stderr).toBe('')
    expect(probeResults(results)).toEqual(['cache off, variables 0'])
    expect(existsSync(compileCacheDir(root))).toBe(false)
  })

  test('parallel runs can share it', async () => {
    const config = { ...persistentCache, pool: 'forks' } as const
    const { root } = await runInlineTests(probeFiles(4), config)
    rmSync(compileCacheDir(root), { recursive: true })

    const runs = await Promise.all([1, 2, 3].map(() => runVitest({ ...config, root })))
    for (const { stderr, results } of runs) {
      expect(stderr).toBe('')
      expect(probeResults(results)).toEqual(['cache on, variables 0'])
    }
  })
})
