import { mkdirSync, readdirSync } from 'node:fs'
import { join } from 'pathe'
import { expect, test } from 'vitest'
import { runVitestCli, useTmpFS } from '#test-utils'

// Windows has no SIGINT that a process can send
test.skipIf(process.platform === 'win32').for(['forks', 'threads'])(
  'temporary files are removed when a run with %s is interrupted',
  async (pool) => {
    const testFile = /* js */ `
      import { readdirSync } from 'node:fs'
      import { expect, inject, test } from 'vitest'

      test('passes', () => {})

      // no other worker starts while the last file is running
      test.runIf(process.env.VITEST_WORKER_ID === '3')('interrupts the run', async () => {
        expect(readdirSync(${JSON.stringify(pool)} === 'forks' ? inject('tmp') : '.')).not.toEqual([])
        // as Ctrl+C in the terminal
        process.kill(inject('pid'), 'SIGINT')
        await new Promise(() => {})
      })
    `
    const { root } = useTmpFS({
      '1.test.js': testFile,
      '2.test.js': testFile,
      '3.test.js': testFile,
      'vitest.config.js': `
        export default {
          test: {
            pool: ${JSON.stringify(pool)},
            fsModuleCache: false,
            provide: { pid: process.pid, tmp: process.env.TMPDIR },
          },
        }
      `,
    })
    const tmp = join(root, 'tmp')
    mkdirSync(tmp)

    const { exitCode } = await runVitestCli(
      { nodeOptions: { cwd: root, env: { TMPDIR: tmp } } },
      'run',
    )

    expect(exitCode).toBe(130)
    // the command line keeps its own compile cache
    expect(readdirSync(tmp).filter((name) => name !== 'node-compile-cache')).toEqual([])
  },
)
