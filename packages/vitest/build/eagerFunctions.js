// @ts-check
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fullAncestor } from 'acorn-walk'
import MagicString from 'magic-string'

const vitestBin = fileURLToPath(new URL('../vitest.mjs', import.meta.url))
const profileRoot = fileURLToPath(new URL('./profile', import.meta.url))

/**
 * V8 compiles most functions when they are called for the first time, and Node.js stores
 * the compile cache before that. So every worker would compile the same functions again.
 * V8 compiles functions in parentheses together with the file, which adds them to the cache.
 * This plugin runs a test file with the built package and wraps the functions that the worker calls.
 * @returns {import('rollup').Plugin} plugin
 */
export function eagerFunctions() {
  return {
    name: 'vitest:eager-functions',
    writeBundle({ dir }) {
      for (const [url, functions] of collectCalledFunctions(
        pathToFileURL(`${fs.realpathSync(dir)}/`).href,
      )) {
        const file = fileURLToPath(url)
        const code = fs.readFileSync(file, 'utf8')
        fs.writeFileSync(file, wrapFunctions(code, this.parse(code), functions))
      }
    },
  }
}

/** @param {string} distUrl */
function collectCalledFunctions(distUrl) {
  const coverageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vitest-build-'))
  try {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [vitestBin, 'run', `--root=${profileRoot}`],
      { env: { ...process.env, NODE_V8_COVERAGE: coverageDir }, encoding: 'utf8' },
    )
    const worker = fs
      .readdirSync(coverageDir)
      .map((file) => JSON.parse(fs.readFileSync(path.join(coverageDir, file), 'utf8')).result)
      .find((scripts) => scripts.some((script) => script.url === `${distUrl}workers/forks.js`))
    if (status !== 0 || !worker) {
      throw new Error(`Cannot profile the worker.\n${stdout}\n${stderr}`)
    }
    /** @type {Map<string, Set<string>>} */
    const files = new Map()
    for (const { url, functions } of worker) {
      if (url.startsWith(distUrl)) {
        const called = functions.map(({ ranges }) => ranges[0]).filter(({ count }) => count > 0)
        files.set(url, new Set(called.map((range) => `${range.startOffset}:${range.endOffset}`)))
      }
    }
    return files
  } finally {
    fs.rmSync(coverageDir, { recursive: true, force: true })
  }
}

/**
 * @param {string} code
 * @param {any} ast
 * @param {Set<string>} functions
 */
function wrapFunctions(code, ast, functions) {
  const s = new MagicString(code)
  fullAncestor(ast, (/** @type {any} */ node, _, /** @type {any[]} */ ancestors) => {
    if (!functions.has(`${node.start}:${node.end}`)) {
      return
    }
    if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      s.appendRight(node.start, '(').appendLeft(node.end, ')')
    }
    const parent = ancestors.at(-2)
    const isScope = parent?.type === 'Program' || /Function/.test(ancestors.at(-3)?.type)
    if (node.type === 'FunctionDeclaration' && isScope) {
      // a variable is not hoisted with its value, so it has to be the first statement
      const { start } = parent.body.find((child) => child.type !== 'ImportDeclaration')
      // the name is removed because a function cannot assign to its own name in an expression
      s.remove(node.id.start, node.id.end)
      s.appendRight(node.start, `var ${node.id.name} = (`).appendLeft(node.end, ');\n')
      if (start !== node.start) {
        s.move(node.start, node.end, start)
      }
    }
  })
  return s.toString()
}
