// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { BROWSER_SHUTDOWN_TIMEOUT_MS, closeBrowserContext, installDefinitionValidator, manabitanSettingsReady, observeHachidoriInputReadiness, observeImportLifecycle, readEngineMode, readManabitanImportProfile, readSettingsStartupState, runBrowserImport, verifyImport, waitForHachidoriSettingsModule, withVerificationDeadline } from '../bench/adapters/browser.mjs'
import { installManabitanOptimizationWaiter } from '../bench/adapters/manabitan-optimization.mjs'

test('a hosted trace associates the import phases with the dictionary that produced the first lookup', () => {
  const importer = [{ phase: 'import-data-banks', elapsedMs: 120 }]
  const settings = [{ phase: 'worker-import-dictionary', elapsedMs: 126 }]
  const snapshot = { hasResult: true, resultTitle: 'JMdict', importerPhaseTimings: importer, localPhaseTimings: settings }
  assert.deepEqual(readManabitanImportProfile('JMdict', snapshot, 2), {
    status: 'available', title: 'JMdict', hardwareConcurrency: 2, importer, settings,
  })
  assert.throws(() => readManabitanImportProfile('VNDB', snapshot, 2), /different dictionary/)
  assert.equal(readManabitanImportProfile('JMdict', null, 2).status, 'unavailable')
})

const observerOptions = {
  fileSelector: '#file', controlSelector: '#button', timeoutMs: 1000, lookupTimeoutMs: 1000,
  lookup: { projectId: 'yomitan', term: '日本', expectedExpression: '日本', title: 'JMdict', optionsContext: { index: 0 } },
}

function definitionReply() {
  return { result: { dictionaryEntries: [{
    headwords: [{ term: '日本' }],
    definitions: [{ dictionary: 'JMdict', headwordIndices: [0], entries: [{ type: 'structured-content', content: { tag: 'div', content: 'Japan' } }] }],
  }] } }
}

test('archive fingerprints accept grouped structured glossaries and reject consistently wrong results', async () => {
  const glossary = [
    { type: 'structured-content', content: { tag: 'div', content: [{ tag: 'span', content: 'Japan' }] } },
    { type: 'structured-content', content: { tag: 'div', content: 'Land of the Rising Sun' } },
  ]
  const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
  const archiveDefinitions = [JSON.stringify([['日本'], canonical(glossary)])]
  const digest = createHash('sha256').update(JSON.stringify(archiveDefinitions)).digest('hex')
  const expectedFingerprint = { definitionCount: 1, definitionSha256: digest }
  installDefinitionValidator()
  try {
    const grouped = { result: { dictionaryEntries: [{
      headwords: [{ term: '日本' }],
      definitions: [{ dictionary: 'JMdict', headwordIndices: [0], entries: glossary }],
    }] } }
    const accepted = await globalThis.__yomitanBenchmarkDefinitionEvidence(grouped, {
      projectId: 'yomitan', term: '日本', expectedExpression: '日本', title: 'JMdict', expectedFingerprint,
    })
    assert.equal(accepted.definitionSha256, digest)
    const wrong = { result: { dictionaryEntries: [{
      headwords: [{ term: '日本' }],
      definitions: [{ dictionary: 'JMdict', headwordIndices: [0], entries: [{ type: 'structured-content', content: { tag: 'div', content: 'Japan (wrong)' } }] }],
    }] } }
    await assert.rejects(globalThis.__yomitanBenchmarkDefinitionEvidence(wrong, {
      projectId: 'yomitan', term: '日本', expectedExpression: '日本', title: 'JMdict', expectedFingerprint,
    }), /do not match the locked archive/)
  } finally {
    delete globalThis.__yomitanBenchmarkDefinitionEvidence
  }
})

function fixture(separateControl = true, { sendMessage, now } = {}) {
  const saved = Object.fromEntries(['document', 'HTMLInputElement', 'MutationObserver', 'chrome', 'performance', '__yomitanBenchmark', '__yomitanBenchmarkDefinitionEvidence'].map(key => [key, globalThis[key]]))
  installDefinitionValidator()
  class Input { disabled = false }
  const input = new Input()
  const control = separateControl ? { disabled: false } : input
  let listener
  let observer
  let records = []
  let scheduled = false
  const requests = []
  globalThis.chrome = { runtime: { sendMessage: (request, callback) => {
    requests.push(request)
    if (sendMessage) sendMessage(request, callback)
    else queueMicrotask(() => callback(definitionReply()))
  } } }
  if (now) globalThis.performance = { now }
  globalThis.HTMLInputElement = Input
  globalThis.document = {
    querySelector: selector => selector === '#file' ? input : control,
    addEventListener: (name, callback, capture) => {
      assert.equal(name, 'change')
      assert.equal(capture, true)
      listener = callback
    },
    removeEventListener: () => { listener = null },
  }
  globalThis.MutationObserver = class {
    constructor(callback) { this.callback = callback }
    observe(element) {
      assert.equal(element, control)
      observer = this
    }
    takeRecords() { return records.splice(0) }
    disconnect() { observer = null }
  }
  return {
    input,
    requests,
    change() { listener({ target: input }) },
    disable(value) {
      records.push({ oldValue: control.disabled ? '' : null })
      control.disabled = value
      if (!scheduled) {
        scheduled = true
        queueMicrotask(() => {
          const batch = records
          records = []
          scheduled = false
          observer?.callback(batch)
        })
      }
    },
    restore() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete globalThis[key]
        else globalThis[key] = value
      }
    },
  }
}

test('hidden file input starts timing while the separate import button ends it', async () => {
  const dom = fixture()
  try {
    observeImportLifecycle(observerOptions)
    dom.change()
    dom.disable(true)
    await Promise.resolve()
    assert.equal(dom.input.disabled, false)
    assert.equal(globalThis.__yomitanBenchmark.observation.busyObserved, true)
    assert.equal(globalThis.__yomitanBenchmark.observation.endedAt, null)
    dom.disable(false)
    const result = await globalThis.__yomitanBenchmark.promise
    assert.equal(result.error, null)
    assert.ok(result.durationMs > 0)
    assert.ok(result.firstLookupMs > 0)
    assert.ok(result.importAndFirstLookupMs >= result.durationMs)
  } finally { dom.restore() }
})

test('a same-task busy/idle pair is measured even before the observer callback', async () => {
  const dom = fixture(false)
  try {
    observeImportLifecycle({ ...observerOptions, controlSelector: '#file' })
    dom.change()
    dom.disable(true)
    dom.disable(false)
    const result = await globalThis.__yomitanBenchmark.promise
    assert.equal(result.error, null)
    assert.equal(result.busyObserved, true)
    assert.equal(dom.requests.length, 1)
  } finally { dom.restore() }
})

test('a busy/idle pair queued before the file change cannot complete the import', async () => {
  const dom = fixture()
  try {
    observeImportLifecycle(observerOptions)
    dom.disable(true)
    dom.disable(false)
    dom.change()
    await Promise.resolve()
    assert.equal(globalThis.__yomitanBenchmark.observation.busyObserved, false)
    assert.equal(dom.requests.length, 0)
    dom.disable(true)
    dom.disable(false)
    const result = await globalThis.__yomitanBenchmark.promise
    assert.equal(result.error, null)
    assert.equal(dom.requests.length, 1)
  } finally { dom.restore() }
})

test('an already busy control cannot become the import completion signal', async () => {
  const dom = fixture()
  try {
    observeImportLifecycle(observerOptions)
    dom.disable(true)
    dom.change()
    dom.disable(false)
    const result = await globalThis.__yomitanBenchmark.promise
    assert.match(result.error, /controls became unavailable/)
    assert.equal(dom.requests.length, 0)
  } finally { dom.restore() }
})

test('missing app lifecycle never becomes a successful timing', async () => {
  const dom = fixture()
  try {
    observeImportLifecycle({ ...observerOptions, timeoutMs: 10 })
    dom.change()
    const result = await globalThis.__yomitanBenchmark.promise
    assert.match(result.error, /did not complete/)
    assert.equal(result.busyObserved, false)
    assert.equal(dom.requests.length, 0)
    assert.equal(result.firstLookupMs, null)
  } finally { dom.restore() }
})

test('first lookup starts at import-ready and waits for data on the same clock before verification', async () => {
  let clock = 10
  let reply
  let verified = false
  const dom = fixture(true, { now: () => clock, sendMessage: (_, callback) => { reply = callback } })
  try {
    observeImportLifecycle(observerOptions)
    const waiting = globalThis.__yomitanBenchmark.promise.then(result => { verified = true; return result })
    dom.change()
    dom.disable(true)
    clock = 30
    dom.disable(false)
    await Promise.resolve()
    // The observer dispatched this without an extra browser-driver command.
    assert.deepEqual(dom.requests, [{ action: 'termsFind', params: {
      text: '日本', details: {}, optionsContext: { index: 0 },
    } }])
    assert.equal(globalThis.__yomitanBenchmark.observation.endedAt, 30)
    assert.equal(verified, false)
    const response = definitionReply()
    const definitions = response.result.dictionaryEntries[0].definitions
    Object.defineProperty(response.result.dictionaryEntries[0], 'definitions', {
      get() { clock = 500; return definitions },
    })
    clock = 85
    reply(response)
    const result = await waiting
    assert.equal(result.error, null)
    assert.equal(result.durationMs, 20)
    assert.equal(result.firstLookupMs, 55)
    assert.equal(result.importAndFirstLookupMs, 75)
    assert.equal(result.lookupEndedAt, 85)
    assert.equal(verified, true)
    assert.equal(clock, 500, 'data checks execute only after the timing endpoint')
    const { definitionSha256, ...counts } = result.firstLookup
    assert.deepEqual(counts, { probe: '日本', entryCount: 1, definitionCount: 1 })
    assert.match(definitionSha256, /^[0-9a-f]{64}$/)
  } finally { dom.restore() }
})

test('headwords, unrelated definitions and empty glossary data cannot satisfy first lookup', async () => {
  const variants = [
    { headwords: [{ term: '日本' }] },
    { headwords: [{ term: '日本' }], definitions: [{ dictionary: 'Other dictionary', headwordIndices: [0], entries: ['Japan'] }] },
    { headwords: [{ term: '日本' }], definitions: [{ dictionary: 'JMdict', headwordIndices: [0], entries: [] }] },
    { headwords: [{ term: '日本' }], definitions: [{ dictionary: 'JMdict', headwordIndices: [0], entries: [{ type: 'structured-content', content: { tag: 'div' } }] }] },
    { headwords: [{ term: '日本' }, { term: '本' }], definitions: [{ dictionary: 'JMdict', headwordIndices: [1], entries: ['book'] }] },
  ]
  for (const entry of variants) {
    const dom = fixture(true, { sendMessage: (_, callback) => callback({ result: { dictionaryEntries: [entry] } }) })
    try {
      observeImportLifecycle(observerOptions)
      dom.change()
      dom.disable(true)
      dom.disable(false)
      const result = await globalThis.__yomitanBenchmark.promise
      assert.match(result.error, /Lookup returned no definition/)
      assert.equal(result.firstLookup, null)
    } finally { dom.restore() }
  }
})

test('Hachidori uses production defaults and requires a raw glossary from the imported dictionary', async () => {
  for (const glossary of ['["Japan"]', '[]', '[{"type":"structured-content","content":{"tag":"div"}}]']) {
    const dom = fixture(false, { sendMessage: (_, callback) => callback({ ok: true, results: [{
      term: { expression: '日本', glossaries: [{ dictionary: 'JMdict', glossary }] },
    }] }) })
    try {
      observeImportLifecycle({ ...observerOptions, controlSelector: '#file', lookup: { ...observerOptions.lookup, projectId: 'hachidori', optionsContext: null } })
      dom.change()
      dom.disable(true)
      dom.disable(false)
      const result = await globalThis.__yomitanBenchmark.promise
      assert.deepEqual(dom.requests, [{ target: 'hoshidicts-offscreen', type: 'hd_lookup', requestId: 'benchmark-first-lookup', text: '日本' }])
      if (glossary === '["Japan"]') assert.equal(result.error, null)
      else assert.match(result.error, /Lookup returned no definition/)
    } finally { dom.restore() }
  }
})

test('each browser sends the query while validating its distinct expected expression', async () => {
  for (const projectId of ['yomitan', 'manabitan', 'owotan', 'hachidori']) {
    for (const expression of ['日本', 'にほん']) {
      const hachidori = projectId === 'hachidori'
      const response = hachidori ? { ok: true, results: [{ term: {
        expression, glossaries: [{ dictionary: 'JMdict', glossary: '["Japan"]' }],
      } }] } : definitionReply()
      if (!hachidori) response.result.dictionaryEntries[0].headwords[0].term = expression
      const dom = fixture(!hachidori, { sendMessage: (_, callback) => callback(response) })
      try {
        observeImportLifecycle({
          ...observerOptions, controlSelector: hachidori ? '#file' : '#button',
          lookup: { ...observerOptions.lookup, projectId, term: 'にほん', expectedExpression: '日本' },
        })
        dom.change()
        dom.disable(true)
        dom.disable(false)
        const result = await globalThis.__yomitanBenchmark.promise
        assert.equal(hachidori ? dom.requests[0].text : dom.requests[0].params.text, 'にほん')
        assert.equal(dom.requests.length, 1)
        if (expression === '日本') {
          assert.equal(result.error, null)
          assert.equal(result.firstLookup.probe, 'にほん')
        } else assert.match(result.error, /Lookup returned no definition for 日本/)
      } finally { dom.restore() }
    }
  }
})

test('browser imports reject conflicting query aliases before profile or browser setup', async () => {
  await assert.rejects(runBrowserImport({
    project: { id: 'yomitan' }, prepared: { extensionPath: 'not-used' },
    dataset: { path: 'not-used', expectedTitle: 'JMdict', termCount: 1, probe: { term: 'にほん', expression: '日本' }, probeTerm: '日本' },
  }), /probeTerm conflicts with the locked query/)
})

test('a stalled first lookup fails without retrying or discarding its latency', async () => {
  let reply
  const dom = fixture(true, { sendMessage: (_, callback) => { reply = callback } })
  try {
    observeImportLifecycle({ ...observerOptions, lookupTimeoutMs: 10 })
    dom.change()
    dom.disable(true)
    dom.disable(false)
    const result = await globalThis.__yomitanBenchmark.promise
    assert.match(result.error, /First lookup did not complete/)
    assert.equal(dom.requests.length, 1)
    assert.equal(result.firstLookupMs, null)
    assert.equal(result.firstLookup, null)
    reply(definitionReply())
    assert.equal(globalThis.__yomitanBenchmark.observation.lookupEndedAt, null)
  } finally { dom.restore() }
})

test('runtime errors fail the first lookup even when an entry-shaped response is present', async () => {
  const dom = fixture(true, { sendMessage: (_, callback) => {
    chrome.runtime.lastError = { message: 'The message port closed' }
    callback(definitionReply())
    delete chrome.runtime.lastError
  } })
  try {
    observeImportLifecycle(observerOptions)
    dom.change()
    dom.disable(true)
    dom.disable(false)
    const result = await globalThis.__yomitanBenchmark.promise
    assert.match(result.error, /First lookup failed: The message port closed/)
  } finally { dom.restore() }
})

test('a stalled verification closes its browser context before reporting the phase timeout', async () => {
  let rejectEvaluation
  const evaluation = new Promise((_, reject) => { rejectEvaluation = reject })
  let contextClosed = false
  await assert.rejects(withVerificationDeadline(() => evaluation, {
    projectId: 'yomitan',
    phase: 'restart verification',
    timeoutMs: 10,
    onTimeout: async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      contextClosed = true
      rejectEvaluation(new Error('Evaluation ended when the browser context closed'))
    },
  }), error => contextClosed && /yomitan: restart verification exceeded/.test(error.message))
})

test('verification preserves success and errors, and failed browser cleanup aborts the suite', async () => {
  const options = { projectId: 'owotan', phase: 'post-import verification', onTimeout: () => assert.fail('Unexpected timeout cleanup') }
  assert.equal(await withVerificationDeadline(() => 42, options), 42)
  await assert.rejects(withVerificationDeadline(() => { throw new Error('Wrong row count') }, options),
    /owotan: post-import verification: Wrong row count/)
  await assert.rejects(withVerificationDeadline(() => new Promise(() => {}), {
    ...options,
    timeoutMs: 10,
    onTimeout: () => { throw new Error('Could not close browser') },
  }), error => error.fatal === true && /browser cleanup failed/.test(error.message))
})

test('browser shutdown has its own two-minute deadline', () => {
  assert.equal(BROWSER_SHUTDOWN_TIMEOUT_MS, 120_000)
})

test('hung timeout cleanup has its own deadline and aborts the suite', { timeout: 500 }, async () => {
  await assert.rejects(withVerificationDeadline(() => new Promise(() => {}), {
    projectId: 'yomitan', phase: 'restart verification', timeoutMs: 5, cleanupTimeoutMs: 5,
    onTimeout: () => new Promise(() => {}),
  }), error => error.fatal === true && /browser cleanup failed/.test(error.message)
    && /Shutdown exceeded/.test(error.cause.message))
})

test('failed or stalled final shutdown remains fatal and requests available force cleanup', { timeout: 500 }, async () => {
  for (const [close, reason] of [
    [() => { throw new Error('Browser still running') }, 'Browser still running'],
    [() => new Promise(() => {}), 'Shutdown exceeded 0.005s'],
  ]) {
    let forced = false
    await assert.rejects(closeBrowserContext({ close, forceClose: () => { forced = true } }, {
      projectId: 'hachidori', timeoutMs: 5,
    }), error => forced && error.fatal === true
      && error.message === `hachidori: browser cleanup failed (${reason})` && error.cause.message === reason)
  }
})

test('browser target mismatch fails before profile or browser setup, preserving Chromium default', async () => {
  await assert.rejects(runBrowserImport({ project: { id: 'yomitan' }, prepared: { browser: 'firefox' } }),
    /prepared package targets firefox, not chromium/)
  await assert.rejects(runBrowserImport({ project: { id: 'yomitan' }, prepared: {}, browser: 'safari' }),
    /Unsupported benchmark browser: safari/)
})

test('Hachidori readiness observes the real handler and restores the page event prototype', () => {
  const keys = ['EventTarget', 'HTMLInputElement', '__yomitanBenchmarkInputReady', '__yomitanBenchmarkRestoreEvents']
  const saved = Object.fromEntries(keys.map(key => [key, globalThis[key]]))
  const calls = []
  class Target { addEventListener(...args) { calls.push({ target: this, args }) } }
  class Input extends Target { constructor(id) { super(); this.id = id } }
  globalThis.EventTarget = Target
  globalThis.HTMLInputElement = Input
  try {
    const original = Target.prototype.addEventListener
    observeHachidoriInputReadiness()
    new Input('other').addEventListener('change', () => {})
    assert.equal(globalThis.__yomitanBenchmarkInputReady, false)
    const file = new Input('import-file')
    const listener = () => {}
    file.addEventListener('change', listener, false)
    assert.equal(globalThis.__yomitanBenchmarkInputReady, true)
    assert.deepEqual(calls[1], { target: file, args: ['change', listener, false] })
    assert.equal(globalThis.__yomitanBenchmarkRestoreEvents(), true)
    assert.equal(Target.prototype.addEventListener, original)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
})

test('Firefox Hachidori readiness awaits the existing production module without re-running its handlers', async () => {
  const keys = ['chrome', 'document', 'HTMLInputElement', '__yomitanBenchmarkSettingsModuleReady', '__yomitanBenchmarkTestInput', '__yomitanBenchmarkTestModuleStarts', '__yomitanBenchmarkTestHandlersAttached']
  const saved = Object.fromEntries(keys.map(key => [key, globalThis[key]]))
  class Input {}
  const input = new Input()
  globalThis.HTMLInputElement = Input
  globalThis.document = { querySelector: selector => selector === '#import-file' ? input : null }
  globalThis.__yomitanBenchmarkTestInput = input
  globalThis.__yomitanBenchmarkTestModuleStarts = 0
  globalThis.__yomitanBenchmarkTestHandlersAttached = false
  const source = `
    globalThis.__yomitanBenchmarkTestModuleStarts++
    export function element(id) { return id === 'import-file' ? globalThis.__yomitanBenchmarkTestInput : null }
    export function send() {}
    await new Promise(resolve => setTimeout(resolve, 10))
    globalThis.__yomitanBenchmarkTestHandlersAttached = true
  `
  const moduleUrl = `data:text/javascript,${encodeURIComponent(source)}`
  const requests = []
  globalThis.chrome = { runtime: { getURL(path) { requests.push(path); return moduleUrl } } }
  const page = { evaluate: (fn, argument) => fn(argument) }
  try {
    const pageModule = import(moduleUrl)
    await waitForHachidoriSettingsModule(page)
    await pageModule
    await waitForHachidoriSettingsModule(page)
    assert.equal(globalThis.__yomitanBenchmarkTestModuleStarts, 1)
    assert.equal(globalThis.__yomitanBenchmarkTestHandlersAttached, true)
    assert.equal(globalThis.__yomitanBenchmarkSettingsModuleReady, true)
    assert.deepEqual(requests, ['settings.js', 'settings.js'])

    delete globalThis.__yomitanBenchmarkSettingsModuleReady
    globalThis.chrome.runtime.getURL = () => `data:text/javascript,${encodeURIComponent('throw new Error("Production settings initialization failed")')}`
    await assert.rejects(waitForHachidoriSettingsModule(page), /Production settings initialization failed/)
    assert.equal(globalThis.__yomitanBenchmarkSettingsModuleReady, undefined)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
})

test('startup state distinguishes missing handler observation from a stalled production engine', () => {
  const keys = ['window', 'document', '__yomitanBenchmarkInputReady', '__yomitanBenchmarkRestoreEvents', '__yomitanBenchmarkSettingsModuleReady', '__yomitanBenchmarkStartupStatus']
  const saved = Object.fromEntries(keys.map(key => [key, globalThis[key]]))
  globalThis.window = { location: { href: 'moz-extension://test/settings.html' }, chrome: { runtime: { id: 'hachi@test' } } }
  globalThis.document = { readyState: 'complete', querySelector: selector => selector === '#import-file'
    ? { disabled: false } : selector === '#engine-status' ? { textContent: ' Engine loading ' } : null }
  try {
    for (const key of keys.slice(2)) delete globalThis[key]
    const missing = readSettingsStartupState({ fileSelector: '#import-file', controlSelector: '#import-file' })
    assert.equal(missing.inputAttached, true)
    assert.equal(missing.readyState, 'complete')
    assert.equal(missing.inputObserverInstalled, false)
    assert.equal(missing.inputHandlerObserved, null)
    assert.equal(missing.settingsModuleCompleted, false)
    globalThis.__yomitanBenchmarkSettingsModuleReady = true
    globalThis.__yomitanBenchmarkStartupStatus = { ok: true, ready: false, loading: true, error: null }
    const stalled = readSettingsStartupState({ fileSelector: '#import-file', controlSelector: '#import-file' })
    assert.equal(stalled.settingsModuleCompleted, true)
    assert.deepEqual(stalled.engineStatus, { ok: true, ready: false, loading: true, error: null })
    assert.equal(stalled.engineStatusText, 'Engine loading')
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
})

test('additional Hachidori mode observation is Firefox-only and still requires complete ready mode evidence', async () => {
  const unusedPage = { evaluate: () => assert.fail('Chromium must not issue the additional Firefox mode query') }
  assert.equal(await readEngineMode(unusedPage, 'chromium'), null)
  await assert.rejects(readEngineMode(unusedPage), /explicit supported browser/)

  const savedChrome = globalThis.chrome
  const page = { evaluate: (fn, argument) => fn(argument) }
  const ready = { ok: true, ready: true, loading: false, storageBackend: 'idbfs', threaded: false }
  const requests = []
  let reply = ready
  globalThis.chrome = { runtime: { sendMessage: async request => { requests.push(request); return reply } } }
  try {
    for (const mode of [{ storageBackend: 'opfs', threaded: true }, { storageBackend: 'idbfs', threaded: true }, { storageBackend: 'idbfs', threaded: false }]) {
      reply = { ...ready, ...mode }
      assert.deepEqual(await readEngineMode(page, 'firefox'), mode)
    }
    for (const invalid of [
      { ok: false }, { ready: false }, { loading: true },
      { storageBackend: undefined }, { storageBackend: 'memory' }, { threaded: undefined }, { threaded: 'false' },
    ]) {
      reply = { ...ready, ...invalid }
      await assert.rejects(readEngineMode(page, 'firefox'), /did not report its ready storage and thread mode/)
    }
    assert.equal(requests.length, 10)
    assert.ok(requests.every(request => request.target === 'hoshidicts-offscreen' && request.type === 'hd_status' && request.requestId === 'benchmark-engine-mode'))
  } finally {
    if (savedChrome === undefined) delete globalThis.chrome
    else globalThis.chrome = savedChrome
  }
})

test('startup snapshot captures caught settings initialization failures before lazy import controls exist', () => {
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  globalThis.window = { location: { href: 'moz-extension://test/settings.html' }, chrome: { runtime: { id: 'manabitan@test' } } }
  globalThis.document = {
    title: 'Manabitan Settings', readyState: 'complete',
    documentElement: { dataset: { loaded: 'false', loadingError: 'true', loadingStalled: 'true' } },
    body: { hidden: false, textContent: `Settings\n${'x'.repeat(2000)}` },
    querySelector: selector => selector === '#startup-error-message' ? { textContent: ' Backend\n initialization failed ' }
      : selector === '#storage-runtime-check' ? { textContent: 'Settings startup failed before the backend became ready.' } : null,
  }
  try {
    const snapshot = readSettingsStartupState({ fileSelector: '#dictionary-import-file-input', controlSelector: '#dictionary-import-button' })
    assert.equal(snapshot.title, 'Manabitan Settings')
    assert.equal(snapshot.readyState, 'complete')
    assert.equal(snapshot.inputAttached, false)
    assert.equal(snapshot.dictionariesModalAttached, false)
    assert.equal(snapshot.loaded, 'false')
    assert.equal(snapshot.loadingError, 'true')
    assert.equal(snapshot.loadingStalled, 'true')
    assert.equal(snapshot.bodyHidden, false)
    assert.equal(snapshot.bodySummary.length, 1000, 'The snapshot must bound page text')
    assert.ok(snapshot.bodySummary.startsWith('Settings '))
    assert.equal(snapshot.startupErrorText, 'Backend initialization failed')
    assert.equal(snapshot.storageRuntimeCheckText, 'Settings startup failed before the backend became ready.')
  } finally {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  }
})

test('Manabitan readiness distinguishes pending and ready settings from the observed fatal backend startup state', () => {
  const savedDocument = globalThis.document
  const fileSelector = '#dictionary-import-file-input'
  const nodes = new Map()
  const dataset = {}
  globalThis.document = { documentElement: { dataset }, querySelector: selector => nodes.get(selector) ?? null }
  try {
    assert.equal(manabitanSettingsReady({ fileSelector }), false)
    dataset.loadingStalled = 'true'
    assert.equal(manabitanSettingsReady({ fileSelector }), false, 'Slow startup alone must not be treated as fatal')
    nodes.set(fileSelector, {})
    assert.equal(manabitanSettingsReady({ fileSelector }), true)
    assert.equal(manabitanSettingsReady({ fileSelector, requireLoaded: true }), false)
    dataset.loaded = 'true'
    assert.equal(manabitanSettingsReady({ fileSelector, requireLoaded: true }), true)

    delete dataset.loaded
    nodes.delete(fileSelector)
    dataset.loadingError = 'true'
    const failure = 'Manabitan failed to start the dictionary backend. error=Timed out waiting for backend ready signal after 15000ms.'
    nodes.set('#startup-error-message', { textContent: failure })
    nodes.set('#storage-runtime-check', { textContent: 'Settings startup failed before the backend became ready. error=Timed out waiting for backend ready signal after 15000ms.' })
    for (const requireLoaded of [false, true]) {
      assert.throws(() => manabitanSettingsReady({ fileSelector, requireLoaded }), error => error.message === failure)
    }
    nodes.set(fileSelector, {})
    dataset.loaded = 'true'
    assert.throws(() => manabitanSettingsReady({ fileSelector, requireLoaded: true }), /Timed out waiting for backend ready signal/, 'A fatal startup flag cannot be masked by attached controls')
    nodes.delete('#startup-error-message')
    assert.throws(() => manabitanSettingsReady({ fileSelector }), /Settings startup failed before the backend became ready/)
    nodes.delete('#storage-runtime-check')
    assert.throws(() => manabitanSettingsReady({ fileSelector }), /Manabitan reported a settings startup error/)
  } finally {
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  }
})

test('definition fingerprints preserve reading associations, structured content and duplicates', async () => {
  const dom = fixture()
  try {
    for (const projectId of ['manabitan', 'hachidori']) {
      const lookup = { ...observerOptions.lookup, projectId }
      const fingerprint = async rows => {
        const entries = rows.map(([reading, glossary]) => projectId === 'hachidori'
          ? { term: { expression: '日本', reading, glossaries: [{ dictionary: 'JMdict', glossary: JSON.stringify(glossary) }] } }
          : { headwords: [{ term: '日本', reading }], definitions: [{ dictionary: 'JMdict', headwordIndices: [0], entries: glossary }] })
        const response = projectId === 'hachidori' ? { ok: true, results: entries } : { result: { dictionaryEntries: entries } }
        return (await globalThis.__yomitanBenchmarkDefinitionEvidence(response, lookup)).definitionSha256
      }
      const a = ['にほん', [{ tag: 'span', content: 'Japan' }]]
      const equivalent = ['にほん', [{ content: 'Japan', tag: 'span' }]]
      const b = ['にっぽん', ['Nippon']]
      const expected = await fingerprint([a, a, b])
      assert.equal(await fingerprint([b, equivalent, a]), expected)
      assert.notEqual(await fingerprint([a, b, b]), expected)
      assert.notEqual(await fingerprint([a, a, ['にっぽん', ['Changed']]]), expected)
      assert.notEqual(await fingerprint([a, ['にっぽん', a[1]], ['にほん', b[1]]]), expected)
    }
  } finally { dom.restore() }
})

test('post-import and restart verification require definitions from the exact imported dictionary', async () => {
  const savedChrome = globalThis.chrome
  const savedValidator = globalThis.__yomitanBenchmarkDefinitionEvidence
  const savedWaiter = globalThis.__yomitanBenchmarkWaitForManabitanOptimization
  const page = { evaluate: (fn, argument) => fn(argument) }
  const dataset = { expectedTitle: 'JMdict', termCount: 10, probe: { term: 'にほん', expression: '日本' } }
  installDefinitionValidator()
  installManabitanOptimizationWaiter('67d2f09380ba42b75d699249bdacda90766807b8')
  try {
    for (const projectId of ['yomitan', 'manabitan', 'owotan', 'hachidori']) {
      for (const kind of ['valid', 'empty', 'wrong-dictionary', 'wrong-expression', 'wrong-count']) {
        const title = kind === 'wrong-dictionary' ? 'Other dictionary' : 'JMdict'
        const expression = kind === 'wrong-expression' ? '本' : '日本'
        const response = projectId === 'hachidori' ? { ok: true, results: [{ term: {
          expression, glossaries: [{ dictionary: title, glossary: kind === 'empty' ? '[]' : '["Japan"]' }],
        } }] } : { result: { dictionaryEntries: [{
          headwords: [{ term: expression }],
          definitions: [{ dictionary: title, headwordIndices: [0], entries: kind === 'empty' ? [] : ['Japan'] }],
        }] } }
        const count = kind === 'wrong-count' ? 9 : 10
        let termsRequest
        globalThis.chrome = {
          storage: { local: { get: async () => ({ dictionaryState: { dictionaries: [{ title: 'JMdict', termCount: count }] } }) } },
          runtime: {
            getURL: () => `data:text/javascript,${encodeURIComponent(`export class DictionaryWorker { async getDictionaryCounts() { return { counts: [{ terms: ${count} }] } } }`)}`,
            sendMessage(request, callback) {
              if (request.action === 'termsFind') termsRequest = request
              if (projectId === 'hachidori') {
                assert.deepEqual(request, {
                  target: 'hoshidicts-offscreen', type: 'hd_lookup', requestId: 'benchmark-verify', text: 'にほん',
                })
                return Promise.resolve(response)
              }
              const reply = request.action === 'getDictionaryInfo' ? { result: [{ title: 'JMdict' }] }
                : request.action === 'getDictionaryCounts' ? { result: { counts: [{ terms: count }] } }
                : request.action === 'optionsGetFull' ? { result: { profileCurrent: 0 } } : response
              callback(reply)
            },
          },
        }
        if (kind === 'valid') {
          const observed = await verifyImport(page, projectId, dataset)
          assert.equal(observed.definitionCount, 1)
          assert.equal(observed.entryCount, 1)
          assert.equal(observed.probe, 'にほん')
          if (projectId === 'manabitan') {
            assert.match(observed.optimizationUnavailableReason, /does not expose completion and outcome/)
            assert.deepEqual(termsRequest.params.details, {})
          }
        } else {
          await assert.rejects(verifyImport(page, projectId, dataset),
            kind === 'wrong-count' ? /row count mismatch/ : /Lookup returned no definition for 日本/)
        }
      }
    }
  } finally {
    if (savedChrome === undefined) delete globalThis.chrome
    else globalThis.chrome = savedChrome
    if (savedValidator === undefined) delete globalThis.__yomitanBenchmarkDefinitionEvidence
    else globalThis.__yomitanBenchmarkDefinitionEvidence = savedValidator
    if (savedWaiter === undefined) delete globalThis.__yomitanBenchmarkWaitForManabitanOptimization
    else globalThis.__yomitanBenchmarkWaitForManabitanOptimization = savedWaiter
  }
})
