import type { ModuleRunner } from 'vite/module-runner'

const cleanupListeners = new Map<() => unknown, () => boolean>()
const moduleRunnerListeners = new Set<(runner: ModuleRunner) => unknown>()

export function onCleanup(cb: () => unknown, isNeeded: () => boolean = () => true): void {
  cleanupListeners.set(cb, isNeeded)
}

export function needsCleanup(): boolean {
  return Array.from(cleanupListeners.values()).some((isNeeded) => isNeeded())
}

export async function cleanup(): Promise<void> {
  await Promise.all(Array.from(cleanupListeners.keys(), (l) => l()))
}

export function onModuleRunner(cb: (runner: ModuleRunner) => unknown): void {
  moduleRunnerListeners.add(cb)
}

export function emitModuleRunner(moduleRunner: ModuleRunner): void {
  moduleRunnerListeners.forEach((l) => l(moduleRunner))
}
