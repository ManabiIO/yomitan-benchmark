import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import test from 'node:test'
import { directoryBytes, storageMeasurement, waitForStorageQuiescence } from '../bench/adapters/storage.mjs'

test('storage counts files within the targeted directory and settles on stable values', async () => {
  const target = fileURLToPath(new URL('../native', import.meta.url))
  const expected = (await Promise.all(['CMakeLists.txt', 'hoshi-import.cpp'].map(name => stat(path.join(target, name)))))
    .reduce((sum, file) => sum + file.size, 0)
  assert.equal(await directoryBytes(target), expected)
  assert.equal(await directoryBytes(path.join(target, 'missing-dictionary')), 0)

  const settled = await waitForStorageQuiescence(async () => ({ dictionaryFilesBytes: await directoryBytes(target) }), {
    pollMs: 1, stablePolls: 3, timeoutMs: 1000,
  })
  assert.deepEqual(settled.value, { dictionaryFilesBytes: expected })
  assert.equal(settled.stablePolls, 3)
  const sample = storageMeasurement({ adapter: 'native-dictionary-files', baseline: { dictionaryFilesBytes: 0 },
    final: settled.value, quiescenceMs: settled.quiescenceMs, stablePolls: settled.stablePolls })
  assert.equal(sample.deltaBytes, expected)
})

test('storage accounting rejects unsupported and non-growing measurements instead of writing zero', () => {
  assert.throws(() => storageMeasurement({ adapter: 'unsupported', baseline: {}, final: {}, quiescenceMs: 1, stablePolls: 4 }), /components do not match/)
  assert.throws(() => storageMeasurement({ adapter: 'chromium-extension-origin',
    baseline: { extensionLocalBytes: 0, originStorageBytes: 100 },
    final: { extensionLocalBytes: 20, originStorageBytes: 100 }, quiescenceMs: 1, stablePolls: 4 }), /origin dictionary storage did not grow/)
})

test('storage quiescence has a bounded failure when counters keep changing', async () => {
  let value = 0
  await assert.rejects(waitForStorageQuiescence(async () => ({ bytes: value++ }), {
    pollMs: 1, stablePolls: 2, timeoutMs: 4,
  }), /did not become quiescent within 4 ms/)
})

test('storage observation honors its minimum live window after counters stabilize', async () => {
  const settled = await waitForStorageQuiescence(async () => ({ bytes: 1 }), {
    pollMs: 2, stablePolls: 3, minimumDurationMs: 35, timeoutMs: 500,
  })
  assert.ok(settled.quiescenceMs >= 35)
  assert.ok(settled.stablePolls >= 3)
})

test('storage settling enforces the deadline even if a counter never replies', async () => {
  await assert.rejects(waitForStorageQuiescence(() => new Promise(() => {}), {
    timeoutMs: 20,
  }), /did not become quiescent within 20 ms/)
})
