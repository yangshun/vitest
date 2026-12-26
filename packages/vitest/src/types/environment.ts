import type { Awaitable } from '@vitest/utils'

export interface EnvironmentReturn {
  teardown: (global: any) => Awaitable<void>
}

export interface VmEnvironmentReturn {
  getVmContext: () => { [key: string]: any }
  teardown: () => Awaitable<void>
}

export interface Environment {
  name: string
  /**
   * @deprecated use `viteEnvironment` instead. Uses `name` by default
   */
  transformMode?: 'web' | 'ssr'
  /**
   * Environment initiated by the Vite server. It is usually available
   * as `vite.server.environments.${name}`.
   *
   * By default, fallbacks to `name`.
   */
  viteEnvironment?: 'client' | 'ssr' | ({} & string)
  /**
   * Let the server transform the test file's import graph while `setupVM`
   * runs, before the worker requests its modules one by one.
   *
   * @default `true`
   */
  prewarmModules?: boolean
  setupVM?: (options: Record<string, any>) => Awaitable<VmEnvironmentReturn>
  setup: (global: any, options: Record<string, any>) => Awaitable<EnvironmentReturn>
}
