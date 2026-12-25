import type { Plugin } from 'vite'
import { lstatSync, realpathSync } from 'node:fs'
import { normalize } from 'pathe'
import { fsPathFromId } from '../vite'

// the second one is the first resolver since Vite 8
const VITE_RESOLVERS = ['vite:resolve', 'vite:resolve-dev']

/**
 * Resolves the urls of files, so Vite doesn't pass every one of them to its native plugins.
 */
export function FilePathResolverPlugin(): Plugin {
  return {
    name: 'vitest:file-path-resolver',
    configResolved(config) {
      const plugins = config.plugins as Plugin[]
      const index = plugins.findIndex((plugin) => VITE_RESOLVERS.includes(plugin.name))
      // every plugin that Vite asks before its own resolver still comes first
      if (index !== -1) {
        plugins.splice(index, 0, createFilePathResolver())
      }
      const helpersPlugin = plugins.find((plugin) => plugin.name === 'builtin:oxc-runtime')
      if (helpersPlugin) {
        ignorePaths(helpersPlugin)
      }
    },
  }
}

function createFilePathResolver(): Plugin {
  return {
    name: 'vitest:resolve-file-path',
    applyToEnvironment(environment) {
      return environment.config.dev.moduleRunnerTransform
    },
    resolveId(id) {
      const environment = this.environment
      if (id[0] !== '/' || id.includes('?') || environment.mode !== 'dev') {
        return
      }
      // the optimizer adds a version to the ids of dependencies
      if (environment.depsOptimizer) {
        return
      }
      // Vite doesn't check that these files exist
      if (id.startsWith('/@fs/')) {
        return fsPathFromId(id)
      }
      const file = environment.config.root + id
      return isRealFile(file) ? file : undefined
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

// links and paths with a different letter case resolve to another id
function isRealFile(file: string): boolean {
  try {
    return (
      !!lstatSync(file, { throwIfNoEntry: false })?.isFile() &&
      normalize(realpathSync.native(file)) === file
    )
  } catch {
    return false
  }
}
