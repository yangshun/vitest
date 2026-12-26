import type { SerializedError } from '@vitest/utils'
import type { Writable } from 'node:stream'
import type { Test } from '../../runtime/runner/types'
import type { UserConsoleLog } from '../../types/general'
import type { Vitest } from '../core'
import type { TestSpecification } from '../test-specification'
import type { Reporter, TestRunEndReason } from '../types/reporter'
import type { TestCase, TestModule } from './reported-tasks'
import c from 'tinyrainbow'
import { BaseReporter } from './base'
import { WindowRenderer } from './renderers/windowedRenderer'

interface Icon {
  char: string
  color: (char: string) => string
}

// a reporter with one of these can print something between two dots
const testEvents = [
  'onTaskUpdate',
  'onTestModuleQueued',
  'onTestModuleCollected',
  'onTestModuleStart',
  'onTestModuleEnd',
  'onTestSuiteReady',
  'onTestSuiteResult',
  'onTestCaseReady',
  'onTestCaseResult',
  'onTestCaseShrink',
  'onHookStart',
  'onHookEnd',
] satisfies (keyof Reporter)[]

type TestCaseState = ReturnType<TestCase['result']>['state']

export class DotReporter extends BaseReporter {
  private renderer?: WindowRenderer
  private tests = new Map<Test['id'], TestCaseState>()
  private finishedTests = new Set<TestCase['id']>()
  // finished tests that are not printed yet, used only on non-TTY
  private pendingStates: TestCaseState[] = []
  private canDelayDots = false

  onInit(ctx: Vitest): void {
    super.onInit(ctx)

    if (this.isTTY) {
      this.renderer = new WindowRenderer({
        logger: ctx.logger,
        getWindow: () => this.createSummary(),
      })

      this.ctx.onClose(() => this.renderer?.stop())
    }
  }

  // Ignore default logging of base reporter
  printTestModule(): void {}

  onTestRunStart(_specifications: ReadonlyArray<TestSpecification>): void {
    super.onTestRunStart(_specifications)

    this.canDelayDots = this.ctx.reporters.every(
      (reporter) => reporter === this || !testEvents.some((event) => reporter[event]),
    )
    this.renderer?.start()
  }

  onWatcherRerun(files: string[], trigger?: string): void {
    this.tests.clear()
    this.renderer?.start()
    super.onWatcherRerun(files, trigger)
  }

  onTestRunEnd(
    testModules: ReadonlyArray<TestModule>,
    unhandledErrors: ReadonlyArray<SerializedError>,
    reason: TestRunEndReason,
  ): void {
    if (this.isTTY) {
      const finalLog = formatTests(Array.from(this.tests.values()))
      this.ctx.logger.log(finalLog)
    } else {
      this.printPendingDots()
      this.ctx.logger.log()
    }

    this.tests.clear()
    this.renderer?.finish()

    super.onTestRunEnd(testModules, unhandledErrors, reason)
  }

  onUserConsoleLog(log: UserConsoleLog, taskState?: TestCaseState): void {
    this.printPendingDots()
    super.onUserConsoleLog(log, taskState)
  }

  onTestModuleCollected(module: TestModule): void {
    if (!this.isTTY) {
      return
    }
    for (const test of module.children.allTests()) {
      // Dot reporter marks pending tests as running
      this.onTestCaseReady(test)
    }
  }

  onTestCaseReady(test: TestCase): void {
    if (!this.isTTY || this.finishedTests.has(test.id)) {
      return
    }
    this.tests.set(test.id, test.result().state || 'run')
    this.renderer?.schedule()
  }

  onTestCaseResult(test: TestCase): void {
    const result = test.result().state

    // On non-TTY the finished tests are printed immediately
    if (!this.isTTY && result !== 'pending') {
      this.pendingStates.push(result)
      if (!this.canDelayDots) {
        this.printPendingDots()
      } else if (this.pendingStates.length === 1) {
        // the tests of a single update are reported synchronously, so they are printed together
        queueMicrotask(() => this.printPendingDots())
      }
    }

    super.onTestCaseResult(test)

    if (!this.isTTY) {
      return
    }

    this.finishedTests.add(test.id)
    this.tests.set(test.id, result || 'skipped')
    this.renderer?.schedule()
  }

  onTestModuleEnd(testModule: TestModule): void {
    super.onTestModuleEnd(testModule)

    if (!this.isTTY) {
      return
    }

    const columns = this.ctx.logger.getColumns()

    if (this.tests.size < columns) {
      return
    }

    const finishedTests = Array.from(this.tests).filter((entry) => entry[1] !== 'pending')

    if (finishedTests.length < columns) {
      return
    }

    // Remove finished tests from state and render them in static output
    const states: TestCaseState[] = []
    let count = 0

    for (const [id, state] of finishedTests) {
      if (count++ >= columns) {
        break
      }

      this.tests.delete(id)
      states.push(state)
    }

    this.ctx.logger.log(formatTests(states))
    this.renderer?.schedule()
  }

  private printPendingDots() {
    if (this.pendingStates.length) {
      ;(this.ctx.logger.outputStream as Writable).write(formatTests(this.pendingStates))
      this.pendingStates = []
    }
  }

  private createSummary() {
    return [formatTests(Array.from(this.tests.values())), '']
  }
}

// These are compared with reference equality in formatTests
const pass: Icon = { char: '·', color: c.green }
const fail: Icon = { char: 'x', color: c.red }
const pending: Icon = { char: '*', color: c.yellow }
const skip: Icon = { char: '-', color: (char: string) => c.dim(c.gray(char)) }

function getIcon(state: TestCaseState): Icon {
  switch (state) {
    case 'passed':
      return pass
    case 'failed':
      return fail
    case 'skipped':
      return skip
    default:
      return pending
  }
}

/**
 * Format test states into string while keeping ANSI escapes at minimal.
 * Sibling icons with same color are merged into a single c.color() call.
 */
function formatTests(states: TestCaseState[]): string {
  let currentIcon = pending
  let count = 0
  let output = ''

  for (const state of states) {
    const icon = getIcon(state)

    if (currentIcon === icon) {
      count++
      continue
    }

    output += currentIcon.color(currentIcon.char.repeat(count))

    // Start tracking new group
    count = 1
    currentIcon = icon
  }

  output += currentIcon.color(currentIcon.char.repeat(count))

  return output
}
