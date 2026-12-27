// SPDX-License-Identifier: GPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { currentProtocol, getDatasetProbe } from '../bench/dataset.mjs'
import { executionOrder } from '../bench/system.mjs'

// These observations are synthetic. Only the public catalogs supply real lock metadata.
export const catalog = JSON.parse(await readFile(new URL('../bench/datasets.json', import.meta.url), 'utf8'))
export const projects = JSON.parse(await readFile(new URL('../bench/projects.json', import.meta.url), 'utf8'))
export const reviewedFixtureRevision = 'c'.repeat(40)

const ids = ['hoshidicts', 'yomitan', 'hachidori']

export function fixture() {
  const dataset = catalog[0]
  const run = {
    schemaVersion: 2, id: 'evidence-test-machine', createdAt: '2026-11-19T00:00:00.000Z',
    contributor: { name: 'Fixture', kind: 'local' },
    hardware: { label: 'Fixture machine', cpu: 'Fixture CPU', logicalCores: 2, memoryBytes: 8 * 1024 ** 3, architecture: 'x64' },
    os: { name: 'Fixture OS', release: '1' }, source: { suiteCommit: 'a'.repeat(40) },
    dataset: Object.fromEntries(['id', 'name', 'revision', 'sha256', 'bytes', 'termCount', 'sourceUrl'].map(key => [key, dataset[key]])),
    protocol: { id: 'import-first-lookup-v2', lookupTerm: dataset.probe.term, iterations: 3, warmups: 1, orderSeed: 42, headless: true, cachePolicy: 'fresh-database-warm-os-cache' },
    results: [],
  }
  const evidence = { id: run.id, preparations: {}, errors: {}, samples: [] }
  const samples = new Map()
  for (const id of ids) {
    const project = projects.find(project => project.id === id)
    const native = id === 'hoshidicts'
    const compiler = 'Fixture compiler'
    const version = native ? `${project.revision.slice(0, 12)} · ${compiler} · Release` : 'Fixture extension'
    const runtime = { name: native ? 'Native C++' : 'Chromium', version: native ? version : '159.0.8154.6' }
    const packageSha256 = 'b'.repeat(64)
    evidence.preparations[id] = {
      version, packageSha256,
      ...(native ? { build: { revision: project.revision, type: 'Release', compiler, flags: { CFLAGS: '', CXXFLAGS: '', LDFLAGS: '' } } }
        : { revision: project.revision, repository: project.repository,
          build: id === 'hachidori' ? { kind: 'upstream-vendored', command: null } : { kind: 'upstream-source', target: 'chrome' } }),
      path: '/PRIVATE_BUILD_PATH/source',
    }
    const rows = [-1, 0, 1, 2].map(round => ({
      project: id, round, warmup: round < 0,
      durationMs: 1000 + round, firstLookupMs: 20, importAndFirstLookupMs: 1020 + round,
      verified: true, runtime: { ...runtime },
      ...(native ? {
        termCount: dataset.termCount,
        validation: { verified: true, firstLookup: true, probe: dataset.probe.term, expectedExpression: dataset.probe.expression,
          queryMatches: 1, importedTermCount: dataset.termCount, persistedTermCount: dataset.termCount, title: dataset.expectedTitle, revision: dataset.revision },
      } : {
        observedRows: dataset.termCount, observedTitle: dataset.expectedTitle, browserVersion: runtime.version,
        timingBoundary: 'file-input-change-to-import-ui-ready', firstLookupTimingBoundary: 'import-ui-ready-to-first-definition-data-response',
        validation: { title: true, rowCount: true, lookup: true, restart: true, probe: dataset.probe.term,
          firstLookup: { probe: dataset.probe.term, entryCount: 1, definitionCount: 1 } }, diagnostics: [],
      }),
    }))
    samples.set(id, rows)
    run.results.push({ project: id, revision: project.revision, version, artifactSha256: packageSha256,
      runtime: { ...runtime }, status: 'ok', notes: [], samples: rows.slice(1).map(sample => ({
        iteration: sample.round + 1, durationMs: sample.durationMs, firstLookupMs: sample.firstLookupMs,
        importAndFirstLookupMs: sample.importAndFirstLookupMs, verified: true, termCount: dataset.termCount,
      })) })
  }
  // Seed 42 for these three projects, then one-position rotation per round.
  for (const [round, order] of [[-1, ['hachidori', 'yomitan', 'hoshidicts']], [0, ['hachidori', 'yomitan', 'hoshidicts']], [1, ['yomitan', 'hoshidicts', 'hachidori']], [2, ['hoshidicts', 'hachidori', 'yomitan']]]) {
    for (const id of order) evidence.samples.push(samples.get(id).find(sample => sample.round === round))
  }
  return { run, evidence }
}

export function partialFixture() {
  const { run, evidence } = fixture()
  const failed = run.results.find(result => result.project === 'yomitan')
  failed.status = 'failed'
  failed.error = 'A later lookup failed'
  failed.samples = failed.samples.slice(0, 1)
  evidence.errors.yomitan = '/PRIVATE_ERROR_PATH: fixture diagnostic'
  const unavailable = run.results.find(result => result.project === 'hachidori')
  unavailable.status = 'unavailable'
  unavailable.error = 'Preparation failed'
  unavailable.version = 'source build unavailable'
  unavailable.runtime = { name: 'Chromium', version: 'not run' }
  unavailable.samples = []
  delete unavailable.artifactSha256
  delete evidence.preparations.hachidori
  evidence.errors.hachidori = '/PRIVATE_BUILD_PATH: unavailable fixture'
  evidence.samples = evidence.samples.filter(sample => sample.project !== 'hachidori' && (sample.project !== 'yomitan' || sample.round < 1))
  return { run, evidence }
}

export function firefoxFixture() {
  const { run, evidence } = fixture()
  run.protocol.browser = 'firefox'
  const runtime = {
    name: 'Firefox', version: '153.0',
    automation: {
      library: 'selenium-webdriver', libraryVersion: '4.44.0',
      driver: 'geckodriver', driverVersion: '0.37.0', driverSha256: 'c'.repeat(64),
      executableSha256: 'd'.repeat(64), browserBuildId: '20261101010203',
      profileStrategy: 'in-place-temporary-addon-reinstall',
      preferences: { 'extensions.webextensions.keepStorageOnUninstall': true, 'extensions.webextensions.keepUuidOnUninstall': true },
    },
  }
  for (const result of run.results.filter(result => result.project !== 'hoshidicts')) {
    result.runtime = structuredClone(runtime)
    const prepared = evidence.preparations[result.project]
    prepared.browser = 'firefox'
    prepared.geckoAddonId = `${result.project}@example.invalid`
    prepared.minimumBrowserVersion = result.project === 'hachidori' ? '153.0' : '115.0'
    prepared.build.target = 'firefox'
    if (result.project === 'hachidori') prepared.build.command = 'python3 scripts/build-firefox.py --output-dir <prepared-extension>'
    for (const sample of evidence.samples.filter(sample => sample.project === result.project)) {
      sample.runtime = structuredClone(runtime)
      sample.browserVersion = runtime.version
      Object.assign(sample.validation, {
        expectedExpression: catalog[0].probe.expression, postImportDefinitionCount: 1, restartDefinitionCount: 1,
        extensionId: prepared.geckoAddonId, restartExtensionId: prepared.geckoAddonId, restartRuntime: structuredClone(runtime),
        ...(result.project === 'hachidori' ? { engineMode: Object.fromEntries(['before', 'afterImport', 'afterRestart']
          .map(phase => [phase, { storageBackend: 'idbfs', threaded: false }])) } : {}),
      })
    }
  }
  return { run, evidence }
}

export function currentFixture({ firefox = false, datasetIndex = 1, smoke = false } = {}) {
  const { run, evidence } = firefox ? firefoxFixture() : fixture()
  const dataset = catalog[datasetIndex]
  const { term, expression } = dataset.pairedProbe
  run.schemaVersion = 3
  Object.assign(evidence, { evidenceVersion: 3, suiteCommit: run.source.suiteCommit, protocolId: 'import-first-definition-v3' })
  run.dataset = Object.fromEntries(['id', 'name', 'revision', 'sha256', 'bytes', 'termCount', 'sourceUrl'].map(key => [key, dataset[key]]))
  Object.assign(run.protocol, {
    id: 'import-first-definition-v3', lookupTerm: term, expectedExpression: expression, iterations: smoke ? 1 : 3, warmups: 0, settleMs: 5000,
  })
  for (const result of run.results) {
    result.samples = result.samples.slice(0, run.protocol.iterations)
    for (const sample of result.samples) Object.assign(sample, { settleDurationMs: 5001, termCount: dataset.termCount })
    if (result.project !== 'hoshidicts') evidence.preparations[result.project].browser = firefox ? 'firefox' : 'chromium'
    if (result.project === 'yomitan') {
      evidence.preparations.yomitan.build.command = `npm ci && npm run license-report:html && npm run build -- --target ${firefox ? 'firefox' : 'chrome'} --version 0.0.0`
    }
  }
  evidence.samples = evidence.samples.filter(sample => !sample.warmup && sample.round < run.protocol.iterations)
  for (const sample of evidence.samples) {
    sample.settleDurationMs = 5001
    const validation = sample.validation
    Object.assign(validation, { probe: term, expectedExpression: expression })
    if (sample.project === 'hoshidicts') {
      sample.termCount = dataset.termCount
      Object.assign(validation, {
        importedTermCount: dataset.termCount, persistedTermCount: dataset.termCount,
        title: dataset.expectedTitle, revision: dataset.revision,
      })
    } else {
      sample.observedRows = dataset.termCount
      sample.observedTitle = dataset.expectedTitle
      validation.firstLookup.probe = term
      Object.assign(validation, {
        postImportDefinitionCount: 1, restartDefinitionCount: 1, restartRuntime: structuredClone(sample.runtime),
      })
    }
  }
  return { run, evidence }
}

export function storageFixture({ manabitan = false, ...options } = {}) {
  const { run, evidence } = currentFixture(options)
  if (manabitan) {
    const project = projects.find(project => project.id === 'manabitan')
    const revision = 'd'.repeat(40)
    const result = run.results.find(result => result.project === 'yomitan')
    run.results = [Object.assign(result, { project: project.id, revision })]
    evidence.preparations = { manabitan: Object.assign(evidence.preparations.yomitan, { revision, repository: project.repository }) }
    evidence.samples = evidence.samples.filter(sample => sample.project === 'yomitan')
    for (const sample of evidence.samples) sample.project = project.id
  }
  run.schemaVersion = 4
  run.protocol.id = 'import-first-definition-storage-v4'
  run.protocol.storageMetric = 'targeted-persistent-bytes-v1'
  Object.assign(evidence, { evidenceVersion: 4, protocolId: run.protocol.id })
  for (const sample of evidence.samples) {
    const native = sample.project === 'hoshidicts'
    const baseline = native ? { dictionaryFilesBytes: 0 } : { extensionLocalBytes: 50, originStorageBytes: 100 }
    const final = native ? { dictionaryFilesBytes: 100_000 } : { extensionLocalBytes: 75, originStorageBytes: 2_000_075 }
    const baselineBytes = Object.values(baseline).reduce((sum, value) => sum + value, 0)
    const finalBytes = Object.values(final).reduce((sum, value) => sum + value, 0)
    const unavailableManabitan = sample.project === 'manabitan'
    const adapter = native ? 'native-dictionary-files' : `${run.protocol.browser ?? 'chromium'}-extension-origin`
    sample.storageMeasurement = {
      status: unavailableManabitan ? 'unavailable' : 'measured',
      method: 'targeted-persistent-bytes-v1',
      adapter,
      ...(unavailableManabitan ? { reason: 'background-optimization-completion-unobservable' } : {
        baselineBytes, finalBytes, deltaBytes: finalBytes - baselineBytes,
        quiescenceMs: 750, stablePolls: 4, components: { baseline, final },
        ...(!native ? { liveSettling: { components: final, quiescenceMs: 1000, stablePolls: 4 } } : {}),
      }),
      ...(unavailableManabitan ? { diagnostic: { status: 'diagnostic-only',
        adapter, baselineBytes, finalBytes, deltaBytes: finalBytes - baselineBytes,
        quiescenceMs: 750, stablePolls: 4, components: { baseline, final },
        liveSettling: { components: final, quiescenceMs: 11_250, stablePolls: 45 } } } : {}),
    }
    sample.storageStatus = unavailableManabitan ? 'unavailable' : 'measured'
    if (unavailableManabitan) {
      sample.storageUnavailableReason = 'background-optimization-completion-unobservable'
      sample.storageBaselineBytes = baselineBytes
      sample.storageFinalBytes = finalBytes
      sample.validation.optimizationCompletion = { afterImport: 'Completion is not exposed.', afterRestart: 'Completion is not exposed.' }
    } else sample.storageBytes = finalBytes - baselineBytes
    const result = run.results.find(result => result.project === sample.project)
    const published = result.samples[sample.round]
    published.storageStatus = sample.storageStatus
    if (unavailableManabitan) {
      published.storageUnavailableReason = sample.storageUnavailableReason
      published.storageBaselineBytes = baselineBytes
      published.storageFinalBytes = finalBytes
    } else {
      published.storageBytes = sample.storageBytes
    }
  }
  return { run, evidence }
}

export function reviewedManabitanFixture(options = {}) {
  const { run, evidence } = storageFixture({ manabitan: true, ...options })
  const [result] = run.results
  result.revision = evidence.preparations.manabitan.revision = reviewedFixtureRevision
  for (const [index, sample] of evidence.samples.entries()) {
    const { method, diagnostic } = sample.storageMeasurement
    const { liveSettling, ...settledStorage } = diagnostic
    sample.storageMeasurement = { ...settledStorage, method, status: 'measured', liveSettling: { ...liveSettling, quiescenceMs: 750, stablePolls: 4 } }
    for (const item of [sample, result.samples[index]]) {
      delete item.storageUnavailableReason
      delete item.storageBaselineBytes
      delete item.storageFinalBytes
      Object.assign(item, { storageStatus: 'measured', storageBytes: diagnostic.deltaBytes })
    }
    const generationId = `imported-generation-${index + 1}`
    const receipt = {
      dictionaryTitle: sample.observedTitle, generationId, strategyVersion: 'fastcover-f18-level3-16k-w64k-v3-raw-entry',
      phase: 'no-gain', indexReady: true, backendPending: false, workerPending: false, lookupWarmError: null,
    }
    delete sample.validation.optimizationCompletion
    sample.validation.maintenanceObservation = {
      dictionaryTitle: sample.observedTitle, generationId, restartGenerationId: generationId,
      afterImport: { ...receipt }, afterRestart: { ...receipt },
    }
  }
  return { run, evidence }
}

export function publicationFixture({ id = 'publication-fixture', projectIds = ids, reviewed = false, ...options } = {}) {
  const { run, evidence } = storageFixture(options)
  if (projectIds.includes('manabitan')) {
    const manabitan = reviewed ? reviewedManabitanFixture(options) : storageFixture({ ...options, manabitan: true })
    run.results.push(...manabitan.run.results)
    Object.assign(evidence.preparations, manabitan.evidence.preparations)
    evidence.samples.push(...manabitan.evidence.samples)
  }
  run.results = projectIds.map(id => run.results.find(result => result.project === id))
  evidence.preparations = Object.fromEntries(projectIds.map(id => [id, evidence.preparations[id]]))
  evidence.samples = Array.from({ length: run.protocol.iterations }, (_, round) =>
    executionOrder(projectIds, run.protocol.orderSeed, round).map(id => evidence.samples.find(sample => sample.round === round && sample.project === id))).flat()

  const { term, expression } = getDatasetProbe(catalog.find(dataset => dataset.id === run.dataset.id), currentProtocol)
  run.id = evidence.id = id
  run.source.evidenceVersion = evidence.evidenceVersion = 5
  Object.assign(run.protocol, { id: currentProtocol, lookupTerm: term, expectedExpression: expression })
  evidence.protocolId = currentProtocol
  for (const { project, validation } of evidence.samples) {
    const definitionSha256 = 'a'.repeat(64)
    const definitionCount = validation.firstLookup.definitionCount ?? 1
    const fingerprint = { definitionCount, definitionSha256 }
    Object.assign(validation, { probe: term, expectedExpression: expression, archiveFingerprint: fingerprint })
    if (project === 'hoshidicts') {
      validation.firstLookupFingerprint = { ...fingerprint }
      validation.restartFingerprint = { ...fingerprint }
    } else {
      Object.assign(validation.firstLookup, { probe: term, definitionSha256 })
      validation.postImportDefinitionSha256 = validation.restartDefinitionSha256 = definitionSha256
    }
  }
  return { run, evidence }
}
