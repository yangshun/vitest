import type { Span } from '@opentelemetry/api'
import type { ContextTestEnvironment } from '../../types/worker'
import type { Logger } from '../logger'
import type { StateManager } from '../state'
import type { PoolOptions, PoolTask, WorkerResponse } from './types'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'pathe'
import { builtinViteEnvironments, PoolRunner } from './poolRunner'
import { ScriptCache, WorkerScripts } from './scriptCache'
import { stopWatchdog } from './watchdog'
import { ForksPoolWorker } from './workers/forksWorker'
import { ThreadsPoolWorker } from './workers/threadsWorker'
import { TypecheckPoolWorker } from './workers/typecheckWorker'
import { VmForksPoolWorker } from './workers/vmForksWorker'
import { VmThreadsPoolWorker } from './workers/vmThreadsWorker'

const WORKER_START_TIMEOUT = 90_000
const MAX_SPARE_RUNNERS = 2
// about the time that a new worker needs to start
const MAX_CLEANUP_DELAY = 100

// options that run user code or open a port as soon as the worker spawns
const PRELOAD_OPTIONS_RE =
  /(?:^|[\s"])(?:-r|--(?:require|import|(?:experimental-)?loader|inspect|experimental-(?:default-)?config-file))/
const PROFILE_OPTIONS_RE = /(?:^|[\s"])--(?:cpu-|heap-)?prof/

interface Options {
  distPath: string
  teardownTimeout: number
  state: StateManager
  keepOrder: boolean
}

interface QueuedTask {
  task: PoolTask
  resolver: ReturnType<typeof withResolvers>
  method: 'run' | 'collect'
  overtaken: number
}

interface ActiveTask extends Omit<QueuedTask, 'overtaken'> {
  runner: PoolRunner
  cancelTask: (options?: { force: boolean }) => Promise<void>
}

interface SpareRunner {
  task: PoolTask
  method: 'run' | 'collect'
  runner: PoolRunner
  discard: () => void
}

export class Pool {
  private maxWorkers: number = 0
  private workerIds = new Map<number, boolean>()

  private queue: QueuedTask[] = []
  private activeTasks: ActiveTask[] = []
  private sharedRunners: PoolRunner[] = []
  // spawned for the next tasks in the queue, or for the next rerun in watch mode
  private spares: SpareRunner[] = []
  private exitPromises: Promise<void>[] = []
  private scriptCache = new ScriptCache()
  private _isCancelling: boolean = false
  private _isClosed: boolean = false

  constructor(
    private options: Options,
    private logger: Logger,
  ) {}

  setMaxWorkers(maxWorkers: number): void {
    this.maxWorkers = maxWorkers

    this.workerIds = new Map(
      Array.from({ length: maxWorkers })
        .fill(0)
        .map((_, i) => [i + 1, true]),
    )
  }

  async run(task: PoolTask, method: 'run' | 'collect'): Promise<void> {
    // Prevent new tasks from being queued during cancellation
    if (this._isCancelling) {
      throw new Error('[vitest-pool]: Cannot run tasks while pool is cancelling')
    }

    // Every runner related failure should make this promise reject so that it's picked by pool.
    // This resolver is used to make the error handling in recursive queue easier.
    const testFinish = withResolvers()

    this.queue.push({ task, resolver: testFinish, method, overtaken: 0 })
    void this.schedule()

    await testFinish.promise
  }

  private async schedule(): Promise<void> {
    if (this.queue.length === 0 || this.activeTasks.length >= this.maxWorkers) {
      return
    }

    const { task, resolver, method } = this.queue.shift()!

    try {
      let isMemoryLimitReached = false
      let hasOpenResources = !(task.context.environment.name in builtinViteEnvironments)
      const runner = this.takeSpareRunner(task, method) ?? this.getPoolRunner(task, method)

      // `setMaxWorkers` can replace the map for the next group before this id is freed
      const workerIds = this.workerIds
      const poolId = runner.poolId ?? this.getConcurrencyId()
      runner.poolId = poolId

      const activeTask = { task, resolver, method, runner, cancelTask }
      this.activeTasks.push(activeTask)

      // active tasks receive cancel signal and shut down gracefully
      async function cancelTask(options?: { force: boolean }) {
        if (options?.force) {
          await runner.stop({ force: true })
        }

        await runner.waitForTerminated()
        resolver.reject(new Error('Cancelled'))
      }

      const onFinished = (message: WorkerResponse) => {
        if (message?.__vitest_worker_response__ && message.type === 'testfileFinished') {
          if (task.memoryLimit && message.usedMemory) {
            isMemoryLimitReached = message.usedMemory >= task.memoryLimit
          }
          hasOpenResources ||= !!message.hasOpenResources
          if (message.error) {
            this.options.state.catchError(message.error, 'Test Run Error')
          }

          runner.off('message', onFinished)
          runner.off('error', onTaskError)
          resolver.resolve()
        }
      }

      function onTaskError(error: unknown) {
        runner.off('message', onFinished)
        runner.off('error', onTaskError)
        resolver.reject(
          new Error(`[vitest-pool]: Worker ${task.worker} emitted error.`, { cause: error }),
        )
      }

      runner.on('message', onFinished)
      runner.on('error', onTaskError)

      if (!runner.isStarted) {
        runner.prewarm(task.context.files.map((file) => file.filepath))

        const id = setTimeout(
          () =>
            resolver.reject(new Error(`[vitest-pool]: Timeout starting ${task.worker} runner.`)),
          WORKER_START_TIMEOUT,
        )

        await runner
          .start({ workerId: task.context.workerId, memoryLimit: task.memoryLimit })
          .catch((error) =>
            resolver.reject(
              new Error(
                `[vitest-pool]: Failed to start ${task.worker} worker for test files ${formatFiles(task)}.`,
                { cause: error },
              ),
            ),
          )
          .finally(() => clearTimeout(id))
      }

      let span: Span | undefined

      if (!resolver.isRejected) {
        span = runner.startTracesSpan(`vitest.worker.${method}`)

        // Start running the test in the worker
        runner.request(method, task.context)
        this.spawnSpareRunners()
      }

      await resolver.promise
        .catch((error) => span?.recordException(error))
        .finally(() => span?.end())

      if (
        !task.isolate &&
        runner.isStarted &&
        !isMemoryLimitReached &&
        this.moveReusableTaskToFront(runner)
      ) {
        this.removeActiveTask(activeTask)
        this.sharedRunners.push(runner)
        return this.schedule()
      }

      // Runner terminations are started but not awaited until the end of full run.
      // Runner termination can also already start from task cancellation.
      if (!runner.isTerminated) {
        const id = setTimeout(
          () =>
            this.logger.error(
              `[vitest-pool]: Timeout terminating ${task.worker} worker for test files ${formatFiles(task)}.`,
            ),
          this.options.teardownTimeout,
        )

        const stopped = runner
          .stop({ force: resolver.isRejected, shareScripts: this.hasManyQueuedTasks(task) })
          .finally(() => clearTimeout(id))
          .catch((error) =>
            this.logger.error(
              `[vitest-pool]: Failed to terminate ${task.worker} worker for test files ${formatFiles(task)}.`,
              error,
            ),
          )
        this.exitPromises.push(stopped)

        // the next file can need the same port or folder, and its worker is ready
        if (hasOpenResources && this.spares.length) {
          await Promise.race([stopped, delay(MAX_CLEANUP_DELAY, undefined, { ref: false })])
        }
      }

      this.removeActiveTask(activeTask)
      workerIds.set(poolId, true)
    }

    // This is mostly to avoid zombie workers when/if Vitest internals run into errors
    catch (error) {
      return resolver.reject(error)
    }

    return this.schedule()
  }

  // the next workers start before this one stores its scripts, so they cannot use them
  private hasManyQueuedTasks({ project }: PoolTask): boolean {
    let count = 0
    return this.queue.some(({ task }) => task.project === project && ++count > this.maxWorkers)
  }

  async cancel(): Promise<void> {
    // Force exit if previous cancel is still on-going
    // for example when user does 'CTRL+c' twice in row
    const force = this._isCancelling

    // Set flag to prevent new tasks from being queued
    this._isCancelling = true

    const pendingTasks = this.queue.splice(0)

    if (pendingTasks.length) {
      const error = new Error('Cancelled')
      pendingTasks.forEach((task) => task.resolver.reject(error))
    }

    await Promise.all(this.activeTasks.map((task) => task.cancelTask({ force })))
    this.activeTasks = []

    this.discardSpares()

    await Promise.all(this.sharedRunners.map((runner) => runner.stop()))
    this.sharedRunners = []

    await Promise.all(this.exitPromises)
    this.exitPromises = []

    this.workerIds.forEach((_, id) => this.freeWorkerId(id))

    // Reset flag after cancellation completes
    this._isCancelling = false
  }

  async close(): Promise<void> {
    this._isClosed = true
    await this.cancel()
    stopWatchdog()
  }

  /**
   * Spawns the workers of the next isolated test files while the current ones are running.
   * They only load Vitest and wait, nothing from the user runs until the task starts.
   */
  private spawnSpareRunners(): void {
    for (const { task, method } of this.queue.slice(0, MAX_SPARE_RUNNERS)) {
      if (!canSpawnEarly(task)) {
        return
      }
      if (!this.spares.some((spare) => spare.task === task)) {
        this.spawnSpareRunner(task, method)
      }
    }
  }

  /**
   * Keeps a worker ready for the next run, it is used only if its options are still the same.
   */
  prepareRerun(
    task: PoolTask,
    method: 'run' | 'collect',
    options: { preloadEnvironment: boolean },
  ): void {
    if (
      !this._isClosed &&
      !this._isCancelling &&
      this.spares.length === 0 &&
      canSpawnEarly(task) &&
      // the env file can change before the next run
      !task.execArgv.some((option) => option.startsWith('--env-file'))
    ) {
      this.spawnSpareRunner(task, method, options)
    }
  }

  private spawnSpareRunner(
    task: PoolTask,
    method: 'run' | 'collect',
    options?: { preloadEnvironment: boolean },
  ): void {
    const runner = this.getPoolRunner(task, method)
    const spare: SpareRunner = {
      task,
      method,
      runner,
      // if the spare worker fails, the task spawns a new one and reports its errors
      discard: () => {
        if (this.removeSpare(spare)) {
          this.exitPromises.push(runner.stop({ force: true }).catch(() => {}))
        }
      },
    }
    this.spares.push(spare)
    runner.on('error', spare.discard)
    runner.spawn(options).catch(spare.discard)
  }

  private takeSpareRunner(task: PoolTask, method: 'run' | 'collect'): PoolRunner | undefined {
    const { name } = task.context.environment
    const spares = this.spares.filter(
      (spare) =>
        spare.method === method &&
        isEqualSpawn(spare.task, task) &&
        // a test should not see the modules of another environment
        (spare.runner.preloadedEnvironment ?? name) === name,
    )
    const spare = spares.find((spare) => spare.runner.preloadedEnvironment === name) ?? spares[0]
    if (!spare) {
      // spares of the current run match its tasks, so these are left from the previous one
      this.discardSpares()
      return undefined
    }
    this.removeSpare(spare)
    spare.runner.off('error', spare.discard)
    spare.runner.reconfigure(task)
    return spare.runner
  }

  private discardSpares(): void {
    this.spares.slice().forEach((spare) => spare.discard())
  }

  private removeSpare(spare: SpareRunner): boolean {
    const index = this.spares.indexOf(spare)
    if (index === -1) {
      return false
    }
    this.spares.splice(index, 1)
    return true
  }

  private moveReusableTaskToFront(runner: PoolRunner): boolean {
    const index = this.queue.findIndex(
      ({ task }) => task.isolate === false && isEqualRunner(runner, task),
    )

    if (index > 0) {
      const next = this.queue[0]
      // the limit keeps slow files that need another worker from running last,
      // but an active worker with the same environment comes back for the file
      if (
        this.options.keepOrder ||
        (next.overtaken >= this.maxWorkers && !this.hasActiveWorker(next.task))
      ) {
        return false
      }
      next.overtaken++
      this.queue.unshift(...this.queue.splice(index, 1))
    }

    return index !== -1
  }

  private hasActiveWorker(task: PoolTask): boolean {
    return (
      !task.isolate &&
      this.activeTasks.some((active) => !active.task.isolate && isEqualRunner(active.runner, task))
    )
  }

  private getPoolRunner(task: PoolTask, method: 'run' | 'collect'): PoolRunner {
    if (task.isolate === false) {
      const index = this.sharedRunners.findIndex((runner) => isEqualRunner(runner, task))

      if (index !== -1) {
        const runner = this.sharedRunners.splice(index, 1)[0]
        runner.reconfigure(task)
        return runner
      }
    }

    const options: PoolOptions = {
      distPath: this.options.distPath,
      project: task.project,
      method,
      environment: task.context.environment,
      env: task.env,
      execArgv: task.execArgv,
      getJsdomCache: task.getJsdomCache,
    }

    switch (task.worker) {
      case 'forks':
        return new PoolRunner(options, new ForksPoolWorker(options), this.createScripts(task))

      case 'vmForks':
        return new PoolRunner(options, new VmForksPoolWorker(options))

      case 'threads':
        return new PoolRunner(options, new ThreadsPoolWorker(options), this.createScripts(task))

      case 'vmThreads':
        return new PoolRunner(options, new VmThreadsPoolWorker(options))

      case 'typescript':
        return new PoolRunner(options, new TypecheckPoolWorker(options))
    }

    const customPool = task.project.config.poolRunner
    if (customPool != null && customPool.name === task.worker) {
      return new PoolRunner(options, customPool.createPoolWorker(options))
    }

    throw new Error(`Runner ${task.worker} is not supported. Test files: ${formatFiles(task)}.`)
  }

  private removeActiveTask(task: ActiveTask): void {
    const index = this.activeTasks.indexOf(task)
    if (index !== -1) {
      this.activeTasks.splice(index, 1)
    }
  }

  private createScripts({ isolate, env, project }: PoolTask): WorkerScripts | undefined {
    // V8 coverage is less precise for scripts from the code cache
    if (!isolate || env.NODE_DISABLE_COMPILE_CACHE || env.NODE_V8_COVERAGE) {
      return undefined
    }
    return new WorkerScripts(this.scriptCache, join(project.tmpDir, 'scripts'))
  }

  private getConcurrencyId() {
    let concurrencyId: number | undefined

    this.workerIds.forEach((state, id) => {
      if (state && concurrencyId == null) {
        concurrencyId = id
        this.workerIds.set(id, false)
      }
    })

    if (concurrencyId == null) {
      throw new Error('Cannot set concurrency id because there are no valid free ids.')
    }

    return concurrencyId
  }

  private freeWorkerId(id: number) {
    this.workerIds.set(id, true)
  }
}

function withResolvers() {
  let resolve = () => {}
  let reject = (_error: unknown) => {}

  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })

  const resolver = {
    promise,
    resolve,
    reject: (reason: unknown) => {
      resolver.isRejected = true
      reject(reason)
    },
    isRejected: false,
  }

  return resolver
}

function canSpawnEarly({ worker, isolate, project, env, execArgv }: PoolTask): boolean {
  if (!isolate || (worker !== 'forks' && worker !== 'threads')) {
    return false
  }
  // nothing else should use the CPU while a benchmark is running
  if (project.config.benchmark.enabled) {
    return false
  }
  // a waiting worker adds its idle time to the profile
  if ([...execArgv, env.NODE_OPTIONS ?? ''].some((options) => PROFILE_OPTIONS_RE.test(options))) {
    return false
  }
  return !hasPreloadOptions(project.config.execArgv, env)
}

export function hasPreloadOptions(execArgv: string[], env: PoolTask['env']): boolean {
  return [...execArgv, env.NODE_OPTIONS ?? ''].some((options) => PRELOAD_OPTIONS_RE.test(options))
}

function isEqualSpawn(a: PoolTask, b: PoolTask): boolean {
  return (
    a === b ||
    (a.project === b.project &&
      a.worker === b.worker &&
      a.isolate === b.isolate &&
      deepEqual(a.execArgv, b.execArgv) &&
      deepEqual(a.env, b.env))
  )
}

function formatFiles(task: PoolTask) {
  return task.context.files.map((file) => file.filepath).join(', ')
}

function isEqualRunner(runner: PoolRunner, task: PoolTask) {
  if (task.isolate) {
    throw new Error('Isolated tasks should not share runners')
  }
  if (runner.worker.name !== task.worker || runner.project !== task.project) {
    return false
  }
  // by default, check that the environments are the same
  // some workers (like vmThreads/vmForks) do not need this check
  if (!runner.worker.canReuse) {
    return isEnvironmentEqual(task.context.environment, runner.environment)
  }
  return runner.worker.canReuse(task)
}

function isEnvironmentEqual(env1: ContextTestEnvironment, env2: ContextTestEnvironment): boolean {
  if (env1.name !== env2.name) {
    return false
  }
  return deepEqual(env1.options, env2.options)
}

function deepEqual(obj1: any, obj2: any): boolean {
  if (obj1 === obj2) {
    return true
  }
  if (obj1 == null || obj2 == null) {
    return obj1 === obj2
  }
  if (typeof obj1 !== 'object' || typeof obj2 !== 'object') {
    return false
  }

  const keys1 = Object.keys(obj1)
  const keys2 = Object.keys(obj2)

  if (keys1.length !== keys2.length) {
    return false
  }

  for (const key of keys1) {
    if (!Object.hasOwn(obj2, key) || !deepEqual(obj1[key], obj2[key])) {
      return false
    }
  }

  return true
}
