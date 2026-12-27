// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { downloadLockedArchive } from '../scripts/install-firefox.mjs'

const bytes = Buffer.from('Archive integrity fixture; never extracted or benchmarked.')
const artifact = { url: 'https://example.invalid/runtime.tar.xz', sha256: createHash('sha256').update(bytes).digest('hex') }
const fetch = async () => new Response(bytes)

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'benchmark-runtime-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('runtime download preserves exact pinned bytes before extraction', async t => {
  const root = await directory(t)
  const file = join(root, 'runtime')
  assert.equal(await downloadLockedArchive(artifact, file, { fetch, maxBytes: bytes.length }), bytes.length)
  assert.deepEqual(await readFile(file), bytes)
})

test('corrupt, oversized and interrupted runtime downloads leave no executable input', async t => {
  const root = await directory(t)
  for (const options of [
    { fetch: async () => new Response(Buffer.from('corrupted archive')) },
    { fetch, maxBytes: bytes.length - 1 },
    { fetch: async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('Download interrupted')) } })) },
  ]) {
    await assert.rejects(downloadLockedArchive(artifact, join(root, 'runtime'), options))
    assert.deepEqual(await readdir(root), [])
  }
})

test('runtime setup refuses to overwrite or remove an existing destination', async t => {
  const root = await directory(t)
  const file = join(root, 'runtime')
  await writeFile(file, 'Keep existing file')
  await assert.rejects(downloadLockedArchive(artifact, file, { fetch }), /EEXIST/)
  assert.equal(await readFile(file, 'utf8'), 'Keep existing file')
})

test('invalid locks and HTTP errors cannot create an archive', async t => {
  const root = await directory(t)
  const file = join(root, 'runtime')
  await assert.rejects(downloadLockedArchive({ ...artifact, sha256: 'invalid' }, file, { fetch }), /lock/)
  await assert.rejects(downloadLockedArchive({ ...artifact, url: 'http://example.invalid' }, file, { fetch }), /lock/)
  await assert.rejects(downloadLockedArchive(artifact, file, { fetch: async () => new Response('not found', { status: 404 }) }), /HTTP 404/)
  assert.deepEqual(await readdir(root), [])
})
