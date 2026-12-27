// SPDX-License-Identifier: GPL-3.0-or-later
import { lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** Bytes used by regular files in the adapter's exact persisted dictionary directory. */
export async function directoryBytes(directory) {
  let metadata
  try { metadata = await lstat(directory) } catch (error) {
    if (error.code === 'ENOENT') return 0
    throw error
  }
  if (metadata.isSymbolicLink()) throw new Error('Storage measurement does not follow symbolic links')
  if (metadata.isFile()) return metadata.size
  if (!metadata.isDirectory()) throw new Error('Storage measurement encountered a non-regular file')
  let total = 0
  for (const entry of await readdir(directory)) total += await directoryBytes(join(directory, entry))
  return total
}

/** Read extension-origin quota usage and the separate extension local area. */
export async function readBrowserStorageUsage() {
  if (!navigator.storage || typeof navigator.storage.estimate !== 'function') {
    throw new Error('Browser does not expose extension-origin storage estimates')
  }
  const estimate = await navigator.storage.estimate()
  if (!Number.isSafeInteger(estimate?.usage) || estimate.usage < 0) {
    throw new Error('Browser returned an invalid extension-origin storage estimate')
  }
  const local = globalThis.chrome?.storage?.local
  if (!local || typeof local.getBytesInUse !== 'function') {
    throw new Error('Extension local storage byte accounting is unsupported')
  }
  const extensionLocalBytes = await new Promise((resolve, reject) => {
    local.getBytesInUse(null, bytes => {
      if (chrome.runtime?.lastError) reject(new Error(chrome.runtime.lastError.message))
      else if (!Number.isSafeInteger(bytes) || bytes < 0) reject(new Error('Extension local storage returned an invalid byte count'))
      else resolve(bytes)
    })
  })
  return { originStorageBytes: estimate.usage, extensionLocalBytes }
}

/** Wait for persisted storage counters to stop changing, with an explicit bound. */
export async function waitForStorageQuiescence(read, { pollMs = 250, stablePolls = 4, minimumDurationMs = 0, timeoutMs = 15_000 } = {}) {
  if (!Number.isFinite(minimumDurationMs) || minimumDurationMs < 0 || minimumDurationMs >= timeoutMs) {
    throw new Error('Minimum storage observation duration must be non-negative and shorter than its timeout')
  }
  const started = performance.now()
  const deadline = started + timeoutMs
  const timeoutError = () => new Error(`Persisted storage did not become quiescent within ${timeoutMs} ms`)
  let previous
  let stable = 0
  while (performance.now() < deadline) {
    let timer
    let value
    try {
      value = await Promise.race([
        Promise.resolve().then(read),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(timeoutError()), Math.max(0, deadline - performance.now()))
        }),
      ])
    } finally { clearTimeout(timer) }
    const observedAt = performance.now()
    if (observedAt > deadline) break
    const serialized = JSON.stringify(value)
    stable = serialized === previous ? stable + 1 : 1
    if (stable >= stablePolls && observedAt - started >= minimumDurationMs) {
      return { value, quiescenceMs: observedAt - started, stablePolls: stable }
    }
    previous = serialized
    // Node timers can wake up a fraction of a millisecond early. Evidence
    // records a minimum interval between observations using this same clock.
    const nextPollAt = Math.min(deadline, observedAt + pollMs)
    while (performance.now() < nextPollAt) {
      await delay(Math.ceil(nextPollAt - performance.now()))
    }
  }
  throw timeoutError()
}

export function storageMeasurement({ adapter, baseline, final, quiescenceMs, stablePolls }) {
  const expectedKeys = adapter === 'native-dictionary-files'
    ? ['dictionaryFilesBytes'] : ['extensionLocalBytes', 'originStorageBytes']
  if (!Array.isArray(expectedKeys) || !isDeepEqualKeys(baseline, expectedKeys) || !isDeepEqualKeys(final, expectedKeys)
    || [...Object.values(baseline), ...Object.values(final)].some(value => !Number.isSafeInteger(value) || value < 0)) {
    throw new Error('Storage accounting components do not match the adapter')
  }
  if (adapter === 'native-dictionary-files' && final.dictionaryFilesBytes <= baseline.dictionaryFilesBytes) {
    throw new Error('Native dictionary storage did not grow')
  }
  if (adapter !== 'native-dictionary-files' && final.originStorageBytes <= baseline.originStorageBytes) {
    throw new Error('Extension-origin dictionary storage did not grow')
  }
  const baselineBytes = Object.values(baseline).reduce((sum, value) => sum + value, 0)
  const finalBytes = Object.values(final).reduce((sum, value) => sum + value, 0)
  const deltaBytes = finalBytes - baselineBytes
  if (!Number.isSafeInteger(deltaBytes) || deltaBytes <= 0) {
    throw new Error('Persisted storage growth must be a positive, measured byte count')
  }
  return {
    status: 'measured', method: 'targeted-persistent-bytes-v1', adapter,
    baselineBytes, finalBytes, deltaBytes, quiescenceMs, stablePolls,
    components: { baseline, final },
  }
}

function isDeepEqualKeys(value, expected) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort())
}

export function diagnosticStorageObservation({ adapter, baseline, final, quiescenceMs, stablePolls }) {
  const baselineBytes = Object.values(baseline).reduce((sum, value) => sum + value, 0)
  const finalBytes = Object.values(final).reduce((sum, value) => sum + value, 0)
  if (!Number.isSafeInteger(baselineBytes) || baselineBytes < 0 || !Number.isSafeInteger(finalBytes) || finalBytes < 0) {
    throw new Error('Diagnostic storage observations must be finite byte counts')
  }
  return { status: 'diagnostic-only', adapter, baselineBytes, finalBytes, deltaBytes: finalBytes - baselineBytes,
    quiescenceMs, stablePolls, components: { baseline, final } }
}

export function unavailableStorageMeasurement(adapter, reason, diagnostic) {
  if (!['background-optimization-completion-unobservable', 'adapter-storage-api-unavailable',
    'storage-quiescence-unavailable', 'native-dictionary-bytes-unavailable'].includes(reason)) {
    throw new Error('Storage measurement has an unknown unavailable reason')
  }
  return { status: 'unavailable', method: 'targeted-persistent-bytes-v1', adapter, reason,
    ...(diagnostic ? { diagnostic } : {}) }
}
