import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'
import { CacheWriter } from '../../../packages/vitest/src/node/cache/cacheWriter'
import { splitCachedModule } from '../../../packages/vitest/src/utils/moduleSourceMap'

test('writes modules from the main thread and from the thread', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vitest-cache-writer-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const mainThreadPaths: string[] = []
  const writer = new CacheWriter(async (path, content) => {
    mainThreadPaths.push(path)
    writeFileSync(path, content)
  })
  const write = (path: string, index: number) =>
    writer.write({
      path,
      code: `export const name = 'ünicode ${index}'`,
      sourceMap: index % 2 ? `{"version":3,"index":${index}}` : undefined,
      meta: JSON.stringify({ id: `module ${index} 🚀` }),
    })

  const paths = Array.from({ length: 200 }, (_, index) => join(directory, `module-${index}`))
  const missing = join(directory, 'missing', 'module')
  const results = await Promise.allSettled([...paths.map(write), write(missing, 0)])

  expect(mainThreadPaths.length).toBeLessThan(paths.length)
  const failed = results.pop() as PromiseRejectedResult
  expect(failed.status).toBe('rejected')
  expect(failed.reason.message).toMatch('ENOENT')
  expect(results.every((result) => result.status === 'fulfilled')).toBe(true)
  expect(readdirSync(directory).sort()).toEqual(paths.map((_, i) => `module-${i}`).sort())
  paths.forEach((path, index) => {
    const { code, sourceMap, meta } = splitCachedModule(readFileSync(path, 'utf-8'))
    expect(code).toBe(`export const name = 'ünicode ${index}'`)
    expect(sourceMap).toBe(index % 2 ? `{"version":3,"index":${index}}` : undefined)
    expect(JSON.parse(Buffer.from(meta!, 'base64').toString())).toEqual({
      id: `module ${index} 🚀`,
    })
  })

  // the thread stops when it is idle and starts again for the next big batch
  await new Promise((resolve) => setTimeout(resolve, 700))
  await Promise.all(paths.map((path, index) => write(path, index + 1)))
  expect(splitCachedModule(readFileSync(paths[199], 'utf-8')).code).toBe(
    `export const name = 'ünicode 200'`,
  )
})
