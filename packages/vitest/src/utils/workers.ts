import { availableParallelism } from 'node:os'

export function getDefaultMaxWorkers(watch: boolean): number {
  const count = availableParallelism()
  if (watch) {
    return Math.max(Math.floor(count / 2), 1)
  }
  // the main thread is mostly idle, so a single worker would waste the second core
  return Math.max(count - 1, Math.min(count, 2))
}

export function resolveMaxWorkers(value: number | string): number {
  if (typeof value === 'string' && value.trim().endsWith('%')) {
    const count = availableParallelism()
    const byPercentage = Math.round((Number.parseInt(value) / 100) * count)
    return Math.max(1, Math.min(count, byPercentage))
  }
  return Number(value)
}
