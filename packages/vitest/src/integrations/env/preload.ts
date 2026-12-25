const packages: Record<string, () => Promise<unknown>> = {
  jsdom: () => import('jsdom'),
  'happy-dom': () => import('happy-dom'),
}

export function canPreloadEnvironment(name: string): boolean {
  return Object.hasOwn(packages, name)
}

/** Only loads the package, a failed import is reported when the environment is set up */
export function preloadEnvironment(name: string): void {
  packages[name]?.().catch(() => {})
}
