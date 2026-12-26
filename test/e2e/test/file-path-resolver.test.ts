import { symlinkSync } from 'node:fs'
import { join } from 'pathe'
import { version } from 'vite'
import { expect, onTestFinished, test } from 'vitest'
import { createVitest } from 'vitest/node'
import { runInlineTests, runVitestCli, useTmpFS } from '#test-utils'

// Vite prints the plugin that resolved every import
function getResolvers(output: string) {
  const resolvers: Record<string, string> = {}
  for (const line of output.split('\n')) {
    const match = line.match(/vite:plugin-resolve \S+ (\S+) (src\/\S+)/)
    if (match && !match[2].endsWith('.test.ts')) {
      resolvers[match[2]] = match[1]
    }
  }
  return resolvers
}

test('Vite does not resolve the files of cached modules', async () => {
  const fs = useTmpFS(
    {
      'vitest.config.js': /* js */ `
        export default {
          test: {
            fsModuleCache: true,
            fsModuleCachePath: './node_modules/.vitest-fs-cache',
          },
        }
      `,
      'src/a.ts': `export { value } from './b'`,
      'src/b.ts': `export const value = 1`,
      'src/a.test.ts': /* ts */ `
        import { expect, it } from 'vitest'
        import { value } from './a'
        it('reads it', () => {
          expect(value).toBe(1)
        })
      `,
    },
    false,
  )
  const run = () =>
    runVitestCli(
      { nodeOptions: { env: { ...process.env, DEBUG: 'vite:plugin-resolve', NO_COLOR: '1' } } },
      'run',
      '--root',
      fs.root,
    )

  const cold = await run()
  expect(cold.exitCode).toBe(0)

  const warm = await run()
  expect(warm.exitCode).toBe(0)
  expect(warm.stdout).toMatch(/Cache {2}3 from disk/)
  expect(getResolvers(warm.stderr)).toMatchInlineSnapshot(`
    {
      "src/a.ts": "vitest:resolve-file-path",
      "src/b.ts": "vitest:resolve-file-path",
    }
  `)
})

test('files are resolved like in Vite', async () => {
  const fs = useTmpFS(
    {
      'app/vitest.config.js': {},
      'app/src/a.ts': '',
      'app/src/folder.ts/index.ts': '',
      'app/src/folder/index.ts': '',
      'app/src/with space.ts': '',
      'app/node_modules/dep/index.js': '',
      'shared/b.ts': '',
    },
    false,
  )
  const root = join(fs.root, 'app')
  symlinkSync(join(root, 'src/a.ts'), join(root, 'src/link.ts'), 'file')
  symlinkSync(join(root, 'src/folder'), join(root, 'src/linked-folder'), 'junction')

  const vitest = await createVitest('test', { root, watch: false, reporters: [] })
  onTestFinished(() => vitest.close())

  const ids = [
    '/src/a.ts',
    '/src/A.ts',
    '/src/a',
    '/src/a.ts?raw',
    '/src/../src/a.ts',
    '/src/folder',
    '/src/folder.ts',
    '/src/link.ts',
    '/src/linked-folder/index.ts',
    '/src/missing.ts',
    '/src/with space.ts',
    '/node_modules/dep/index.js',
    join(root, 'src/a.ts'),
    join('/@fs/', fs.root, 'shared/b.ts'),
    join('/@fs/', fs.root, 'shared/missing.ts'),
    join('/@fs/', root, 'src/link.ts'),
  ]
  for (const name of ['ssr', 'client']) {
    const { plugins, pluginContainer } = vitest.vite.environments[name]
    const resolver = plugins.find((plugin) => plugin.name === 'vitest:resolve-file-path')!
    expect(resolver).toBeDefined()
    const resolve = (skip: Set<typeof resolver>) =>
      Promise.all(
        ids.map(async (id) => [id, (await pluginContainer.resolveId(id, undefined, { skip }))?.id]),
      )
    expect(await resolve(new Set())).toEqual(await resolve(new Set([resolver])))
  }
})

test('the plugin that resolves the helpers of Oxc ignores paths', async () => {
  const { ctx } = await runInlineTests({
    'a.test.ts': `import { it } from 'vitest'\nit('works', () => {})`,
  })
  const plugin = ctx!.vite.environments.ssr.plugins.find(
    ({ name }) => name === 'builtin:oxc-runtime',
  )
  // Vite 7 doesn't have the plugin
  expect(!!plugin).toBe(Number.parseInt(version) >= 8)
  if (plugin) {
    expect(plugin.resolveId).toMatchObject({ filter: { id: { exclude: /^\// } } })
    const helper = await ctx!.vite.environments.ssr.pluginContainer.resolveId(
      '@oxc-project/runtime/helpers/defineProperty',
    )
    expect(helper?.id).toMatch(/@oxc-project\+runtime@.*defineProperty/)
  }
})
