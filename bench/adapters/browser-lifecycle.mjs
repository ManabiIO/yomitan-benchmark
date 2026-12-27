// SPDX-License-Identifier: GPL-3.0-or-later
const CLEANUP_TIMEOUT = 30_000
export const BROWSER_SHUTDOWN_TIMEOUT_MS = 120_000

/** A failed shutdown must abort the suite, never overlap the next engine. */
export async function closeBrowserContext(context, { projectId, timeoutMs = CLEANUP_TIMEOUT } = {}) {
  let timer
  try {
    await Promise.race([
      Promise.resolve().then(() => context.close()),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Shutdown exceeded ${timeoutMs / 1000}s`)), timeoutMs)
      }),
    ])
  } catch (cause) {
    // Firefox exposes its own driver/process cleanup. This is best effort;
    // uncertain shutdown is fatal even when the fallback successfully returns.
    if (context.forceClose) {
      let forceTimer
      try {
        await Promise.race([
          Promise.resolve().then(() => context.forceClose()),
          new Promise((_, reject) => { forceTimer = setTimeout(() => reject(new Error('Forced shutdown timed out')), 5000) }),
        ])
      } catch { /* Preserve the original shutdown failure. */ }
      finally { clearTimeout(forceTimer) }
    }
    const reason = cause instanceof Error ? cause.message : String(cause)
    throw Object.assign(new Error(`${projectId ?? 'Browser'}: browser cleanup failed (${reason})`, { cause }), { fatal: true })
  } finally { clearTimeout(timer) }
}

/** Bound browser operations and finish bounded cleanup before reporting timeout. */
export async function withVerificationDeadline(operation, { projectId, phase, timeoutMs = 120_000, cleanupTimeoutMs = CLEANUP_TIMEOUT, onTimeout }) {
  let timer
  let timedOut = false
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error(`${projectId}: ${phase} exceeded ${timeoutMs / 1000}s`))
        }, timeoutMs)
      }),
    ])
  } catch (cause) {
    if (timedOut) {
      await closeBrowserContext({ close: onTimeout }, { projectId, timeoutMs: cleanupTimeoutMs })
      throw cause
    }
    throw Object.assign(new Error(`${projectId}: ${phase}: ${cause.message}`, { cause }), { fatal: cause.fatal === true })
  } finally { clearTimeout(timer) }
}
