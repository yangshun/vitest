import type { ParsedStack } from '@vitest/utils'
import { parseStacktrace } from '@vitest/utils/source-map'

export function findTestFileStackTrace(
  testFilePath: string,
  error: Error,
): ParsedStack | undefined {
  let stack: string | undefined
  try {
    stack = error.stack
  } catch {
    // accessing `.stack` runs `Error.prepareStackTrace`, which can throw
    // if the test froze `Object.prototype` (see vitest-dev/vscode#798)
    return undefined
  }
  if (!stack) {
    return undefined
  }
  return parseStacktrace(keepFileLines(stack, testFilePath), { ignoreStackEntries: [] }).find(
    (stack) => stack.file === testFilePath,
  )
}

// parsing a line is slow, and the stack has mostly lines of other files
function keepFileLines(stack: string, filePath: string): string {
  const fileName = filePath.slice(filePath.lastIndexOf('/') + 1)
  // other characters can be encoded in the stack, and the parser removes the lines above a helper
  if (!/^[\w.-]+$/.test(fileName) || stack.includes('__VITEST_HELPER__')) {
    return stack
  }
  return stack
    .split('\n')
    .filter((line) => line.includes(fileName))
    .join('\n')
}
