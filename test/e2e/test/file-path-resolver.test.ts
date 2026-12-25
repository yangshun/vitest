import { version } from 'vite'
import { expect, test } from 'vitest'
import { runInlineTests } from '#test-utils'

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
