const { getBuiltinModule } = process

interface RequiredBuiltins {
  util: typeof import('node:util')
  timers: typeof import('node:timers')
  timersPromises: typeof import('node:timers/promises')
  crypto: typeof import('node:crypto')
  syncBuiltinESMExports: () => void
}

/**
 * The Node built-ins that the patched fake timers and the fake random functions need.
 * They are loaded on demand because most test files use neither, and an `import`
 * would also evaluate every lazy export of the built-in.
 */
export function createRequiredBuiltins(syncBuiltinESMExports: () => void): RequiredBuiltins {
  return {
    get util() {
      return getBuiltinModule('node:util')
    },
    get timers() {
      return getBuiltinModule('node:timers')
    },
    get timersPromises() {
      return getBuiltinModule('node:timers/promises')
    },
    get crypto() {
      return getBuiltinModule('node:crypto')
    },
    syncBuiltinESMExports,
  }
}
