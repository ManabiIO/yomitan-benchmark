// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdir, readdir } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { suiteAbortSignal, assertSuiteActive } from '../lock.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { getDatasetProbe } from '../dataset.mjs'
import { diagnosticStorageObservation, readBrowserStorageUsage, storageMeasurement, unavailableStorageMeasurement, waitForStorageQuiescence } from './storage.mjs'
import { installManabitanOptimizationWaiter, observeManabitanStorage, readManabitanMaintenance } from './manabitan-optimization.mjs'
import { maintenanceReceiptRevisions } from '../../lib/manabitan-maintenance.mjs'
import { BROWSER_SHUTDOWN_TIMEOUT_MS, closeBrowserContext, withVerificationDeadline } from './browser-lifecycle.mjs'
import { installDefinitionValidator } from '../definition-fingerprint.mjs'
export { BROWSER_SHUTDOWN_TIMEOUT_MS, closeBrowserContext, withVerificationDeadline } from './browser-lifecycle.mjs'
export { installDefinitionValidator } from '../definition-fingerprint.mjs'

const IMPORT_TIMEOUT = 15 * 60_000
const STARTUP_TIMEOUT = 90_000
const VERIFICATION_TIMEOUT = 120_000
const LOOKUP_TIMEOUT = 120_000

function getArchiveFingerprint(dataset, projectId, expression) {
  const variants = dataset.definitionFingerprints?.[expression]
  const variant = projectId === 'hachidori' ? 'raw' : projectId === 'manabitan' ? 'noMetadata' : 'resolved'
  return variants?.[variant]
}

/**
 * Runs entirely in the settings page. The import-ready observer starts the first
 * production data lookup itself; no driver round trip or verification can warm
 * the dictionary between the two endpoints. All three durations share one clock.
 */
export function observeImportLifecycle({ fileSelector, controlSelector, timeoutMs, lookupTimeoutMs, lookup }) {
  const input = document.querySelector(fileSelector)
  const control = document.querySelector(controlSelector)
  if (!(input instanceof HTMLInputElement) || input.disabled || !control || control.disabled) {
    throw new Error('Import controls are unavailable')
  }
  if (!['yomitan', 'manabitan', 'owotan', 'hachidori'].includes(lookup?.projectId)
    || !lookup.term || !lookup.expectedExpression || !lookup.title
    || (lookup.projectId !== 'hachidori' && !Number.isInteger(lookup.optionsContext?.index))) {
    throw new Error('First lookup needs a project, term, dictionary title and preloaded profile context')
  }
  if (typeof globalThis.__yomitanBenchmarkDefinitionEvidence !== 'function') throw new Error('Definition validator is unavailable')
  const observation = { startedAt: null, endedAt: null, lookupEndedAt: null, busyObserved: false }
  let settle
  const promise = new Promise(resolve => { settle = resolve })
  globalThis.__yomitanBenchmark = { observation, promise }
  let timer
  let lookupTimer
  let settled = false
  const complete = (error, firstLookup = null) => {
    if (settled) return
    settled = true
    clearTimeout(lookupTimer)
    settle({
      ...observation,
      error,
      firstLookup,
      durationMs: observation.startedAt === null ? null : observation.endedAt - observation.startedAt,
      firstLookupMs: observation.lookupEndedAt === null ? null : observation.lookupEndedAt - observation.endedAt,
      importAndFirstLookupMs: observation.lookupEndedAt === null ? null : observation.lookupEndedAt - observation.startedAt,
    })
  }
  const checkLookup = response => globalThis.__yomitanBenchmarkDefinitionEvidence(response, lookup)
  const startLookup = () => {
    lookupTimer = setTimeout(() => complete(`First lookup did not complete within ${lookupTimeoutMs / 1000}s`), lookupTimeoutMs)
    const request = lookup.projectId === 'hachidori'
      ? { target: 'hoshidicts-offscreen', type: 'hd_lookup', requestId: 'benchmark-first-lookup', text: lookup.term }
      : {
          action: 'termsFind',
          params: { text: lookup.term, details: {}, optionsContext: lookup.optionsContext },
          ...(lookup.traceId ? { __benchmarkFirstLookupTraceId: lookup.traceId } : {}),
        }
    try {
      // Default production lookup options. Callback entry is the data-ready
      // endpoint and includes worker startup, deferred indexing and IPC.
      chrome.runtime.sendMessage(request, async response => {
        if (settled) return
        observation.lookupEndedAt = performance.now()
        clearTimeout(lookupTimer)
        try {
          if (chrome.runtime.lastError) throw new Error(chrome.runtime.lastError.message)
          const firstLookup = await checkLookup(response)
          if (lookup.traceId && lookup.projectId === 'manabitan') {
            firstLookup.trace = response?.result?.__benchmarkLookupTrace ?? null
          }
          complete(null, firstLookup)
        } catch (error) { complete(`First lookup failed: ${error.message}`) }
      })
    } catch (error) { complete(`First lookup failed: ${error.message}`) }
  }
  const finish = error => {
    if (observation.endedAt !== null) return
    observation.endedAt = performance.now()
    observer.disconnect()
    clearTimeout(timer)
    document.removeEventListener('change', start, true)
    if (error) complete(error)
    else startLookup()
  }
  const observer = new MutationObserver(records => {
    if (observation.startedAt === null) return
    // oldValue captures an add/remove pair even if both occur in one task.
    if (control.disabled || records.some(record => record.oldValue !== null)) observation.busyObserved = true
    if (observation.busyObserved && !control.disabled) finish(null)
  })
  const start = event => {
    if (event.target !== input || observation.startedAt !== null) return
    observation.startedAt = performance.now()
    // A busy/idle transition queued before this change belongs to earlier UI work.
    observer.takeRecords()
    if (input.disabled || control.disabled) {
      finish('Import controls became unavailable before the file change')
      return
    }
    timer = setTimeout(() => finish(`Import did not complete within ${timeoutMs / 1000}s`), timeoutMs)
  }
  observer.observe(control, { attributes: true, attributeFilter: ['disabled'], attributeOldValue: true })
  document.addEventListener('change', start, true)
}

/** Observe the production input handler, then restore EventTarget before timing. */
export function observeHachidoriInputReadiness() {
  const original = EventTarget.prototype.addEventListener
  globalThis.__yomitanBenchmarkInputReady = false
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (type === 'change' && this instanceof HTMLInputElement && this.id === 'import-file') {
      globalThis.__yomitanBenchmarkInputReady = true
    }
    return original.call(this, type, listener, options)
  }
  globalThis.__yomitanBenchmarkRestoreEvents = () => {
    EventTarget.prototype.addEventListener = original
    return EventTarget.prototype.addEventListener === original
  }
}

/** Firefox skips automatic BiDi preloads on extension documents. */
export async function waitForHachidoriSettingsModule(page) {
  await page.evaluate(async () => {
    // This is exactly the module URL in settings.html, with no cache-buster.
    // The page's module map reuses its existing evaluation. The pinned module
    // ends with `await start()`, after attaching the real import handlers.
    const settings = await import(chrome.runtime.getURL('settings.js'))
    const file = document.querySelector('#import-file')
    if (!(file instanceof HTMLInputElement) || settings.element('import-file') !== file || typeof settings.send !== 'function') {
      throw new Error('Hachidori settings module did not initialize the expected page')
    }
    globalThis.__yomitanBenchmarkSettingsModuleReady = true
  })
}

/** Manabitan catches backend startup failures and exposes them in the settings DOM. */
export function manabitanSettingsReady({ fileSelector, requireLoaded = false }) {
  const { dataset } = document.documentElement
  if (dataset.loadingError === 'true') {
    const message = document.querySelector('#startup-error-message')?.textContent?.trim()
      || document.querySelector('#storage-runtime-check')?.textContent?.trim()
      || 'Manabitan reported a settings startup error'
    throw new Error(message.slice(0, 1000))
  }
  return document.querySelector(fileSelector) !== null && (!requireLoaded || dataset.loaded === 'true')
}

/** A synchronous snapshot can diagnose startup even while classic navigation waits. */
export function readSettingsStartupState({ fileSelector, controlSelector }) {
  const input = document.querySelector(fileSelector)
  const control = document.querySelector(controlSelector)
  const text = element => element?.textContent?.replace(/\s+/gu, ' ').trim().slice(0, 1000) ?? null
  return {
    url: window.location.href,
    title: document.title?.slice(0, 200) ?? null,
    readyState: document.readyState,
    loaded: document.documentElement?.dataset.loaded ?? null,
    loadingError: document.documentElement?.dataset.loadingError ?? null,
    loadingStalled: document.documentElement?.dataset.loadingStalled ?? null,
    bodyHidden: document.body?.hidden ?? null,
    bodySummary: text(document.body),
    startupErrorText: text(document.querySelector('#startup-error-message')),
    storageRuntimeCheckText: text(document.querySelector('#storage-runtime-check')),
    dictionariesModalAttached: Boolean(document.querySelector('#dictionaries-modal')),
    extensionId: window.chrome?.runtime?.id ?? null,
    inputAttached: Boolean(input),
    inputDisabled: input?.disabled ?? null,
    controlDisabled: control?.disabled ?? null,
    inputObserverInstalled: typeof globalThis.__yomitanBenchmarkRestoreEvents === 'function',
    inputHandlerObserved: globalThis.__yomitanBenchmarkInputReady ?? null,
    settingsModuleCompleted: globalThis.__yomitanBenchmarkSettingsModuleReady === true,
    engineStatus: globalThis.__yomitanBenchmarkStartupStatus ?? null,
    engineStatusText: document.querySelector('#engine-status')?.textContent?.trim().slice(0, 500) ?? null,
  }
}

// Read the receipt after the first definition has returned. Older diagnostic
// revisions can still supply a lookup trace without recording import phases.
export function readManabitanImportProfile(expectedTitle, snapshot = globalThis.__manabitanLastImportDebug, hardwareConcurrency = globalThis.navigator?.hardwareConcurrency) {
  if (!snapshot?.hasResult || ![snapshot.importerPhaseTimings, snapshot.localPhaseTimings].every(phases => Array.isArray(phases) && phases.length > 0)) {
    return { status: 'unavailable', reason: 'missing-import-phase-receipt' }
  }
  if (snapshot.resultTitle !== expectedTitle) throw new Error('Import phase receipt belongs to a different dictionary')
  return {
    status: 'available', title: snapshot.resultTitle, hardwareConcurrency,
    importer: snapshot.importerPhaseTimings, settings: snapshot.localPhaseTimings,
  }
}

/**
 * Run the real settings-page import, measuring one in-page monotonic clock.
 * Preparation, browser startup, correctness and persistence checks are untimed.
 */
export async function runBrowserImport({ project, prepared, dataset, profileDir, headless = true, browser = 'chromium', settleMs = 0, diagnosticTraceId = null }) {
  if (!['chromium', 'firefox'].includes(browser)) throw new Error(`Unsupported benchmark browser: ${browser}`)
  if (prepared.browser && prepared.browser !== browser) throw new Error(`${project.id}: prepared package targets ${prepared.browser}, not ${browser}`)
  if (!prepared.extensionPath) throw new Error(`${project.id}: extensionPath is missing`)
  if (!dataset.path || !dataset.expectedTitle || !Number.isSafeInteger(dataset.termCount ?? dataset.termRows)) {
    throw new Error('A dataset path, expectedTitle and exact termCount are required')
  }
  const { term: probe, expression: expectedExpression } = getDatasetProbe(dataset)
  const archiveFingerprint = getArchiveFingerprint(dataset, project.id, expectedExpression)
  await mkdir(profileDir, { recursive: true })
  if ((await readdir(profileDir)).length) throw new Error(`Benchmark requires a fresh browser profile: ${profileDir}`)
  const hachidori = project.id === 'hachidori'
  const manabitanStartup = browser === 'firefox' && project.id === 'manabitan'
  const { fileSelector: selector, controlSelector } = prepared.importControls ?? {
    fileSelector: hachidori ? '#import-file' : '#dictionary-import-file-input',
    controlSelector: hachidori ? '#import-file' : '#dictionary-import-button',
  }
  let context
  let lifecyclePhase = 'browser launch'
  let startupState
  const diagnostics = []
  const reportDiagnostic = message => diagnostics.push(`[${new Date().toISOString()} ${lifecyclePhase}${startupState?.active ? `: ${startupState.phase}` : ''}] ${message}`)
  let closingContext
  const closeContext = async () => {
    lifecyclePhase = 'browser shutdown'
    const closing = context
    context = null
    if (closing) closingContext = closeBrowserContext(closing, { projectId: project.id, timeoutMs: BROWSER_SHUTDOWN_TIMEOUT_MS })
    await closingContext
  }
  const verify = (phase, operation, timeoutMs = VERIFICATION_TIMEOUT, beforeTimeout) => {
    lifecyclePhase = phase
    return withVerificationDeadline(operation, {
      projectId: project.id,
      phase,
      timeoutMs,
      cleanupTimeoutMs: 40_000,
      onTimeout: async () => {
        if (beforeTimeout) await beforeTimeout()
        if (!context) return
        // Closing the context terminates any outstanding evaluation and workers.
        await closeContext()
      },
    })
  }

  const launch = async () => {
    lifecyclePhase = 'browser launch'
    if (browser === 'firefox') {
      const { launchFirefoxContext } = await import('./firefox.mjs')
      return launchFirefoxContext({ prepared, profileDir, headless, startupTimeout: STARTUP_TIMEOUT,
        scriptTimeout: IMPORT_TIMEOUT + LOOKUP_TIMEOUT + 10_000, onDiagnostic: reportDiagnostic })
    }
    const result = await chromium.launchPersistentContext(profileDir, {
      channel: 'chromium',
      ...(process.env.BENCHMARK_CHROMIUM_EXECUTABLE ? { executablePath: process.env.BENCHMARK_CHROMIUM_EXECUTABLE } : {}),
      headless,
      viewport: { width: 1280, height: 900 },
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--disable-features=MacAppCodeSignClone',
        `--disable-extensions-except=${prepared.extensionPath}`,
        `--load-extension=${prepared.extensionPath}`,
        '--no-first-run',
        '--disable-background-networking',
      ],
      timeout: STARTUP_TIMEOUT,
    })
    result.setDefaultTimeout(STARTUP_TIMEOUT)
    return result
  }

  const openSettings = async () => {
    startupState = { active: true, phase: 'extension discovery', page: null, captured: false }
    let origin = context.extensionOrigin
    if (browser === 'chromium') {
      const worker = context.serviceWorkers().find(item => item.url().startsWith('chrome-extension://'))
        ?? await context.waitForEvent('serviceworker', { predicate: item => item.url().startsWith('chrome-extension://'), timeout: STARTUP_TIMEOUT })
      origin = `chrome-extension://${new URL(worker.url()).hostname}`
    }
    startupState.phase = 'opening settings tab'
    const page = await context.newPage()
    startupState.page = page
    page.on?.('pageerror', error => reportDiagnostic(error.message))
    if (hachidori && browser === 'chromium') {
      // Hachidori has no public page-ready marker. Observe registration of its
      // actual file handler, then restore the native method before timing.
      await page.addInitScript(observeHachidoriInputReadiness)
    }
    startupState.phase = 'settings navigation'
    await page.goto(`${origin}/settings.html`, { waitUntil: 'domcontentloaded' })
    startupState.phase = 'import input attachment'
    if (manabitanStartup) {
      await page.waitForFunction(manabitanSettingsReady, { fileSelector: selector }, { timeout: STARTUP_TIMEOUT })
    } else {
      await page.locator(selector).waitFor({ state: 'attached' })
    }
    if (hachidori) {
      if (browser === 'firefox') {
        startupState.phase = 'production settings module completion'
        await waitForHachidoriSettingsModule(page)
      } else {
        startupState.phase = 'production import handler attachment'
        await page.waitForFunction(() => globalThis.__yomitanBenchmarkInputReady === true, null, { timeout: STARTUP_TIMEOUT })
        if (!await page.evaluate(() => globalThis.__yomitanBenchmarkRestoreEvents())) throw new Error('Import readiness observer was not restored')
      }
      startupState.phase = 'engine readiness'
      await waitForHachidoriReady(page)
    } else {
      startupState.phase = 'settings loaded marker'
      if (manabitanStartup) {
        await page.waitForFunction(manabitanSettingsReady, { fileSelector: selector, requireLoaded: true }, { timeout: STARTUP_TIMEOUT })
      } else {
        await page.waitForFunction(() => document.documentElement.dataset.loaded === 'true', null, { timeout: STARTUP_TIMEOUT })
      }
    }
    startupState.phase = 'settings identity and verification setup'
    await page.evaluate(installDefinitionValidator)
    if (project.id === 'manabitan') await page.evaluate(installManabitanOptimizationWaiter, project.revision)
    if (browser === 'firefox') {
      const identity = await page.evaluate(() => ({
        mainRealm: globalThis === window, id: window.chrome?.runtime?.id, origin: window.location.origin,
      }))
      if (!identity.mainRealm || identity.id !== prepared.geckoAddonId || identity.origin !== origin) {
        throw new Error(`${project.id}: Firefox settings realm or installed add-on identity does not match its package`)
      }
      page.extensionId = identity.id
      startupState.phase = 'closing other tabs'
      await context.closeOtherPages(page)
    } else {
      for (const other of context.pages()) if (other !== page) await other.close()
    }
    return page
  }

  const captureStartupDiagnostics = async () => {
    if (!startupState || startupState.captured) return
    startupState.captured = true
    const { page, phase } = startupState
    if (!page) {
      reportDiagnostic(`Settings startup stopped during ${phase}, before a settings page was available`)
      return
    }
    let timer
    try {
      const snapshot = await Promise.race([
        page.evaluateSync ? page.evaluateSync(readSettingsStartupState, { fileSelector: selector, controlSelector })
          : page.evaluate(readSettingsStartupState, { fileSelector: selector, controlSelector }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Startup snapshot exceeded 2s')), 2000) }),
      ])
      reportDiagnostic(`Settings startup state: ${JSON.stringify(snapshot)}`)
    } catch (error) { reportDiagnostic(`Settings startup snapshot unavailable: ${error.message}`) }
    finally { clearTimeout(timer) }
  }

  const openSettingsWithDeadline = async phase => {
    try {
      return await verify(phase, openSettings, STARTUP_TIMEOUT, captureStartupDiagnostics)
    } catch (error) {
      await captureStartupDiagnostics()
      error.message += `; startup phase: ${startupState?.phase ?? 'unknown'}`
      throw error
    } finally {
      if (startupState) startupState.active = false
    }
  }

  const abortClient = () => { void closeContext().catch(() => {}) }
  suiteAbortSignal.addEventListener('abort', abortClient, { once: true })
  try {
    assertSuiteActive()
    context = await launch()
    assertSuiteActive()
    let page = await openSettingsWithDeadline('settings startup')
    const { browserVersion, before, optionsContext } = await verify('initial inventory', async () => {
      const version = await page.evaluate(() => navigator.userAgent)
      return {
        browserVersion: context.browser()?.version() ?? /(?:Chrome|Chromium)\/([\d.]+)/.exec(version)?.[1] ?? version,
        before: await readInventory(page, hachidori),
        optionsContext: hachidori ? null : await page.evaluate(() => new Promise((resolve, reject) => {
          chrome.runtime.sendMessage({ action: 'optionsGetFull', params: {} }, response => {
            if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
            else if (!response || response.error || !Number.isInteger(response.result?.profileCurrent)) {
              reject(new Error('Cannot read the current lookup profile'))
            } else resolve({ index: response.result.profileCurrent })
          })
        })),
      }
    })
    const runtime = context.runtime ?? { name: 'Chromium', version: browserVersion }
    const usesReceipt = project.id === 'manabitan' && maintenanceReceiptRevisions.has(project.revision)
    const optimizationUnobservable = project.id === 'manabitan' && !usesReceipt
    // Only read storage counters. Sending extra lookups during an idle window
    // could postpone the same background work the sample is meant to include.
    const observeStorage = (options) => waitForStorageQuiescence(
      () => page.evaluate(readBrowserStorageUsage), options,
    )
    let storageBaseline
    let storageUnavailableReason = optimizationUnobservable ? 'background-optimization-completion-unobservable' : undefined
    try { storageBaseline = (await observeStorage()).value }
    catch { storageUnavailableReason ??= 'adapter-storage-api-unavailable' }
    const extensionId = page.extensionId
    const extensionOrigin = context.extensionOrigin
    const beforeMode = hachidori ? await verify('initial engine mode', () => readEngineMode(page, browser)) : null
    if (before.length) throw new Error(`${project.id}: fresh profile unexpectedly contains dictionaries`)
    lifecyclePhase = 'arming import observer'
    if (hachidori) await page.locator('#library-navigation a[href="#add-dictionaries"]').click()

    const settleStartedAt = performance.now()
    const readyAt = settleStartedAt + settleMs
    while (performance.now() < readyAt) {
      await delay(Math.ceil(readyAt - performance.now()), undefined, { signal: suiteAbortSignal })
    }
    const settleDurationMs = performance.now() - settleStartedAt

    await page.evaluate(observeImportLifecycle, {
      fileSelector: selector, controlSelector, timeoutMs: IMPORT_TIMEOUT, lookupTimeoutMs: LOOKUP_TIMEOUT,
      lookup: {
        projectId: project.id, term: probe, expectedExpression,
        title: dataset.expectedTitle, optionsContext,
        expectedFingerprint: archiveFingerprint,
        ...(diagnosticTraceId ? { traceId: diagnosticTraceId } : {}),
      },
    })

    // The driver only waits. Both endpoints and the first lookup run in-page,
    // including when import finishes before this waiting RPC reaches the page.
    const timing = await verify('import and first lookup', async () => {
      await page.locator(selector).setInputFiles(dataset.path)
      return browser === 'firefox' ? page.waitForImportResult() : page.evaluate(() => globalThis.__yomitanBenchmark.promise)
    }, IMPORT_TIMEOUT + LOOKUP_TIMEOUT + 10_000)
    if (timing.error || !timing.firstLookup?.definitionCount || !timing.busyObserved
      || [timing.durationMs, timing.firstLookupMs, timing.importAndFirstLookupMs].some(value => !Number.isFinite(value) || value <= 0)
      || timing.importAndFirstLookupMs < timing.durationMs) {
      throw new Error(`${project.id}: invalid import or first lookup timing: ${JSON.stringify(timing)}`)
    }
    const importProfile = diagnosticTraceId && project.id === 'manabitan'
      ? await page.evaluate(readManabitanImportProfile, dataset.expectedTitle)
      : null
    const imported = await verify('post-import verification', async () => {
      const visibleError = await page.evaluate(hachidori => {
        if (hachidori) {
          const text = document.querySelector('#import-state')?.textContent?.trim() ?? ''
          return /1 imported(?: \([^)]*\))?, 0 failed/.test(text) ? '' : text || 'Import success state missing'
        }
        const node = document.querySelector('#dictionary-error')
        return node && !node.hidden ? node.textContent.trim() : ''
      }, hachidori)
      if (visibleError) throw new Error(`Import UI reported ${visibleError}`)
      return verifyImport(page, project.id, dataset)
    })
    const afterImportMode = hachidori ? await verify('imported engine mode', () => readEngineMode(page, browser)) : null
    const generationId = imported.storageGenerationId
    const observeReviewedStorage = () => observeManabitanStorage({
      dictionaryTitle: dataset.expectedTitle, generationId, settleBytes: () => observeStorage(),
      readStatus: () => page.evaluate(readManabitanMaintenance, {
        dictionaryTitle: dataset.expectedTitle, expectedGenerationId: generationId,
      }),
    })
    let liveReceipt
    let restartReceipt
    let liveSettling
    if (storageBaseline) {
      // The pinned Manabitan backend can schedule a refresh retry after 10 s.
      // Eleven seconds of quiet provides an observation, never a completion signal.
      try {
        const observation = usesReceipt ? await observeReviewedStorage() : await observeStorage(
          optimizationUnobservable ? { pollMs: 250, stablePolls: 45, minimumDurationMs: 11_000, timeoutMs: 60_000 } : undefined,
        )
        liveReceipt = observation.receipt
        liveSettling = { components: observation.value, quiescenceMs: observation.quiescenceMs, stablePolls: observation.stablePolls }
      } catch (error) {
        storageUnavailableReason ??= 'storage-quiescence-unavailable'
        reportDiagnostic(`Storage observation after import: ${error.message}`)
      }
    }
    await closeContext()

    assertSuiteActive()
    context = await launch()
    assertSuiteActive()
    page = await openSettingsWithDeadline('restart settings startup')
    const restartRuntime = context.runtime ?? { name: 'Chromium', version: context.browser()?.version() }
    if (!isDeepStrictEqual(runtime, restartRuntime)) throw new Error(runtime.name + ' runtime changed across restart')
    if (browser === 'firefox' && context.extensionOrigin !== extensionOrigin) throw new Error('Firefox extension UUID changed across restart')
    const restored = await verify('restart verification', () => verifyImport(page, project.id, dataset))
    if (restored.observedRows !== imported.observedRows || restored.observedTitle !== imported.observedTitle) {
      throw new Error(`${project.id}: imported data changed across browser restart`)
    }
    for (const result of [imported, restored]) {
      if (result.definitionSha256 !== timing.firstLookup.definitionSha256) {
        throw new Error(`${project.id}: repeated default lookup returned different definition content`)
      }
      if (result.definitionCount !== timing.firstLookup.definitionCount || result.entryCount !== timing.firstLookup.entryCount) {
        throw new Error(`${project.id}: repeated default lookup returned different entry or definition counts`)
      }
    }
    const afterRestartMode = hachidori ? await verify('restarted engine mode', () => readEngineMode(page, browser)) : null
    if (beforeMode !== null && (!isDeepStrictEqual(beforeMode, afterImportMode) || !isDeepStrictEqual(beforeMode, afterRestartMode))) {
      throw new Error('Hachidori runtime storage or thread mode changed during the sample')
    }
    let storage
    const adapter = browser === 'firefox' ? 'firefox-extension-origin' : 'chromium-extension-origin'
    let diagnostic
    if (liveSettling) {
      try {
        if (usesReceipt && restored.storageGenerationId !== generationId) throw new Error('Imported generation changed across restart')
        const settled = usesReceipt ? await observeReviewedStorage() : await observeStorage()
        restartReceipt = settled.receipt
        if (usesReceipt && restartReceipt.phase !== liveReceipt.phase) throw new Error('Maintenance outcome changed across restart')
        const observation = { adapter, baseline: storageBaseline, final: settled.value,
          quiescenceMs: settled.quiescenceMs, stablePolls: settled.stablePolls }
        if (optimizationUnobservable) {
          diagnostic = { ...diagnosticStorageObservation(observation), liveSettling }
        } else {
          storage = { ...storageMeasurement(observation), liveSettling }
        }
      } catch (error) {
        storageUnavailableReason ??= 'storage-quiescence-unavailable'
        reportDiagnostic(`Storage observation after restart: ${error.message}`)
      }
    }
    storage ??= unavailableStorageMeasurement(adapter, storageUnavailableReason, diagnostic)
    return {
      settleDurationMs,
      ...(importProfile ? { importProfile } : {}),
      ...(storage.status === 'measured' ? { storageBytes: storage.deltaBytes } : {}),
      storageMeasurement: storage,
      storageStatus: storage.status,
      ...(storage.reason ? { storageUnavailableReason: storage.reason } : {}),
      ...(storage.diagnostic ? {
        storageBaselineBytes: storage.diagnostic.baselineBytes,
        storageFinalBytes: storage.diagnostic.finalBytes,
      } : {}),
      durationMs: timing.durationMs,
      firstLookupMs: timing.firstLookupMs,
      importAndFirstLookupMs: timing.importAndFirstLookupMs,
      observedRows: imported.observedRows,
      observedTitle: imported.observedTitle,
      browserVersion,
      runtime,
      verified: true,
      timingBoundary: 'file-input-change-to-import-ui-ready',
      firstLookupTimingBoundary: 'import-ui-ready-to-first-definition-data-response',
      validation: {
        title: true, rowCount: true, lookup: true, firstLookup: timing.firstLookup, restart: true,
        probe: imported.probe, expectedExpression,
        ...(archiveFingerprint ? { archiveFingerprint } : {}),
        postImportDefinitionCount: imported.definitionCount, restartDefinitionCount: restored.definitionCount,
        postImportDefinitionSha256: imported.definitionSha256, restartDefinitionSha256: restored.definitionSha256,
        restartRuntime,
        ...(usesReceipt ? { maintenanceObservation: {
          dictionaryTitle: dataset.expectedTitle, generationId: generationId ?? null,
          restartGenerationId: restored.storageGenerationId ?? null, afterImport: liveReceipt ?? null, afterRestart: restartReceipt ?? null,
        } } : {}),
        ...(optimizationUnobservable ? { optimizationCompletion: {
          afterImport: imported.optimizationUnavailableReason,
          afterRestart: restored.optimizationUnavailableReason,
        } } : {}),
        ...(browser === 'firefox' ? { extensionId, restartExtensionId: page.extensionId } : {}),
        ...(beforeMode !== null ? { engineMode: { before: beforeMode, afterImport: afterImportMode, afterRestart: afterRestartMode } } : {}),
      },
      diagnostics,
      notes: [
        'Fresh profile for each import. Browser startup and post-import correctness checks excluded.',
        'File reading, parsing, index creation, storage and settings finalization included.',
        'First lookup starts in the import-ready observer and ends when definition data returns; no rendering or verification in between.',
        'OS file cache is not flushed; these are fresh-database imports, not cold-disk measurements.',
        ...(browser === 'firefox' ? ['Firefox restarts use the same profile and identical temporary add-on, with storage and UUID retention enabled for automation.'] : []),
        ...(diagnostics.length ? [`${diagnostics.length} diagnostics recorded; see run evidence.`] : []),
      ],
    }
  } catch (error) {
    if (diagnostics.length) error.message += `\nPage diagnostics: ${diagnostics.slice(-8).join(' | ')}`
    throw error
  } finally {
    suiteAbortSignal.removeEventListener('abort', abortClient)
    await closeContext()
  }
}

async function waitForHachidoriReady(page) {
  await page.waitForFunction(async () => {
    try {
      const reply = await chrome.runtime.sendMessage({ target: 'hoshidicts-offscreen', type: 'hd_status', requestId: 'benchmark-startup' })
      globalThis.__yomitanBenchmarkStartupStatus = {
        ok: reply?.ok ?? null, ready: reply?.ready ?? null, loading: reply?.loading ?? null,
        error: reply?.error ?? null, storageBackend: reply?.storageBackend ?? null, threaded: reply?.threaded ?? null,
      }
      return reply?.ok === true && reply.ready === true && reply.loading === false
    } catch (error) {
      globalThis.__yomitanBenchmarkStartupStatus = { error: error.message }
      return false
    }
  }, null, { timeout: STARTUP_TIMEOUT, polling: 100 })
}

async function readInventory(page, hachidori) {
  return page.evaluate(async hachidori => {
    if (hachidori) {
      const stored = await chrome.storage.local.get('dictionaryState')
      return stored.dictionaryState?.dictionaries ?? []
    }
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: 'getDictionaryInfo', params: {} }, response => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
        else if (!response || response.error) reject(new Error(JSON.stringify(response?.error ?? 'No dictionary response')))
        else resolve(response.result)
      })
    })
  }, hachidori)
}

export async function verifyImport(page, projectId, dataset) {
  const expectedRows = dataset.termCount ?? dataset.termRows
  const { term: probe, expression: expectedExpression } = getDatasetProbe(dataset)
  const observed = await page.evaluate(async ({ projectId, title, probe, expectedExpression, expectedFingerprint }) => {
    if (projectId === 'hachidori') {
      const stored = await chrome.storage.local.get('dictionaryState')
      const records = stored.dictionaryState?.dictionaries ?? []
      const dictionary = records.find(item => item.title === title)
      const reply = await chrome.runtime.sendMessage({
        target: 'hoshidicts-offscreen', type: 'hd_lookup', requestId: 'benchmark-verify',
        text: probe,
      })
      if (reply?.ok !== true || reply.error) throw new Error(`Lookup failed: ${reply?.error ?? 'invalid response'}`)
      const evidence = await globalThis.__yomitanBenchmarkDefinitionEvidence(reply, { projectId, title, term: probe, expectedExpression, expectedFingerprint })
      return { observedTitle: dictionary?.title, observedRows: dictionary?.termCount, count: records.length, ...evidence }
    }
    const send = (action, params = {}) => new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action, params }, response => {
        if (chrome.runtime.lastError) reject(new Error(`${action}: ${chrome.runtime.lastError.message}`))
        else if (!response || response.error) reject(new Error(`${action}: ${JSON.stringify(response?.error ?? 'No response')}`))
        else resolve(response.result)
      })
    })
    const records = await send('getDictionaryInfo')
    const dictionary = records.find(item => item.title === title)
    let counts
    if (projectId === 'manabitan') {
      // Manabitan's settings UI calls the background API directly. Its older
      // dedicated-worker facade is not the production count route.
      counts = await send('getDictionaryCounts', { dictionaryNames: [title], getTotal: false })
    } else {
      // Upstream Yomitan and OwOtan expose counts only through this worker.
      const { DictionaryWorker } = await import(chrome.runtime.getURL('/js/dictionary/dictionary-worker.js'))
      const worker = new DictionaryWorker()
      counts = await worker.getDictionaryCounts([title], false)
    }
    const options = await send('optionsGetFull')
    let result
    let optimizationUnavailableReason
    if (projectId === 'manabitan') {
      const barrier = await globalThis.__yomitanBenchmarkWaitForManabitanOptimization(
        send, { text: probe, details: {}, optionsContext: { index: options.profileCurrent } },
      )
      result = barrier.result
      optimizationUnavailableReason = barrier.optimizationUnavailableReason
    } else {
      result = await send('termsFind', { text: probe, details: {}, optionsContext: { index: options.profileCurrent } })
    }
    const evidence = await globalThis.__yomitanBenchmarkDefinitionEvidence({ result }, { projectId, title, term: probe, expectedExpression, expectedFingerprint })
    return { observedTitle: dictionary?.title, observedRows: counts.counts?.[0]?.terms, count: records.length, ...evidence,
      ...(projectId === 'manabitan' && typeof dictionary?.storageGenerationId === 'string' ? { storageGenerationId: dictionary.storageGenerationId } : {}),
      ...(optimizationUnavailableReason === undefined ? {} : { optimizationUnavailableReason }) }
  }, { projectId, title: dataset.expectedTitle, probe, expectedExpression,
    expectedFingerprint: getArchiveFingerprint(dataset, projectId, expectedExpression) })
  if (observed.count !== 1 || observed.observedTitle !== dataset.expectedTitle) {
    throw new Error(`Imported dictionary identity mismatch: ${JSON.stringify(observed)}`)
  }
  if (observed.observedRows !== expectedRows) {
    throw new Error(`Imported row count mismatch: expected ${expectedRows}, received ${observed.observedRows}`)
  }
  if (!Number.isSafeInteger(observed.definitionCount) || observed.definitionCount < 1) throw new Error(`Imported dictionary failed definition verification for ${expectedExpression}`)
  return { ...observed, probe }
}

/** Additional Firefox qualification evidence; Chromium retains its existing readiness checks. */
export async function readEngineMode(page, browser) {
  if (browser === 'chromium') return null
  if (browser !== 'firefox') throw new Error('Engine mode observation requires an explicit supported browser')
  return page.evaluate(async () => {
    const reply = await chrome.runtime.sendMessage({ target: 'hoshidicts-offscreen', type: 'hd_status', requestId: 'benchmark-engine-mode' })
    if (reply?.ok !== true || reply.ready !== true || reply.loading !== false
      || !['opfs', 'idbfs'].includes(reply.storageBackend) || typeof reply.threaded !== 'boolean') {
      throw new Error('Hachidori did not report its ready storage and thread mode')
    }
    return { storageBackend: reply.storageBackend, threaded: reply.threaded }
  })
}
