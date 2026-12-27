import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { rmSync } from 'node:fs'
import { join } from 'node:path'

const controller = new AbortController()
export const suiteAbortSignal = controller.signal

export function assertSuiteActive() {
  suiteAbortSignal.throwIfAborted()
}

/** Hold both directories until cached packages and profiles are no longer in use. */
export async function acquireSuiteLock(root, cacheRoot = root) {
  await mkdir(cacheRoot, { recursive: true })
  const directories = new Set(await Promise.all([realpath(root), realpath(cacheRoot)]))
  const locks = []
  const release = () => {
    while (locks.length) rmSync(locks.pop(), { recursive: true, force: true })
  }
  const owner = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })
  try {
    for (const directory of directories) {
      const lock = join(directory, '.benchmark.lock')
      try {
        await mkdir(lock)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        throw new Error(`Another benchmark owns ${lock}. Check its owner before removing a stale lock.`)
      }
      locks.push(lock)
      await writeFile(join(lock, 'owner.json'), owner, { flag: 'wx' })
    }
  } catch (error) {
    release()
    throw error
  }
  let forced = false
  const interrupt = code => {
    if (controller.signal.aborted) return
    process.exitCode = code
    controller.abort(Object.assign(new Error('Benchmark interrupted'), { fatal: true }))
    // If bounded adapter cleanup cannot finish, keep the ownership record for recovery.
    setTimeout(() => {
      forced = true
      process.exit(code)
    }, 60_000).unref()
  }
  const onInterrupt = () => interrupt(130)
  const onTerminate = () => interrupt(143)
  const onExit = () => { if (!forced) release() }
  process.once('SIGINT', onInterrupt)
  process.once('SIGTERM', onTerminate)
  process.once('exit', onExit)
  return () => {
    process.removeListener('SIGINT', onInterrupt)
    process.removeListener('SIGTERM', onTerminate)
    process.removeListener('exit', onExit)
    release()
  }
}
