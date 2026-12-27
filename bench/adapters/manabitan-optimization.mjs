// SPDX-License-Identifier: GPL-3.0-or-later
import { setTimeout as delay } from 'node:timers/promises'
import { isSettledManabitanReceipt, matchesManabitanMaintenanceJob } from '../../lib/manabitan-maintenance.mjs'

/**
 * Run the existing untimed definition check and report whether this production
 * build provides sufficient evidence for settled storage measurement.
 */
export function installManabitanOptimizationWaiter(revision) {
  const optimizationUnavailableReason = revision === '67d2f09380ba42b75d699249bdacda90766807b8'
    ? 'Manabitan production does not expose completion and outcome for queued lookup warming and refresh retries.'
    : 'Manabitan post-import optimization completion has not been verified for this source revision.'
  globalThis.__yomitanBenchmarkWaitForManabitanOptimization = async (send, params) => {
    // waitForLookupWarm also returns after a soft timeout or a swallowed
    // optimization error. Use the normal lookup to verify dictionary content.
    const result = await send('termsFind', params)
    return { result, optimizationUnavailableReason }
  }
}

/** A status read from the real settings page. It must never invoke another lookup. */
export function readManabitanMaintenance(params) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ action: 'getDictionaryMaintenanceStatus', params }, response => {
      if (chrome.runtime.lastError || !response || response.error) reject(new Error('Maintenance status unavailable'))
      else resolve(response.result)
    })
  })
}

const observablePhases = new Set(['discover', 'sample', 'train', 'recompress', 'reclaim', 'completed', 'no-gain'])

/** Observe one generation until its maintenance and its persistent counters are both quiet. */
export async function observeManabitanStorage({ readStatus, settleBytes, dictionaryTitle, generationId,
  timeoutMs = 300_000, pollMs = 1000, now = () => performance.now() }) {
  if (typeof generationId !== 'string' || !generationId.length) throw new Error('Missing imported generation')
  const started = now()
  let deadline = started + timeoutMs
  const hardDeadline = started + 3 * timeoutMs
  let highestCheckpoint = null
  let lastStatus
  function observationTimeout() {
    if (!lastStatus) return new Error('Maintenance observation timed out before receiving a status')
    const { phase, indexReady, workerPending, backendPending } = lastStatus
    return new Error(`Maintenance observation timed out (phase=${phase}, indexReady=${indexReady}, workerPending=${workerPending}, backendPending=${backendPending}, highestCheckpoint=${highestCheckpoint})`)
  }
  async function bounded(operation) {
    const remaining = deadline - now()
    if (remaining <= 0) throw observationTimeout()
    let timer
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => { timer = setTimeout(() => reject(observationTimeout()), remaining) }),
      ])
    } finally { clearTimeout(timer) }
  }
  async function receipt() {
    const status = await bounded(readStatus)
    lastStatus = status
    if (now() >= deadline) throw observationTimeout()
    if (status?.generationId != null && status.generationId !== generationId) throw new Error('Imported generation changed')
    if (status?.phase === 'failed' || status?.lookupWarmError != null) throw new Error('Dictionary maintenance failed')
    const checkpoint = status?.checkpointVersion
    if (matchesManabitanMaintenanceJob(status, dictionaryTitle, generationId) &&
      observablePhases.has(status.phase) && Number.isSafeInteger(checkpoint) && checkpoint >= 0 &&
      (highestCheckpoint === null || checkpoint > highestCheckpoint)) {
      if (highestCheckpoint !== null) {
        deadline = Math.min(hardDeadline, now() + timeoutMs)
      }
      highestCheckpoint = checkpoint
    }
    return status
  }

  while (now() < deadline) {
    const before = await receipt()
    if (isSettledManabitanReceipt(before, dictionaryTitle, generationId)) {
      const counters = await bounded(settleBytes)
      const after = await receipt()
      if (isSettledManabitanReceipt(after, dictionaryTitle, generationId) && before.phase === after.phase) {
        return { ...counters, receipt: after }
      }
    }
    await delay(Math.min(pollMs, Math.max(0, deadline - now())))
  }
  throw observationTimeout()
}
