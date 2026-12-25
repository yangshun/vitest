import type { InspectorNotification } from 'node:inspector'
import { version as viteVersion } from 'vite'
import { expect, test } from 'vitest'
import WebSocket from 'ws'
import { runVitestCli, useTmpFS } from '../../test-utils'

type Message = Partial<InspectorNotification<any>>

test('--inspect-brk stops at test file', async () => {
  const { vitest, waitForClose } = await runVitestCli(
    '--root',
    'fixtures/inspect',
    '--inspect-brk',
    '9232',
    '--no-file-parallelism',
  )

  await vitest.waitForStderr('Debugger listening on ')
  const url = vitest.stderr.split('\n')[0].replace('Debugger listening on ', '')

  const { receive, send } = await createChannel(url)

  send({ method: 'Debugger.enable' })
  send({ method: 'Runtime.enable' })
  await receive('Runtime.executionContextCreated')

  const paused = receive('Debugger.paused')
  send({ method: 'Runtime.runIfWaitingForDebugger' })

  const { params } = await paused
  const scriptId = params.callFrames[0].functionLocation.scriptId

  // Verify that debugger paused on test file
  const response = receive()
  send({ method: 'Debugger.getScriptSource', params: { scriptId } })
  const { result } = (await response) as any

  if (viteVersion[0] >= '6') {
    // vite ssr transform wraps import by
    //   (0, __vite_ssr_import_0__.test)(...)
    expect(result.scriptSource).toContain('test)("sum", () => {')
    expect(result.scriptSource).toContain('expect)(1 + 1).toBe(2)')
  } else {
    expect(result.scriptSource).toContain('test("sum", () => {')
    expect(result.scriptSource).toContain('expect(1 + 1).toBe(2)')
  }
  // the debugger maps the compiled script with its source map comment
  expect(result.scriptSource).toMatch(/\n\/\/# sourceMappingURL=data:application\/json;base64,/)

  send({ method: 'Debugger.resume' })

  await vitest.waitForStdout('Test Files  1 passed (1)')
  await waitForClose()
}, 5_000)

test('a debugger of the main process can use `require` in worker threads', async () => {
  const { root } = useTmpFS({
    'paused.js': 'debugger',
    'basic.test.js': /* js */ `
      import { Session } from 'node:inspector'
      import { expect, test } from 'vitest'

      test('evaluates in a paused module', async () => {
        const session = new Session()
        session.connect()
        session.post('Debugger.enable')
        let type
        session.on('Debugger.paused', ({ params }) => {
          const { callFrameId } = params.callFrames[0]
          const expression = 'typeof require'
          session.post('Debugger.evaluateOnCallFrame', { callFrameId, expression }, (_, response) => {
            type = response.result.value
          })
        })
        await import('./paused.js')
        session.disconnect()
        expect(type).toBe('function')
      })
    `,
    'vitest.config.js': { test: { pool: 'threads' } },
  })
  const { stdout, exitCode } = await runVitestCli(
    { nodeOptions: { cwd: root, env: { NODE_OPTIONS: '--inspect=0' } } },
    'run',
  )
  expect(stdout).toContain('Tests  1 passed (1)')
  expect(exitCode).toBe(0)
})

async function createChannel(url: string) {
  const ws = new WebSocket(url, { allowSynchronousEvents: false })

  let id = 1
  let receiver = defer()

  ws.onerror = receiver.reject
  ws.onmessage = (message) => {
    const response = JSON.parse(message.data.toString())
    receiver.resolve(response)
  }

  async function receive(filter?: string) {
    const message = await receiver.promise
    receiver = defer()

    if (filter && message.method !== filter) {
      return receive(filter)
    }

    return message
  }

  function send(message: Message) {
    ws.send(JSON.stringify({ ...message, id: id++ }))
  }

  await new Promise((r) => ws.on('open', r))

  return { receive, send }
}

function defer(): {
  promise: Promise<Message>
  resolve: (response: Message) => void
  reject: (error: unknown) => void
} {
  const pr = {} as ReturnType<typeof defer>

  pr.promise = new Promise((resolve, reject) => {
    pr.resolve = resolve
    pr.reject = reject
  })

  return pr
}
