import fs from 'node:fs'
import { builtinModules, createRequire } from 'node:module'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import commonjs from '@rollup/plugin-commonjs'
import json from '@rollup/plugin-json'
import nodeResolve from '@rollup/plugin-node-resolve'
import { dirname, join, normalize, resolve } from 'pathe'
import { defineConfig } from 'rollup'
import license from 'rollup-plugin-license'
import { globSync } from 'tinyglobby'
import c from 'tinyrainbow'
import oxc from 'unplugin-oxc/rollup'
import { createDtsUtils } from '../../scripts/build-utils.js'
import { eagerFunctions } from './build/eagerFunctions.js'

const require = createRequire(import.meta.url)
const pkg = require('./package.json')

const entries = {
  path: 'src/paths.ts',
  index: 'src/public/index.ts',
  cli: 'src/node/cli.ts',
  config: 'src/public/config.ts',
  node: 'src/public/node.ts',
  browser: 'src/public/browser.ts',
  spy: 'src/integrations/spy.ts',
  runtime: 'src/public/runtime.ts',
  worker: 'src/public/worker.ts',
  'module-evaluator': 'src/runtime/moduleRunner/moduleEvaluator.ts',
  'nodejs-worker-loader': 'src/runtime/nodejsWorkerLoader.ts',
  traces: 'src/utils/traces.ts',

  // just so that we have a separate chunk, this is not a public api
  'task-utils': 'src/utils/tasks.ts',

  // for performance reasons we bundle them separately so we don't import everything at once
  // 'worker': 'src/runtime/worker.ts',
  'workers/forks': 'src/runtime/workers/forks.ts',
  'workers/threads': 'src/runtime/workers/threads.ts',
  'workers/vmThreads': 'src/runtime/workers/vmThreads.ts',
  'workers/vmForks': 'src/runtime/workers/vmForks.ts',
  'workers/watchdog': 'src/runtime/workers/watchdog.ts',
  'workers/cacheWriter': 'src/node/cache/cacheWriterThread.ts',

  'workers/runVmTests': 'src/runtime/runVmTests.ts',
}

const dtsEntries = {
  index: 'src/public/index.ts',
  node: 'src/public/node.ts',
  browser: 'src/public/browser.ts',
  runtime: 'src/public/runtime.ts',
  config: 'src/public/config.ts',
  worker: 'src/public/worker.ts',
  'module-evaluator': 'src/runtime/moduleRunner/moduleEvaluator.ts',
}

const external = [
  ...builtinModules,
  ...Object.keys(pkg.dependencies),
  ...Object.keys(pkg.peerDependencies),
  'worker_threads',
  'node:worker_threads',
  'node:fs',
  'node:fs/promises',
  'node:os',
  'node:stream',
  'node:vm',
  'node:http',
  'node:console',
  'node:events',
  'inspector',
  'vitest/optional-runtime-types.js',
  'vitest/optional-types.js',
  'vitest/browser',
  'vite/module-runner',
  /@vitest\/mocker\/\w+/,

  '#module-evaluator',
  '@opentelemetry/api',
]

// `expect-type` is a dependency only for its types
const runtimeExternal = external.filter((id) => id !== 'expect-type')

const dir = dirname(fileURLToPath(import.meta.url))

const dtsUtils = createDtsUtils()

const plugins = [
  nodeResolve({
    preferBuiltins: true,
    exportConditions: ['__vitest_source__'],
  }),
  json(),
  commonjs(),
  oxc({
    transform: {
      target: 'node20',
      define: {
        ...(process.env.VITE_TEST_WATCHER_DEBUG === 'false'
          ? {
              'process.env.VITE_TEST_WATCHER_DEBUG': 'false',
            }
          : {}),
      },
    },
    sourcemap: true,
  }),
]

export default ({ watch }) =>
  defineConfig([
    {
      input: entries,
      treeshake: true,
      output: {
        dir: 'dist',
        format: 'esm',
        chunkFileNames: 'chunks/[name].[hash].js',
        // hoisted imports make Node resolve the same packages again from every entry
        hoistTransitiveImports: false,
        onlyExplicitManualChunks: true,
        manualChunks(id, { getModuleInfo }) {
          // `tinyrainbow`'s default export is a single mutable color object whose
          // `isColorSupported` flag and formatters are toggled at runtime (e.g.
          // `disableDefaultColors()`). If it is inlined into several chunks each
          // copy has its own object, so disabling colors on one no longer affects
          // the others. Pin it to ONE shared chunk so every consumer in a process
          // mutates the same instance.
          if (/[\\/]tinyrainbow[\\/]/.test(id)) {
            return 'common'
          }
          return getWorkerChunk(id, getModuleInfo)
        },
      },
      external: runtimeExternal,
      moduleContext: (id) => {
        // mime has `this.__classPrivateFieldGet` check which should be ignored in esm
        if (id.includes('mime/dist/src') || id.includes('mime\\dist\\src')) {
          return '{}'
        }
      },
      plugins: [
        ...dtsUtils.isolatedDecl(),
        ...plugins,
        !watch && licensePlugin(),
        !watch && eagerFunctions(),
      ],
      onwarn,
    },
    {
      input: 'src/public/config.ts',
      output: [
        {
          file: 'dist/config.cjs',
          format: 'cjs',
        },
      ],
      external,
      plugins,
    },
    {
      input: dtsUtils.dtsInput(dtsEntries),
      output: {
        dir: 'dist',
        entryFileNames: (chunk) => `${normalize(chunk.name).replace('src/', '')}.d.ts`,
        format: 'esm',
        chunkFileNames: 'chunks/[name].[hash].d.ts',
      },
      watch: false,
      external,
      plugins: [
        ...dtsUtils.dts(),
        {
          name: 'vitest-bundle-optional-types',
          resolveId(source) {
            if (source === '@vitest/spy/optional-types.js') {
              return 'vitest/optional-runtime-types.js'
            }
          },
        },
        {
          // rollup-plugin-dts drops reference directives of .ts sources,
          // so every chunk that uses the global `Chai` namespace loads @types/chai here
          name: 'vitest-chai-type-reference',
          renderChunk(code) {
            if (/\bChai\./.test(code)) {
              return `/// <reference types="chai" />\n${code}`
            }
          },
        },
      ],
    },
  ])

// Vitest starts a worker for every test file, and each file that the worker loads makes the
// start slower. Rollup creates a chunk for every combination of entries that share a module,
// so here the modules of the workers share chunks if it doesn't add much code to other entries.
function getWorkerChunk(id, getModuleInfo) {
  // `paths.ts` depends on its location, the browser orchestrator loads only `traces.ts`
  if (id === getEntryId('path') || id === getEntryId('traces')) {
    return
  }

  const loaders = new Set([id])
  for (const loader of loaders) {
    getModuleInfo(loader).importers.forEach((importer) => loaders.add(importer))
  }
  const isLoadedBy = (...names) => names.some((name) => loaders.has(getEntryId(name)))

  const isWorkerModule = isLoadedBy('workers/forks') && isLoadedBy('workers/threads')
  if (!isWorkerModule || !isLoadedBy('node', 'browser', 'workers/vmForks')) {
    return
  }
  if (isLoadedBy('cli', 'config')) {
    return 'common'
  }
  // the browser loads these chunks, so they cannot have modules that need Node.js
  if (isLoadedBy('index', 'browser')) {
    return isLoadedBy('workers/vmForks') ? 'shared' : 'runner'
  }
  return isLoadedBy('node', 'module-evaluator', 'workers/runVmTests') ? 'worker-utils' : 'worker'
}

function getEntryId(name) {
  // Rollup ids are native paths
  return nodePath.resolve(dir, entries[name])
}

function licensePlugin() {
  return license({
    thirdParty(dependencies) {
      // https://github.com/rollup/rollup/blob/master/build-plugins/generate-license-file.js
      // MIT Licensed https://github.com/rollup/rollup/blob/master/LICENSE-CORE.md
      const coreLicense = fs.readFileSync(resolve(dir, '../../LICENSE'))
      const licenses = new Set()
      const dependencyLicenseTexts = dependencies
        .filter(({ name }) => !name?.startsWith('@vitest/'))
        .sort(({ name: nameA }, { name: nameB }) => (nameA > nameB ? 1 : nameB > nameA ? -1 : 0))
        .map(({ name, license, licenseText, author, maintainers, contributors, repository }) => {
          let text = `## ${name}\n`
          if (license) {
            text += `License: ${license}\n`
          }

          const names = new Set()
          if (author && author.name) {
            names.add(author.name)
          }

          for (const person of maintainers.concat(contributors)) {
            if (person && person.name) {
              names.add(person.name)
            }
          }
          if (names.size > 0) {
            text += `By: ${Array.from(names).join(', ')}\n`
          }

          if (repository) {
            text += `Repository: ${repository.url || repository}\n`
          }

          if (!licenseText) {
            try {
              const pkgDir = dirname(
                resolve(join(name, 'package.json'), {
                  preserveSymlinks: false,
                }),
              )
              const [licenseFile] = globSync(`${pkgDir}/LICENSE*`, {
                caseSensitiveMatch: false,
                expandDirectories: false,
              })
              if (licenseFile) {
                licenseText = fs.readFileSync(licenseFile, 'utf-8')
              }
            } catch {}
          }
          if (licenseText) {
            text += `\n${licenseText
              .trim()
              .replace(/(\r\n|\r)/g, '\n')
              .split('\n')
              .map((line) => (line ? `> ${line}` : '>'))
              .join('\n')}\n`
          }
          licenses.add(license)
          return text
        })
        .join('\n---------------------------------------\n\n')
      const licenseText =
        '# Vitest core license\n' +
        `Vitest is released under the MIT license:\n\n${coreLicense}\n# Licenses of bundled dependencies\n` +
        'The published Vitest artifact additionally contains code with the following licenses:\n' +
        `${sortLicenses(licenses).join(', ')}\n\n` +
        `# Bundled dependencies:\n${dependencyLicenseTexts}`
      const existingLicenseText = fs.readFileSync('LICENSE.md', 'utf8')
      if (existingLicenseText !== licenseText) {
        fs.writeFileSync('LICENSE.md', licenseText)
        console.warn(c.yellow('\nLICENSE.md updated. You should commit the updated file.\n'))
      }
    },
  })
}

function onwarn(message) {
  if (['EMPTY_BUNDLE', 'CIRCULAR_DEPENDENCY'].includes(message.code)) {
    return
  }
  console.error(message)
}

function sortLicenses(licenses) {
  let withParenthesis = []
  let noParenthesis = []
  licenses.forEach((license) => {
    if (license.startsWith('(')) {
      withParenthesis.push(license)
    } else {
      noParenthesis.push(license)
    }
  })
  withParenthesis = withParenthesis.sort()
  noParenthesis = noParenthesis.sort()
  return [...noParenthesis, ...withParenthesis]
}
