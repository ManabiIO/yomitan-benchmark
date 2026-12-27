import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireSuiteLock } from '../bench/lock.mjs'

test('checkouts sharing a cache cannot replace packages used by another run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'benchmark-lock-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [first, second, shared] = ['first', 'second', 'cache'].map(name => join(root, name))
  await Promise.all([first, second].map(dir => mkdir(dir)))
  const release = await acquireSuiteLock(first, shared)
  try {
    await assert.rejects(acquireSuiteLock(second, shared), /Another benchmark owns/)
    await assert.rejects(acquireSuiteLock(first, join(root, 'separate')), /Another benchmark owns/)
  } finally {
    release()
  }
  const releaseSecond = await acquireSuiteLock(second, shared)
  releaseSecond()
})
