import type { ModuleHooks, ResolveFnOutput, ResolveHookContext, ResolveHookSync } from 'node:module'
import { lstatSync, statSync } from 'node:fs'
import module from 'node:module'
import { fileURLToPath, URL } from 'node:url'
import { dirname, join } from 'pathe'

// Node.js before v26 parses the whole "exports" field of package.json for every import of a
// ".js" file. date-fns has 300 files and a 200 KB package.json, so this takes longer than
// everything else in the worker. While such a package is imported, a hook resolves the files
// of a directory like the first one that Node.js has resolved there.

const { register, registerHooks } = module

const LARGE_PACKAGE_JSON_SIZE = 16 * 1024
const RELATIVE_JS_RE = /^\.\.?\/[\w./-]+\.js$/
// everything that can run code or register hooks before the worker starts, or restrict file access
const PRELOAD_RE = /(?:^|[\s"])-r|require|import(?!-meta-resolve)|loader|config-file|permission/

interface ResolvedDirectory {
  /** The url without symlinks */
  url: string
  format: string
}

const isInLargePackage = new Map<string, boolean>()
const directories = new Map<string, ResolvedDirectory>()
const files = new Map<string, ResolveFnOutput>()

let isEnabled = false
let activeImports = 0
let hooks: ModuleHooks | undefined

/**
 * Has to be called before any user code. The hooks of the user are never bypassed.
 */
export function enableLargePackageResolver(): void {
  isEnabled =
    !!registerHooks &&
    Number.parseInt(process.versions.node) < 26 &&
    !process.versions.bun &&
    !process.versions.deno &&
    ![process.env.NODE_OPTIONS || '', ...getUserExecArgv()].some((arg) => PRELOAD_RE.test(arg))
  if (!isEnabled) {
    return
  }
  Object.assign(module, {
    register(...args: Parameters<typeof register>) {
      disableLargePackageResolver()
      return register(...args)
    },
    registerHooks(options: Parameters<typeof registerHooks>[0]) {
      disableLargePackageResolver()
      return registerHooks(options)
    },
  })
  module.syncBuiltinESMExports()
}

function getUserExecArgv(): string[] {
  const { execArgv } = process
  // the pool preloads this file
  const index = execArgv.findIndex((arg) => arg.endsWith('suppress-warnings.cjs'))
  return index === -1 ? execArgv : execArgv.toSpliced(index - 1, 2)
}

function disableLargePackageResolver() {
  isEnabled = false
  removeHooks()
}

function removeHooks() {
  hooks?.deregister()
  hooks = undefined
  isInLargePackage.clear()
  directories.clear()
  files.clear()
}

/**
 * Runs the import of an external file. The hooks are removed afterwards because they add
 * internal frames to the stack trace of every failed `require`.
 */
export async function importExternalFile<T>(file: string, load: () => Promise<T>): Promise<T> {
  if (!isEnabled || !file.endsWith('.js') || !hasLargePackageJson(dirname(file))) {
    return load()
  }
  activeImports++
  hooks ??= registerHooks({ resolve })
  try {
    return await load()
  } finally {
    activeImports--
    if (!activeImports) {
      removeHooks()
    }
  }
}

function hasLargePackageJson(directory: string): boolean {
  const stat = statSync(join(directory, 'package.json'), { throwIfNoEntry: false })
  if (stat) {
    return stat.size > LARGE_PACKAGE_JSON_SIZE
  }
  const parent = dirname(directory)
  return parent !== directory && hasLargePackageJson(parent)
}

function resolve(
  specifier: string,
  context: ResolveHookContext,
  nextResolve: Parameters<ResolveHookSync>[2],
): ResolveFnOutput {
  const url = getLargePackageFile(specifier, context)
  if (!url) {
    return nextResolve(specifier, context)
  }
  const resolved = files.get(url) ?? resolveSibling(url)
  if (resolved) {
    return resolved
  }
  // Node.js resolves symlinks and reports missing files
  const result = nextResolve(specifier, context)
  const filename = url.slice(url.lastIndexOf('/'))
  // without a format, Node.js detects it from the content of each file
  if (result.format && result.url.endsWith(filename) && isRegularFile(url)) {
    directories.set(getDirectory(url), {
      url: result.url.slice(0, -filename.length),
      format: result.format,
    })
  }
  files.set(url, { url: result.url, format: result.format, shortCircuit: true })
  return result
}

function getLargePackageFile(
  specifier: string,
  { parentURL, conditions, importAttributes }: ResolveHookContext,
): string | undefined {
  if (
    !RELATIVE_JS_RE.test(specifier) ||
    typeof parentURL !== 'string' ||
    !parentURL.startsWith('file:') ||
    // a Set before Node.js v22.18 and v24.5
    ![...(conditions ?? [])].includes('import') ||
    Object.keys(importAttributes ?? {}).length
  ) {
    return
  }
  const url = new URL(specifier, parentURL).href
  const directory = getDirectory(url)
  let isLarge = isInLargePackage.get(directory)
  if (isLarge === undefined) {
    isLarge = hasLargePackageJson(fileURLToPath(directory))
    isInLargePackage.set(directory, isLarge)
  }
  return isLarge ? url : undefined
}

function resolveSibling(url: string): ResolveFnOutput | undefined {
  const directory = directories.get(getDirectory(url))
  if (!directory || !isRegularFile(url)) {
    return
  }
  const result: ResolveFnOutput = {
    url: directory.url + url.slice(url.lastIndexOf('/')),
    format: directory.format,
    shortCircuit: true,
  }
  files.set(url, result)
  return result
}

function getDirectory(url: string): string {
  return url.slice(0, url.lastIndexOf('/'))
}

function isRegularFile(url: string): boolean {
  try {
    return lstatSync(fileURLToPath(url)).isFile()
  } catch {
    return false
  }
}
