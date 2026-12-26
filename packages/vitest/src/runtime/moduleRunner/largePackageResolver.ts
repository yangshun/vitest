import type { ModuleHooks, ResolveFnOutput, ResolveHookContext, ResolveHookSync } from 'node:module'
import { existsSync, lstatSync, statSync } from 'node:fs'
import module from 'node:module'
import { fileURLToPath, URL } from 'node:url'
import { dirname, join } from 'pathe'

// Node.js before v26 parses the whole "exports" field of package.json for every import of a
// ".js" file. date-fns has 300 files and a 200 KB package.json, so this takes longer than
// everything else in the worker. While such a package is imported, a hook resolves the files
// of a directory like the first one that Node.js has resolved there.
// The same field is parsed for every import of another package. MUI has 1400 of them, but only
// 150 different ones, so the hook resolves each of them once.

const { register, registerHooks } = module

const LARGE_PACKAGE_JSON_SIZE = 16 * 1024
// between the hook and `require`
const HOOK_FRAMES = 5
const RELATIVE_JS_RE = /^\.\.?\/[\w./-]+\.js$/
const PACKAGE_RE = /^[@\w][\w./@-]*$/
// `file://`, `file:///usr`, `file:///C:` or `file://server/share`
const ROOT_DIRECTORY_RE = /^file:\/\/[^/]*(?:\/[^/]*)?$/
// everything that can run code or register hooks before the worker starts, or restrict file access
const PRELOAD_RE =
  /(?:^|[\s"])-r|require|import(?!-meta-resolve)|loader|config-file|module-mocks|permission/

interface ResolvedDirectory {
  /** The url without symlinks */
  url: string
  format: string
}

const isInLargePackage = new Map<string, boolean>()
const directories = new Map<string, ResolvedDirectory>()
const files = new Map<string, ResolveFnOutput>()
const scopes = new Map<string, string>()
const packages = new Map<string, ResolveFnOutput>()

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
  scopes.clear()
  packages.clear()
}

/**
 * Runs the import of an external file. The hooks are removed afterwards because they add
 * internal frames to the stack trace of every failed `require`.
 */
export async function importExternalFile<T>(file: string, load: () => Promise<T>): Promise<T> {
  if (!isEnabled || !/\.m?js$/.test(file) || !hasLargePackageJson(dirname(file))) {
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
  if (!isFileImport(context)) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      restoreStackTrace(error)
      throw error
    }
  }
  if (PACKAGE_RE.test(specifier)) {
    return resolvePackage(specifier, context, nextResolve)
  }
  const url = getLargePackageFile(specifier, context.parentURL)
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

/**
 * The frames of the hook push the file that calls `require` out of the stack trace.
 */
function restoreStackTrace(error: unknown): void {
  if (error instanceof Error) {
    const { stackTraceLimit } = Error
    Error.stackTraceLimit += HOOK_FRAMES
    Error.captureStackTrace(error, resolve)
    Error.stackTraceLimit = stackTraceLimit
  }
}

function isFileImport(
  context: ResolveHookContext,
): context is ResolveHookContext & { parentURL: string } {
  const { parentURL, conditions, importAttributes } = context
  return (
    typeof parentURL === 'string' &&
    parentURL.startsWith('file:') &&
    // `require` has a Set before Node.js v22.19 and v24.5
    [...(conditions ?? [])].includes('import') &&
    !Object.keys(importAttributes ?? {}).length
  )
}

function resolvePackage(
  specifier: string,
  context: ResolveHookContext & { parentURL: string },
  nextResolve: Parameters<ResolveHookSync>[2],
): ResolveFnOutput {
  const scope = getScope(getDirectory(context.parentURL))
  const key = [specifier, scope, ...context.conditions].join('\0')
  const resolved = packages.get(key)
  if (resolved) {
    return resolved
  }
  const result = nextResolve(specifier, context)
  packages.set(key, { url: result.url, format: result.format, shortCircuit: true })
  return result
}

/**
 * Node.js looks for a package in every `node_modules` above the importer, and in the closest
 * `package.json` if the package imports itself. All files below the scope find the same package.
 */
function getScope(directory: string): string {
  let scope = scopes.get(directory)
  if (scope === undefined) {
    const path = fileURLToPath(`${directory}/`)
    const isScope =
      ROOT_DIRECTORY_RE.test(directory) ||
      existsSync(join(path, 'package.json')) ||
      existsSync(join(path, 'node_modules'))
    scope = isScope ? directory : getScope(getDirectory(directory))
    scopes.set(directory, scope)
  }
  return scope
}

function getLargePackageFile(specifier: string, parentURL: string): string | undefined {
  if (!RELATIVE_JS_RE.test(specifier)) {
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
