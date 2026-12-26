import type { Span, TimeInput } from '@opentelemetry/api'
import type { DeferPromise } from '@vitest/utils/helpers'
import type { BirpcReturn } from 'birpc'
import type { RunnerRPC, RuntimeRPC } from '../../types/rpc'
import type { ContextTestEnvironment, WorkerExecuteContext } from '../../types/worker'
import type { Traces } from '../../utils/traces'
import type { TestProject } from '../project'
import type { WorkerScripts } from './scriptCache'
import type {
  PoolOptions,
  PoolRunnerOTEL,
  PoolTask,
  PoolWorker,
  WorkerRequest,
  WorkerResponse,
} from './types'
import { EventEmitter } from 'node:events'
import { createDefer } from '@vitest/utils/helpers'
import { createBirpc } from 'birpc'
import { canPreloadEnvironment } from '../../integrations/env/preload'
import { createMethodsRPC, createModuleFetcher, prewarmModuleGraph } from './rpc'

enum RunnerState {
  IDLE = 'idle',
  STARTING = 'starting',
  STARTED = 'started',
  START_FAILURE = 'start_failure',
  STOPPING = 'stopping',
  STOPPED = 'stopped',
}

interface StopOptions {
  /**
   * **Do not use unless you have good reason to.**
   *
   * Indicates whether to skip waiting for worker's response for `{ type: 'stop' }` message or not.
   * By default `.stop()` terminates the workers gracefully by sending them stop-message
   * and waiting for workers response, so that workers can do proper teardown.
   *
   * Force exit is used when user presses `CTRL+c` twice in row and intentionally does
   * non-graceful exit. For example in cases where worker is stuck on synchronous thread
   * blocking function call and it won't response to `{ type: 'stop' }` messages.
   */
  force: boolean
  /**
   * Store the compiled scripts for the workers that start later.
   */
  shareScripts?: boolean
}

const START_TIMEOUT = 60_000
const STOP_TIMEOUT = 60_000

// the Vite environments of the builtin test environments, custom ones are only known in the worker
export const builtinViteEnvironments: Record<string, string> = {
  node: 'ssr',
  'edge-runtime': 'ssr',
  jsdom: 'client',
  'happy-dom': 'client',
}

// the last messages of a worker can arrive one turn of the event loop after its exit
function afterLastMessages(callback: () => void): void {
  setImmediate(() => setImmediate(callback))
}

/** @experimental */
export class PoolRunner {
  /** Exposed to test runner as `VITEST_POOL_ID`. Value is between 1-`maxWorkers`. */
  public poolId: number | undefined = undefined

  public readonly project: TestProject
  public environment: ContextTestEnvironment
  /** The environment whose package is loaded before the worker starts. */
  public preloadedEnvironment: string | undefined

  private _lastTestFiles: string[]
  private _prewarming: Promise<void> | undefined
  private _spawning: Promise<void> | undefined
  private _state: RunnerState = RunnerState.IDLE
  private _operationLock: DeferPromise<void> | null = null
  private _terminatePromise: DeferPromise<void> = createDefer()

  private _eventEmitter: EventEmitter<{
    message: [WorkerResponse]
    error: [Error]
    rpc: [unknown]
  }> = new EventEmitter()

  private _getJsdomCache: PoolOptions['getJsdomCache']
  private _offCancel: (() => void) | undefined
  private _rpc: BirpcReturn<RunnerRPC, RuntimeRPC>

  private _otel: PoolRunnerOTEL | null = null
  private _traces: Traces

  public get isTerminated(): boolean {
    return this._state === RunnerState.STOPPED
  }

  public waitForTerminated(): Promise<void> {
    return this._terminatePromise
  }

  public get isStarted(): boolean {
    return this._state === RunnerState.STARTED
  }

  constructor(
    options: PoolOptions,
    public worker: PoolWorker,
    private _scripts?: WorkerScripts,
  ) {
    this.project = options.project
    this.environment = options.environment
    this._getJsdomCache = options.getJsdomCache

    const vitest = this.project.vitest
    this._lastTestFiles = []
    this._traces = vitest._traces
    if (this._traces.isEnabled()) {
      const { span: workerSpan, context } = this._traces.startContextSpan('vitest.worker')
      this._otel = {
        span: workerSpan,
        workerContext: context,
        files: [],
      }
      this._otel.span.setAttributes({
        'vitest.worker.name': this.worker.name,
        'vitest.project': this.project.name,
        'vitest.environment': this.environment.name,
      })
    }

    this._rpc = createBirpc<RunnerRPC, RuntimeRPC>(
      createMethodsRPC(this.project, {
        collect: options.method === 'collect',
        cacheFs: worker.cacheFs,
        prewarming: () => this._prewarming,
        scripts: this._scripts,
      }),
      {
        eventNames: ['onCancel'],
        post: (request) => {
          if (this._state !== RunnerState.STOPPING && this._state !== RunnerState.STOPPED) {
            this.postMessage(request)
          }
        },
        on: (callback) => this._eventEmitter.on('rpc', callback),
        timeout: -1,
      },
    )
  }

  /**
   * "reconfigure" can only be called if `environment` is different, since different project always
   * requires a new PoolRunner instance.
   */
  public reconfigure(task: PoolTask): void {
    this.environment = task.context.environment
    this._otel?.span.setAttribute('vitest.environment', this.environment.name)
  }

  postMessage(message: WorkerRequest): void {
    // Only send messages when runner is active (not fully stopped)
    // Allow sending during STOPPING state for the 'stop' message itself
    if (this._state !== RunnerState.STOPPED) {
      return this.worker.send(message)
    }
  }

  startTracesSpan(name: string): Span {
    const traces = this._traces
    if (!this._otel) {
      return traces.startSpan(name)
    }
    const { span, context } = traces.startContextSpan(name, this._otel.workerContext)
    this._otel.currentContext = context
    const end = span.end.bind(span)
    span.end = (endTime?: TimeInput) => {
      this._otel!.currentContext = undefined
      return end(endTime)
    }
    return span
  }

  /**
   * Transforms the import graph of the test files while the worker starts.
   * The vm pools do it from the worker.
   */
  prewarm(files: string[]): void {
    const viteEnvironment = builtinViteEnvironments[this.environment.name]
    const environment = viteEnvironment && this.project.vite.environments[viteEnvironment]
    if (
      !environment ||
      (this.worker.name !== 'forks' && this.worker.name !== 'threads') ||
      this.project.config.experimental.viteModuleRunner === false ||
      // a single non-isolated worker receives all test files in one task
      (this.project.config.isolate === false && this.project.config.maxWorkers === 1)
    ) {
      return
    }
    const fetchModule = createModuleFetcher(this.project, this.worker.cacheFs ?? false)
    this._prewarming = prewarmModuleGraph(this.project, environment, files, (url, importer) =>
      fetchModule(url, importer, environment),
    ).catch(() => {})
  }

  request(method: 'run' | 'collect', context: WorkerExecuteContext): void {
    this._lastTestFiles = context.files.map((f) => f.filepath)
    this._otel?.files.push(...this._lastTestFiles)
    return this.postMessage({
      __vitest_worker_request__: true,
      type: method,
      context,
      otelCarrier: this.getOTELCarrier(),
    } satisfies WorkerRequest)
  }

  private getOTELCarrier() {
    const activeContext = this._otel?.currentContext || this._otel?.workerContext
    return activeContext ? this._traces.getContextCarrier(activeContext) : undefined
  }

  /**
   * Starts the process or the thread, `start` prepares it for the test file.
   */
  spawn(options: { preloadEnvironment: boolean } = { preloadEnvironment: true }): Promise<void> {
    this._spawning ??= this.spawnWorker(options.preloadEnvironment)
    return this._spawning
  }

  private async spawnWorker(preloadEnvironment: boolean): Promise<void> {
    await this._traces.$(
      `vitest.${this.worker.name}.start`,
      { context: this._otel?.workerContext },
      () => this.worker.start(),
    )

    // Attach event listeners AFTER starting worker to avoid issues
    // if worker.start() fails
    this.worker.on('error', this.emitWorkerError)
    this.worker.on('exit', this.emitUnexpectedExit)
    this.worker.on('message', this.emitWorkerMessage)

    if (preloadEnvironment && this.canPreloadEnvironment()) {
      this.preloadedEnvironment = this.environment.name
      this.postMessage({
        __vitest_worker_request__: true,
        type: 'preload',
        environment: this.preloadedEnvironment,
        jsdomCache: this.environment.name === 'jsdom' ? this._getJsdomCache?.() : undefined,
      })
    }
  }

  private canPreloadEnvironment(): boolean {
    return (
      (this.worker.name === 'forks' || this.worker.name === 'threads') &&
      canPreloadEnvironment(this.environment.name) &&
      // OpenTelemetry and the module hooks are registered before the environment is loaded
      !this._traces.isEnabled() &&
      !this.project.config.openTelemetry?.enabled &&
      this.project.config.experimental.viteModuleRunner !== false
    )
  }

  async start(options: { workerId: number; memoryLimit?: number | null }): Promise<void> {
    // Wait for any ongoing operation to complete
    if (this._operationLock) {
      await this._operationLock
    }

    if (this._state === RunnerState.STARTED || this._state === RunnerState.STARTING) {
      return
    }

    if (this._state === RunnerState.STOPPED) {
      throw new Error('[vitest-pool-runner]: Cannot start a stopped runner')
    }

    // Create operation lock to prevent concurrent start/stop
    this._operationLock = createDefer()

    let startSpan: Span | undefined
    const startedAt = performance.now()
    try {
      this._state = RunnerState.STARTING
      // every run clears the listeners, and the worker can be spawned before the run
      this._offCancel = this.project.vitest.onCancel((reason) => this._rpc.onCancel(reason))

      await this.spawn()

      startSpan = this.startTracesSpan('vitest.worker.start')
      const startPromise = this.withTimeout(this.waitForStart(), START_TIMEOUT)
      const globalConfig = this.project.vitest.config.openTelemetry
      const projectConfig = this.project.config.openTelemetry

      const tracesEnabled = projectConfig?.enabled ?? globalConfig?.enabled === true
      const tracesSdk = projectConfig?.sdkPath ?? globalConfig?.sdkPath

      this.postMessage({
        type: 'start',
        poolId: this.poolId!,
        workerId: options.workerId,
        __vitest_worker_request__: true,
        options: {
          reportMemory: this.worker.reportMemory ?? false,
          memoryLimit: options.memoryLimit ?? null,
        },
        context: {
          environment: {
            name: this.environment.name,
            options: this.environment.options,
          },
          config: this.project.serializedConfig,
          pool: this.worker.name,
        },
        traces: {
          enabled: tracesEnabled,
          sdkPath: tracesSdk,
          otelCarrier: this.getOTELCarrier(),
        },
      })

      await startPromise

      this._state = RunnerState.STARTED

      // record how long the test file waited for this worker to spawn, load its bundle
      // and set up the environment, so the reporter can surface the cost of `isolate: true`
      const { state } = this.project.vitest
      state.startupTime += performance.now() - startedAt
      state.workersSpawned += 1
    } catch (error: any) {
      this._state = RunnerState.START_FAILURE
      startSpan?.recordException(error)
      throw error
    } finally {
      startSpan?.end()
      this._operationLock.resolve()
      this._operationLock = null
    }
  }

  async stop(options?: StopOptions): Promise<void> {
    // Wait for any ongoing operation to complete
    if (this._operationLock) {
      await this._operationLock
    }

    if (this._state === RunnerState.STOPPED || this._state === RunnerState.STOPPING) {
      return
    }

    this._otel?.span.setAttribute('vitest.worker.files', this._otel.files)

    if (this._state === RunnerState.IDLE && !this._spawning) {
      this._otel?.span.end()
      this._state = RunnerState.STOPPED
      return
    }

    // Create operation lock to prevent concurrent start/stop
    this._operationLock = createDefer()

    try {
      this._state = RunnerState.STOPPING
      // a failed spawn is reported by `start`, the worker still has to be stopped
      await this._spawning?.catch(() => {})

      // Remove exit and error listeners early to avoid "unexpected exit" and
      // channel teardown errors during shutdown
      this.worker.off('exit', this.emitUnexpectedExit)
      this.worker.off('error', this.emitWorkerError)

      const stopSpan = this.startTracesSpan('vitest.worker.stop')
      await this.withTimeout(
        new Promise<void>((resolve) => {
          let isStopped = false
          const onStop = (response: WorkerResponse) => {
            if (response.type === 'stopped') {
              isStopped = true
              if (response.error) {
                stopSpan.recordException(response.error as Error)
                this.project.vitest.state.catchError(response.error, 'Teardown Error')
              }
              this._scripts?.finishWriting(response.writtenScripts)

              resolve()
              this.off('message', onStop)
            }
          }

          // Don't wait for graceful exit's response when force exiting
          if (options?.force) {
            return onStop({ type: 'stopped', __vitest_worker_response__: true })
          }

          this.on('message', onStop)
          // a worker that is killed while it stops never answers
          this.worker.on('exit', (code?: number, signal?: string) => {
            const { message } = this.createExitError(code, signal)
            afterLastMessages(() => {
              if (!isStopped) {
                this.project.vitest.logger.error(`[vitest-pool]: ${message}.`)
              }
              resolve()
            })
          })
          this.postMessage({
            type: 'stop',
            __vitest_worker_request__: true,
            otelCarrier: this.getOTELCarrier(),
            writeScripts: options?.shareScripts ? this._scripts?.startWriting() : undefined,
          })
        }),
        STOP_TIMEOUT,
      )
        .catch((error) => stopSpan.recordException(error))
        .finally(() => stopSpan.end())

      this._eventEmitter.removeAllListeners()
      this._offCancel?.()
      this._rpc.$close(new Error('[vitest-pool-runner]: Pending methods while closing rpc'))

      // Stop the worker process (this sets _fork/_thread to undefined)
      // Worker's event listeners (error, message) are implicitly removed when worker terminates
      await this._traces.$(
        `vitest.${this.worker.name}.stop`,
        { context: this._otel?.workerContext },
        () => this.worker.stop(),
      )
    } finally {
      // the worker can exit before it answers
      this._scripts?.finishWriting([])
      this._state = RunnerState.STOPPED
      this._lastTestFiles = []
      this._operationLock.resolve()
      this._operationLock = null
      this._otel?.span.end()
      this._terminatePromise.resolve()
    }
  }

  on(event: 'message', callback: (message: WorkerResponse) => void): void
  on(event: 'error', callback: (error: Error) => void): void
  on(event: 'message' | 'error', callback: (arg: any) => void): void {
    this._eventEmitter.on(event, callback)
  }

  off(event: 'message', callback: (message: WorkerResponse) => void): void
  off(event: 'error', callback: (error: Error) => void): void
  off(event: 'message' | 'error', callback: (arg: any) => void): void {
    this._eventEmitter.off(event, callback)
  }

  private emitWorkerError = (maybeError: unknown): void => {
    const error = maybeError instanceof Error ? maybeError : new Error(String(maybeError))

    this._eventEmitter.emit('error', error)
  }

  private emitWorkerMessage = (
    response: WorkerResponse | { m: string; __vitest_worker_response__: false },
  ): void => {
    try {
      const message = this.worker.deserialize(response) as WorkerResponse

      if (typeof message === 'object' && message != null && message.__vitest_worker_response__) {
        this._eventEmitter.emit('message', message)
      } else {
        this._eventEmitter.emit('rpc', message)
      }
    } catch (error) {
      this._eventEmitter.emit('error', error as Error)
    }
  }

  private emitUnexpectedExit = (code?: number, signal?: string): void => {
    const error = this.createExitError(code, signal)
    this._state = RunnerState.STOPPED

    this._eventEmitter.emit('error', error)
  }

  private createExitError(code?: number, signal?: string): Error {
    const hasCode = typeof code === 'number'
    const errorDetails =
      hasCode || signal
        ? `with ${hasCode ? `exit code ${code} ` : ''}${signal ? `signal ${signal} ` : ''}`
        : ''
    const testFileDetails = this._lastTestFiles.length
      ? ` while running test file${this._lastTestFiles.length === 1 ? '' : 's'} ${this._lastTestFiles.join(', ')}`
      : ''
    return new Error(
      `Worker exited unexpectedly ${errorDetails}during ${this._state} state${testFileDetails}`,
    )
  }

  private waitForStart() {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.off('message', onStart)
        this.off('error', onError)
      }

      function onStart(message: WorkerResponse) {
        if (message.type === 'started') {
          cleanup()
          if (message.error) {
            reject(message.error)
          } else {
            resolve()
          }
        }
      }

      // The worker can die before it ever reports back (e.g. an invalid
      // `execArgv` makes Node exit immediately). Reject as soon as that
      // happens instead of waiting for the start timeout to elapse.
      function onError(error: Error) {
        cleanup()
        reject(error)
      }

      this.on('message', onStart)
      this.on('error', onError)
    })
  }

  private withTimeout(promise: Promise<unknown>, timeout: number) {
    return new Promise<unknown>((resolve_, reject_) => {
      const timer = setTimeout(
        () => reject(new Error('[vitest-pool-runner]: Timeout waiting for worker to respond')),
        timeout,
      )

      function resolve(value: unknown) {
        clearTimeout(timer)
        resolve_(value)
      }
      function reject(error: Error) {
        clearTimeout(timer)
        reject_(error)
      }

      promise.then(resolve, reject)
    })
  }
}
