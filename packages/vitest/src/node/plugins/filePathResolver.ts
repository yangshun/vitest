import type { Plugin } from 'vite'

/**
 * Keeps Vite from passing the paths of files to its native plugins.
 */
export function FilePathResolverPlugin(): Plugin {
  return {
    name: 'vitest:file-path-resolver',
    configResolved(config) {
      const plugins = config.plugins as Plugin[]
      const helpersPlugin = plugins.find((plugin) => plugin.name === 'builtin:oxc-runtime')
      if (helpersPlugin) {
        ignorePaths(helpersPlugin)
      }
    },
  }
}

// Vite asks this plugin first for every id, but it only resolves the helpers of Oxc
function ignorePaths(plugin: Plugin): void {
  const hook = plugin.resolveId
  if (!hook || (typeof hook === 'object' && hook.filter)) {
    return
  }
  plugin.resolveId = {
    ...(typeof hook === 'object' ? hook : { handler: hook }),
    filter: { id: { exclude: /^\// } },
  }
}
