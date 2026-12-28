// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { evidenceForPublication, verifyEvidence } from '../scripts/verify-evidence.mjs'
import { loadPublishedResults } from '../scripts/validate.mjs'
import { maintenanceReceiptRevisions } from '../lib/manabitan-maintenance.mjs'
import {
  catalog, projects, reviewedFixtureRevision, fixture, partialFixture, firefoxFixture,
  currentFixture, storageFixture, reviewedManabitanFixture, publicationFixture,
} from './evidence-fixtures.mjs'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/verify-evidence.mjs', import.meta.url))

const freeze = value => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

test('v3 requires no warm-ups and accepts a verified paired run or an unpublishable smoke run', () => {
  for (const firefox of [false, true]) for (const smoke of [false, true]) {
    const { run, evidence } = currentFixture({ firefox, smoke })
    const summary = verifyEvidence(run, evidence)
    assert.equal(summary.complete, true)
    assert.equal(summary.warmupSamples, 0)
    assert.equal(summary.measuredSamples, smoke ? 3 : 9)
    assert.equal(summary.publishable, !smoke)
  }
})

test('v3 verifies the probe, excluded settle time, production command and definition persistence', () => {
  for (const [mutate, expected] of [
    [({ run }) => { run.protocol.lookupTerm = '大阪府' }, /lookup term/i],
    [({ run }) => { run.protocol.expectedExpression = '大阪府' }, /expression/i],
    [({ run }) => { run.protocol.settleMs = 4000 }, /settleMs/],
    [({ evidence }) => { delete evidence.samples[0].settleDurationMs }, /settle/],
    [({ evidence }) => { evidence.samples[0].settleDurationMs = 4999 }, /settle/],
    [({ evidence }) => { evidence.samples[0].settleDurationMs = 60_001 }, /settle/],
    [({ evidence }) => { evidence.samples[0].settleDurationMs = 5002 }, /settle/],
    [({ evidence }) => { evidence.samples[0].importAndFirstLookupMs += 5001 }, /paired sample durations/],
    [({ evidence }) => { evidence.samples[0].warmup = true }, /rounds/],
    [({ evidence }) => { delete evidence.samples[0].validation.restartRuntime }, /restarted runtime/],
    [({ evidence }) => { evidence.samples[0].validation.restartRuntime.version = 'different' }, /restarted runtime/],
    [({ evidence }) => { delete evidence.samples[0].validation.postImportDefinitionCount }, /definition validation/],
    [({ evidence }) => { evidence.samples[0].validation.restartDefinitionCount = 0 }, /definition validation/],
    [({ evidence }) => { delete evidence.samples.find(sample => sample.project === 'hoshidicts').validation.expectedExpression }, /expected expression/],
    [({ evidence }) => { delete evidence.preparations.yomitan.build.command }, /production browser build/],
    [({ evidence }) => { evidence.preparations.yomitan.build.command = 'custom command' }, /production browser build/],
  ]) {
    const input = currentFixture()
    mutate(input)
    assert.throws(() => verifyEvidence(input.run, input.evidence), expected)
  }
})

test('v3 OwOtan evidence checks its engine build command and compiler version', () => {
  const { run, evidence } = currentFixture()
  const result = run.results.find(result => result.project === 'yomitan')
  const preparation = evidence.preparations.yomitan
  const project = projects.find(project => project.id === 'owotan')
  run.results = [Object.assign(result, { project: project.id, revision: project.revision })]
  evidence.preparations = { owotan: Object.assign(preparation, { revision: project.revision, repository: project.repository }) }
  evidence.samples = evidence.samples.filter(sample => sample.project === 'yomitan')
  for (const sample of evidence.samples) sample.project = project.id
  Object.assign(preparation.build, { engineCommand: 'npm run build:hoshidicts', emscripten: '7.0.0' })
  assert.equal(verifyEvidence(run, evidence).complete, true)
  preparation.build.emscripten = 'unknown'
  assert.throws(() => verifyEvidence(run, evidence), /Emscripten version/)
  preparation.build.emscripten = '7.0.0'
  delete preparation.build.engineCommand
  assert.throws(() => verifyEvidence(run, evidence), /engine build command/)
})

test('v4 storage evidence binds measured dictionary growth to adapter components and public samples', () => {
  for (const firefox of [false, true]) {
    const { run, evidence } = storageFixture({ firefox })
    assert.equal(verifyEvidence(run, evidence).publishable, true)
    for (const [mutate, expected] of [
      [({ run }) => { run.protocol.storageMetric = 'unknown' }, /storageMetric/],
      [({ evidence }) => { delete evidence.samples[0].storageMeasurement }, /targeted storage/],
      [({ evidence }) => { evidence.samples[0].storageMeasurement.adapter = 'wrong' }, /adapter identity/],
      [({ evidence }) => { evidence.samples[0].storageMeasurement.deltaBytes += 1 }, /inconsistent/],
      [({ evidence }) => { evidence.samples[0].storageMeasurement.components.final.originStorageBytes += 1 }, /component evidence/],
      [({ evidence }) => { evidence.samples[0].storageMeasurement.stablePolls = 1 }, /quiescence evidence/],
      [({ evidence }) => { evidence.samples[0].storageBytes = 0 }, /positive, measured byte count|storage bytes/],
      [({ run }) => { delete run.results[0].samples[0].storageBytes }, /storageBytes/],
    ]) {
      const input = storageFixture({ firefox })
      mutate(input)
      assert.throws(() => verifyEvidence(input.run, input.evidence), expected)
    }
  }
})

test('v4 storage settling follows the poll cadence and timeout for each observation stage', () => {
  for (const [project, stage, change, expected] of [
    ['yomitan', 'restarted', { quiescenceMs: 749 }, /storage quiescence evidence/],
    ['yomitan', 'restarted', { stablePolls: 5, quiescenceMs: 999 }, /storage quiescence evidence/],
    ['yomitan', 'live', { quiescenceMs: 15_001 }, /live post-import storage settling/],
    ['yomitan', 'live', { quiescenceMs: 749 }, /live post-import storage settling/],
    ['hoshidicts', 'native', { quiescenceMs: 749 }, /storage quiescence evidence/],
    ['hoshidicts', 'native', { liveSettling: { quiescenceMs: 750, stablePolls: 4 } }, /incompatible adapter/],
    ['manabitan', 'restarted', { quiescenceMs: 749 }, /diagnostic storage observation/],
    ['manabitan', 'live', { quiescenceMs: 10_999 }, /diagnostic storage observation/],
    ['manabitan', 'live', { stablePolls: 44 }, /diagnostic storage observation/],
    ['manabitan', 'live', { stablePolls: 46, quiescenceMs: 11_249 }, /diagnostic storage observation/],
  ]) {
    const { run, evidence } = storageFixture({ manabitan: project === 'manabitan', smoke: true })
    const measurement = evidence.samples.find(sample => sample.project === project).storageMeasurement
    const observation = measurement.diagnostic ?? measurement
    Object.assign(stage === 'live' ? observation.liveSettling : observation, change)
    assert.throws(() => verifyEvidence(run, evidence), expected)
  }
})

test('an extra stable reading fits when the elapsed observation window includes its interval', () => {
  const { run, evidence } = storageFixture({ manabitan: true, smoke: true })
  const measurement = evidence.samples.find(sample => sample.project === 'manabitan').storageMeasurement
  Object.assign(measurement.diagnostic.liveSettling, { stablePolls: 46, quiescenceMs: 11_250 })
  assert.equal(verifyEvidence(run, evidence).consistent, true)
})

test('v4 unavailable storage reasons and diagnostics belong to the adapter that produced them', () => {
  for (const [project, reason, expected] of [
    ['yomitan', 'adapter-storage-api-unavailable', null],
    ['yomitan', 'storage-quiescence-unavailable', null],
    ['yomitan', 'native-dictionary-bytes-unavailable', /storage unavailable reason/],
    ['yomitan', 'background-optimization-completion-unobservable', /storage unavailable reason/],
    ['hoshidicts', 'native-dictionary-bytes-unavailable', null],
    ['hoshidicts', 'storage-quiescence-unavailable', null],
    ['hoshidicts', 'adapter-storage-api-unavailable', /storage unavailable reason/],
    ['manabitan', 'storage-quiescence-unavailable', /storage unavailable reason/],
  ]) {
    const { run, evidence } = storageFixture({ manabitan: project === 'manabitan', smoke: true })
    const sample = evidence.samples.find(sample => sample.project === project)
    const published = run.results.find(result => result.project === project).samples[0]
    const { adapter, method } = sample.storageMeasurement
    sample.storageMeasurement = { status: 'unavailable', adapter, method, reason }
    for (const item of [sample, published]) {
      delete item.storageBytes
      delete item.storageBaselineBytes
      delete item.storageFinalBytes
      Object.assign(item, { storageStatus: 'unavailable', storageUnavailableReason: reason })
    }
    if (expected) {
      published.storageUnavailableReason = project === 'manabitan'
        ? 'background-optimization-completion-unobservable' : 'storage-quiescence-unavailable'
      assert.throws(() => verifyEvidence(run, evidence), expected)
    } else {
      assert.equal(verifyEvidence(run, evidence).complete, true)
      sample.storageMeasurement.diagnostic = null
      assert.throws(() => verifyEvidence(run, evidence), /diagnostic storage observation/)
    }
  }
})

test('v4 Manabitan diagnostic bytes cannot qualify as measured storage', () => {
  for (const firefox of [false, true]) {
    const { run, evidence } = storageFixture({ manabitan: true, firefox, smoke: true })
    const [sample] = evidence.samples
    const published = run.results[0].samples[0]
    const storage = sample.storageMeasurement
    const { diagnostic } = storage
    assert.equal(verifyEvidence(run, evidence).complete, true)

    diagnostic.adapter = firefox ? 'chromium-extension-origin' : 'firefox-extension-origin'
    assert.throws(() => verifyEvidence(run, evidence), /diagnostic storage observation/)
    diagnostic.adapter = storage.adapter

    storage.deltaBytes = diagnostic.deltaBytes
    assert.throws(() => verifyEvidence(run, evidence), /cannot claim measured bytes/)
    delete storage.deltaBytes

    delete storage.diagnostic
    assert.throws(() => verifyEvidence(run, evidence), /public diagnostic storage bytes lack matching evidence/)
    for (const item of [sample, published]) {
      delete item.storageBaselineBytes
      delete item.storageFinalBytes
    }
    assert.equal(verifyEvidence(run, evidence).complete, true)

    sample.storageMeasurement = { ...diagnostic, method: storage.method, status: 'measured' }
    delete sample.storageUnavailableReason
    Object.assign(sample, { storageStatus: 'measured', storageBytes: diagnostic.deltaBytes })
    assert.throws(() => verifyEvidence(run, evidence), /storage must remain unqualified/)
  }
})

test('published evidence preserves matching glossary fingerprints when recorded', () => {
  const { run, evidence } = storageFixture()
  const sample = evidence.samples.find(item => item.project === 'yomitan')
  const validation = sample.validation
  const hash = 'a'.repeat(64)
  validation.firstLookup.definitionSha256 = hash
  validation.postImportDefinitionSha256 = hash
  validation.restartDefinitionSha256 = hash
  assert.equal(verifyEvidence(run, evidence).complete, true)
  const retained = evidenceForPublication(evidence).samples.find(item => item.project === 'yomitan').validation
  assert.deepEqual([retained.firstLookup.definitionSha256, retained.postImportDefinitionSha256, retained.restartDefinitionSha256], [hash, hash, hash])
  validation.restartDefinitionSha256 = 'b'.repeat(64)
  assert.throws(() => verifyEvidence(run, evidence), /fingerprints must match/)
  delete validation.restartDefinitionSha256
  assert.throws(() => verifyEvidence(run, evidence), /fingerprints must match/)
  delete validation.postImportDefinitionSha256
  delete validation.firstLookup.definitionSha256
  assert.equal(verifyEvidence(run, evidence).complete, true)
  validation.restartDefinitionCount++
  assert.throws(() => verifyEvidence(run, evidence), /definition validation/)
})

test('runs declaring archive verification require the new evidence and fingerprints for every client', () => {
  const { run, evidence } = storageFixture()
  run.source.evidenceVersion = 5
  assert.throws(() => verifyEvidence(run, evidence), /protocol or suite revision/)
  evidence.evidenceVersion = 5
  for (const sample of evidence.samples) {
    const validation = sample.validation
    const definitionSha256 = 'a'.repeat(64)
    const expected = { definitionCount: validation.firstLookup.definitionCount ?? 1, definitionSha256 }
    validation.archiveFingerprint = expected
    if (sample.project === 'hoshidicts') {
      validation.firstLookupFingerprint = expected
      validation.restartFingerprint = expected
    } else {
      validation.firstLookup.definitionSha256 = definitionSha256
      validation.postImportDefinitionSha256 = definitionSha256
      validation.restartDefinitionSha256 = definitionSha256
    }
  }
  assert.equal(verifyEvidence(run, evidenceForPublication(evidence)).complete, true)
  // Both protocols use the storage schema, but each has its own locked query.
  run.protocol.id = evidence.protocolId = 'import-first-definition-storage-v5'
  assert.throws(() => verifyEvidence(run, evidence), /lookup term differs/)
  run.protocol.lookupTerm = run.protocol.expectedExpression = '遠'
  assert.throws(() => verifyEvidence(run, evidence), /validation query differs/)
  for (const { project, validation } of evidence.samples) {
    validation.probe = validation.expectedExpression = '遠'
    if (project !== 'hoshidicts') {
      validation.firstLookup.probe = '遠'
      // Different grouping across engines is allowed.
      validation.firstLookup.entryCount = 2
    }
  }
  assert.equal(verifyEvidence(run, evidenceForPublication(evidence)).publishable, true)
  for (const id of ['hoshidicts', 'hachidori', 'yomitan']) {
    const missing = structuredClone(evidence)
    const sample = missing.samples.find(sample => sample.project === id)
    delete sample.validation.archiveFingerprint
    delete sample.validation.firstLookupFingerprint
    delete sample.validation.restartFingerprint
    assert.throws(() => verifyEvidence(run, missing), /archive fingerprint/)
  }
})

test('the current protocol cannot drop its evidence version or downgrade the companion', () => {
  const { run, evidence } = publicationFixture()
  delete run.source.evidenceVersion
  assert.throws(() => verifyEvidence(run, evidence), /require archive evidence version 5/)
  run.source.evidenceVersion = 5
  evidence.evidenceVersion = 4
  assert.throws(() => verifyEvidence(run, evidence), /protocol or suite revision/)
})

test('published native evidence retains both observed fingerprints and rejects missing or contradictory values', () => {
  const { run, evidence } = storageFixture()
  const validation = evidence.samples.find(item => item.project === 'hoshidicts').validation
  const expected = { definitionCount: 2, definitionSha256: 'a'.repeat(64) }
  const fields = ['archiveFingerprint', 'firstLookupFingerprint', 'restartFingerprint']
  for (const key of fields) validation[key] = { ...expected, localPath: '/fixture.zip' }
  const published = evidenceForPublication(evidence)
  assert.equal(verifyEvidence(run, published).complete, true)
  for (const key of fields) {
    assert.deepEqual(published.samples.find(item => item.project === 'hoshidicts').validation[key], expected)
    delete validation[key]
    assert.throws(() => verifyEvidence(run, evidence), /native lookups must match/)
    validation[key] = { ...expected, definitionCount: 1 }
    assert.throws(() => verifyEvidence(run, evidence), /native lookups must match/)
    validation[key] = { ...expected, definitionSha256: 'b'.repeat(64) }
    assert.throws(() => verifyEvidence(run, evidence), /native lookups must match/)
    validation[key] = { ...expected }
  }
})

test('published evidence checks all three responses against the recorded archive', () => {
  const { run, evidence } = storageFixture()
  const validation = evidence.samples.find(item => item.project === 'yomitan').validation
  const digest = 'a'.repeat(64)
  const expected = { definitionCount: validation.firstLookup.definitionCount, definitionSha256: digest }
  validation.archiveFingerprint = { ...expected, localPath: '/fixture.zip' }
  validation.firstLookup.definitionSha256 = digest
  validation.postImportDefinitionSha256 = digest
  validation.restartDefinitionSha256 = digest
  const published = evidenceForPublication(evidence)
  assert.equal(verifyEvidence(run, published).complete, true)
  assert.deepEqual(published.samples.find(item => item.project === 'yomitan').validation.archiveFingerprint, expected)
  validation.archiveFingerprint.definitionSha256 = 'b'.repeat(64)
  assert.throws(() => verifyEvidence(run, evidence), /differs from the archive fingerprint/)
  validation.archiveFingerprint = { ...expected, definitionCount: expected.definitionCount + 1 }
  assert.throws(() => verifyEvidence(run, evidence), /differs from the archive fingerprint/)
})

test('reviewing a revision preserves earlier timing and diagnostic-only storage evidence', t => {
  const { run, evidence } = storageFixture({ manabitan: true })
  const [result] = run.results
  result.revision = evidence.preparations.manabitan.revision = reviewedFixtureRevision
  maintenanceReceiptRevisions.add(reviewedFixtureRevision)
  t.after(() => maintenanceReceiptRevisions.delete(reviewedFixtureRevision))
  assert.equal(verifyEvidence(run, evidence).publishable, true)
  assert.equal(verifyEvidence(run, evidenceForPublication(evidence)).publishable, true)
  const [sample] = evidence.samples
  sample.validation.maintenanceObservation = {}
  assert.throws(() => verifyEvidence(run, evidence), /optimizer completion visibility/)
  delete sample.validation.maintenanceObservation
  delete sample.validation.optimizationCompletion
  assert.throws(() => verifyEvidence(run, evidence), /optimizer completion visibility/)
})

test('v4 reviewed Manabitan storage requires a settled receipt for the same imported generation before and after restart', t => {
  const fixture = reviewedManabitanFixture()
  assert.throws(() => verifyEvidence(fixture.run, fixture.evidence), /storage must remain unqualified/)
  maintenanceReceiptRevisions.add(reviewedFixtureRevision)
  t.after(() => maintenanceReceiptRevisions.delete(reviewedFixtureRevision))
  for (const firefox of [false, true]) {
    const { run, evidence } = reviewedManabitanFixture({ firefox })
    assert.equal(verifyEvidence(run, evidence).publishable, true)
    for (const mutate of [
      observation => { observation.dictionaryTitle = 'Different dictionary' },
      observation => { observation.generationId = null },
      observation => { observation.restartGenerationId = 'new-generation' },
      observation => { observation.afterImport.dictionaryTitle = 'Different dictionary' },
      observation => { observation.afterImport.generationId = 'wrong-generation' },
      observation => { observation.afterImport.phase = 'reclaim' },
      observation => { observation.afterImport.phase = 'failed' },
      observation => { observation.afterImport.indexReady = false },
      observation => { observation.afterRestart = null },
      observation => { observation.afterRestart.generationId = 'wrong-generation' },
      observation => { observation.afterRestart.phase = 'completed' },
      observation => { observation.afterRestart.strategyVersion = 'prior-strategy' },
      observation => { observation.afterRestart.backendPending = true },
      observation => { observation.afterRestart.workerPending = true },
      observation => { observation.afterRestart.lookupWarmError = 'warming failed' },
      observation => { delete observation.afterRestart.lookupWarmError },
    ]) {
      const input = reviewedManabitanFixture({ firefox })
      mutate(input.evidence.samples[0].validation.maintenanceObservation)
      assert.throws(() => verifyEvidence(input.run, input.evidence), /maintenance observation|maintenance receipt/)
    }
  }
})

test('v4 reviewed Manabitan can report unavailable storage with incomplete observations', t => {
  maintenanceReceiptRevisions.add(reviewedFixtureRevision)
  t.after(() => maintenanceReceiptRevisions.delete(reviewedFixtureRevision))
  const { run, evidence } = reviewedManabitanFixture({ smoke: true })
  const [sample] = evidence.samples
  const [published] = run.results[0].samples
  const { adapter, method } = sample.storageMeasurement
  const reason = 'storage-quiescence-unavailable'
  sample.storageMeasurement = { adapter, method, status: 'unavailable', reason }
  for (const item of [sample, published]) {
    delete item.storageBytes
    Object.assign(item, { storageStatus: 'unavailable', storageUnavailableReason: reason })
  }
  Object.assign(sample.validation.maintenanceObservation, { restartGenerationId: 'new-generation', afterRestart: null })
  assert.equal(verifyEvidence(run, evidence).consistent, true)
  Object.assign(sample.validation.maintenanceObservation, { generationId: null, restartGenerationId: null, afterImport: null })
  assert.equal(verifyEvidence(run, evidence).consistent, true)
})

test('a published measured Manabitan result needs a valid retained sidecar', async t => {
  maintenanceReceiptRevisions.add(reviewedFixtureRevision)
  t.after(() => maintenanceReceiptRevisions.delete(reviewedFixtureRevision))
  const { run, evidence } = publicationFixture({ projectIds: ['manabitan'], reviewed: true })
  const directory = await mkdtemp(path.join(os.tmpdir(), 'benchmark-published-evidence-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const resultFile = path.join(directory, `${run.id}.json`)
  const evidenceFile = path.join(directory, `${run.id}.evidence.json`)
  await writeFile(resultFile, JSON.stringify(run))
  await assert.rejects(loadPublishedResults(directory), /requires a verified companion evidence file/)
  await writeFile(evidenceFile, JSON.stringify({ ...evidence, localDirectory: '/private/example' }))
  await assert.rejects(loadPublishedResults(directory), /local fields/)
  await writeFile(evidenceFile, JSON.stringify(evidenceForPublication(evidence)))
  assert.deepEqual(await loadPublishedResults(directory), [run])
  await writeFile(resultFile, JSON.stringify({ ...run, hardware: { ...run.hardware, label: 'Laptop /Users/example' } }))
  await assert.rejects(loadPublishedResults(directory), /Unexpected path/)
  await writeFile(resultFile, JSON.stringify(run))
  evidence.samples[0].validation.maintenanceObservation.afterRestart.workerPending = true
  await writeFile(evidenceFile, JSON.stringify(evidence))
  await assert.rejects(loadPublishedResults(directory), /restarted maintenance receipt/)
  evidence.samples[0].validation.maintenanceObservation.afterRestart.workerPending = false
  await writeFile(evidenceFile, JSON.stringify(evidenceForPublication(evidence)))
  const extra = path.join(directory, 'build.log')
  await writeFile(extra, 'local diagnostics')
  await assert.rejects(loadPublishedResults(directory), /Unexpected entry/)
})

test('historical paired JMnedict evidence still verifies its original 大阪府 probe and warm-up', () => {
  const { run, evidence } = fixture()
  const dataset = catalog[1]
  run.dataset = Object.fromEntries(Object.keys(run.dataset).map(key => [key, dataset[key]]))
  run.protocol.lookupTerm = dataset.probe.term
  for (const result of run.results) for (const sample of result.samples) sample.termCount = dataset.termCount
  for (const sample of evidence.samples) {
    const validation = sample.validation
    validation.probe = dataset.probe.term
    if (sample.project === 'hoshidicts') {
      sample.termCount = dataset.termCount
      Object.assign(validation, {
        expectedExpression: dataset.probe.expression, title: dataset.expectedTitle, revision: dataset.revision,
        importedTermCount: dataset.termCount, persistedTermCount: dataset.termCount,
      })
    } else {
      sample.observedRows = dataset.termCount
      sample.observedTitle = dataset.expectedTitle
      validation.firstLookup.probe = dataset.probe.term
    }
  }
  const summary = verifyEvidence(run, evidence)
  assert.equal(summary.publishable, true)
  assert.equal(summary.warmupSamples, 3)
})

test('paired evidence checks preparation, all warm-ups and exact samples without changing inputs', () => {
  const { run, evidence } = fixture()
  const before = JSON.stringify({ run, evidence })
  const summary = verifyEvidence(freeze(run), freeze(evidence))
  assert.equal(summary.consistent, true)
  assert.equal(summary.complete, true)
  assert.equal(summary.publishable, true)
  assert.equal(summary.measuredSamples, 9)
  assert.equal(summary.warmupSamples, 3)
  assert.equal(summary.diagnostics, 0)
  assert.deepEqual(summary.projects.map(project => project.status), ['ok', 'ok', 'ok'])
  assert.equal(JSON.stringify({ run, evidence }), before)
})

test('Firefox paired evidence verifies production packages, exact automation, identity and restart data', () => {
  const { run, evidence } = firefoxFixture()
  const before = JSON.stringify({ run, evidence })
  const summary = verifyEvidence(freeze(run), freeze(evidence))
  assert.equal(summary.complete, true)
  assert.equal(summary.publishable, true)
  assert.equal(summary.measuredSamples, 9)
  assert.equal(summary.warmupSamples, 3)
  assert.equal(JSON.stringify({ run, evidence }), before)
})

test('Firefox cannot reuse Chromium packages or omit Gecko manifest identity and browser requirements', () => {
  for (const change of [
    prepared => { delete prepared.yomitan.browser },
    prepared => { prepared.yomitan.browser = 'chromium' },
    prepared => { prepared.yomitan.build.target = 'chrome' },
    prepared => { prepared.hachidori.build.target = 'chrome' },
    prepared => { prepared.hachidori.build.command = null },
    prepared => { delete prepared.yomitan.geckoAddonId },
    prepared => { prepared.yomitan.geckoAddonId = 'invalid addon id' },
    prepared => { prepared.yomitan.geckoAddonId = 'another@example.invalid' },
    prepared => { delete prepared.yomitan.minimumBrowserVersion },
    prepared => { prepared.yomitan.minimumBrowserVersion = 'latest' },
    prepared => { prepared.hachidori.minimumBrowserVersion = '154.0' },
  ]) {
    const { run, evidence } = firefoxFixture()
    change(evidence.preparations)
    assert.throws(() => verifyEvidence(run, evidence), /prepared browser|production browser|Gecko add-on ID|minimum version/)
  }
  const chromium = fixture()
  chromium.evidence.preparations.yomitan.browser = 'firefox'
  assert.throws(() => verifyEvidence(chromium.run, chromium.evidence), /prepared browser/)
})

test('Firefox runtime comparison includes minor versions and does not treat a prerelease as its final release', () => {
  const setVersion = (input, version) => {
    for (const result of input.run.results.filter(result => result.project !== 'hoshidicts')) result.runtime.version = version
    for (const sample of input.evidence.samples.filter(sample => sample.project !== 'hoshidicts')) {
      sample.runtime.version = version
      sample.browserVersion = version
      sample.validation.restartRuntime.version = version
    }
  }
  for (const version of ['153.0', '153.0.1', '153.0esr', '154.0a1']) {
    const input = firefoxFixture()
    setVersion(input, version)
    assert.equal(verifyEvidence(input.run, input.evidence).complete, true)
  }
  for (const [version, minimum] of [['152.9', '153.0'], ['153.0b1', '153.0'], ['153.0.1', '153.0.2']]) {
    const input = firefoxFixture()
    setVersion(input, version)
    input.evidence.preparations.hachidori.minimumBrowserVersion = minimum
    assert.throws(() => verifyEvidence(input.run, input.evidence), /minimum version/)
  }
})

test('Firefox evidence rejects incomplete first/restarted definitions, changed add-on IDs and runtime metadata', () => {
  const changes = [
    sample => { delete sample.runtime.automation },
    sample => { sample.runtime.automation.driverSha256 = 'e'.repeat(64) },
    sample => { sample.validation.extensionId = 'another@example.invalid' },
    sample => { delete sample.validation.restartExtensionId },
    sample => { delete sample.validation.restartRuntime },
    sample => { sample.validation.restartRuntime.automation.browserBuildId = '20261102010203' },
    sample => { sample.validation.restartRuntime.automation.preferences['extensions.webextensions.keepStorageOnUninstall'] = false },
    sample => { delete sample.validation.expectedExpression },
    sample => { sample.validation.expectedExpression = 'Wrong expression' },
    sample => { sample.validation.postImportDefinitionCount = 0 },
    sample => { sample.validation.restartDefinitionCount = 0 },
    sample => { sample.validation.restartDefinitionCount = Number.MAX_SAFE_INTEGER + 1 },
  ]
  for (const change of changes) {
    const { run, evidence } = firefoxFixture()
    change(evidence.samples.find(sample => sample.project === 'yomitan'))
    assert.throws(() => verifyEvidence(run, evidence), /runtime differs|Gecko add-on ID|definition validation/)
  }
})

test('Hachidori records a stable observed storage and threading mode in every Firefox sample', () => {
  for (const change of [
    mode => { delete mode.before },
    mode => { mode.afterImport.threaded = true },
    mode => { mode.afterRestart.storageBackend = 'opfs' },
    mode => { mode.before.threaded = 'false' },
    mode => { mode.before.storageBackend = 'unknown' },
    mode => { for (const phase of Object.keys(mode)) mode[phase].threaded = true },
  ]) {
    const { run, evidence } = firefoxFixture()
    change(evidence.samples.find(sample => sample.project === 'hachidori').validation.engineMode)
    assert.throws(() => verifyEvidence(run, evidence), /storage or threading mode/)
  }
  const missing = firefoxFixture()
  delete missing.evidence.samples.find(sample => sample.project === 'hachidori').validation.engineMode
  assert.throws(() => verifyEvidence(missing.run, missing.evidence), /storage or threading mode/)
})

test('Firefox failures preserve completed warm-ups without claiming unavailable runtime evidence', () => {
  const { run, evidence } = firefoxFixture()
  const failed = run.results.find(result => result.project === 'yomitan')
  failed.status = 'failed'
  failed.error = 'The first measured lookup failed'
  failed.samples = []
  evidence.errors.yomitan = 'PRIVATE_LOOKUP_DIAGNOSTIC'
  evidence.samples = evidence.samples.filter(sample => sample.project !== 'yomitan' || sample.warmup)
  assert.equal(verifyEvidence(run, evidence).complete, false)
  evidence.samples = evidence.samples.filter(sample => sample.project !== 'yomitan')
  failed.runtime = { name: 'Firefox', version: 'not run' }
  assert.equal(verifyEvidence(run, evidence).complete, false)
  failed.status = 'unavailable'
  failed.version = 'source build unavailable'
  delete failed.artifactSha256
  delete evidence.preparations.yomitan
  assert.equal(verifyEvidence(run, evidence).complete, false)
  delete evidence.errors.yomitan
  assert.throws(() => verifyEvidence(run, evidence), /incomplete or interrupted/)
})

test('public timing and build provenance must match their evidence exactly', () => {
  const mutations = [
    ({ run }) => { run.results[0].samples[0].durationMs += 1; run.results[0].samples[0].importAndFirstLookupMs += 1 },
    ({ run }) => { run.results[0].artifactSha256 = 'c'.repeat(64) },
    ({ run }) => { delete run.results[0].artifactSha256 },
    ({ run }) => { run.results[0].revision = 'c'.repeat(40) },
    ({ evidence }) => { evidence.preparations.yomitan.repository = 'https://github.com/example/unrelated' },
    ({ evidence }) => { evidence.preparations.yomitan.version = 'Different extension' },
    ({ evidence }) => { evidence.samples[0].runtime = { name: 'Chromium', version: 'Different browser' } },
  ]
  for (const mutate of mutations) {
    const input = fixture()
    mutate(input)
    assert.throws(() => verifyEvidence(input.run, input.evidence), /differ|hash|provenance|artifactSha256/)
  }
})

test('recorded preparation cannot contradict production build settings or compiler identity', () => {
  const mutations = [
    prepared => { prepared.hoshidicts.build.type = 'Debug' },
    prepared => { prepared.hoshidicts.build.flags.CXXFLAGS = '-march=native' },
    prepared => { delete prepared.hoshidicts.build.flags.LDFLAGS },
    prepared => { prepared.hoshidicts.build.compiler = 'A different compiler' },
    prepared => { prepared.yomitan.build.target = 'firefox' },
    prepared => { prepared.yomitan.build.kind = 'upstream-vendored' },
    prepared => { delete prepared.yomitan.build },
    prepared => { prepared.hachidori.build.kind = 'custom-build' },
    prepared => { prepared.hachidori.build.command = 'custom command' },
  ]
  for (const mutate of mutations) {
    const { run, evidence } = fixture()
    mutate(evidence.preparations)
    assert.throws(() => verifyEvidence(run, evidence), /Release build|compiler build identity|production browser build/)
  }
})

test('both adapters require first-definition data and dictionary persistence evidence', () => {
  for (const [project, mutate] of [
    ['hoshidicts', sample => { sample.validation.firstLookup = false }],
    ['hoshidicts', sample => { sample.validation.persistedTermCount-- }],
    ['hoshidicts', sample => { sample.validation.expectedExpression = 'wrong expression' }],
    ['hoshidicts', sample => { sample.validation.revision = 'wrong revision' }],
    ['hoshidicts', sample => { sample.validation.queryMatches = 0 }],
    ['yomitan', sample => { sample.validation.restart = false }],
    ['yomitan', sample => { sample.validation.firstLookup.definitionCount = 0 }],
    ['yomitan', sample => { sample.validation.firstLookup.probe = 'wrong query' }],
    ['yomitan', sample => { sample.observedTitle = 'wrong dictionary' }],
    ['yomitan', sample => { sample.observedRows-- }],
    ['hachidori', sample => { sample.browserVersion = 'different version' }],
    ['hachidori', sample => { sample.firstLookupTimingBoundary = 'after-rendering' }],
  ]) {
    const { run, evidence } = fixture()
    mutate(evidence.samples.find(sample => sample.project === project))
    assert.throws(() => verifyEvidence(run, evidence), /missing|differ|validation|count|boundar/)
  }
  const old = fixture()
  for (const sample of old.evidence.samples.filter(sample => sample.project === 'hoshidicts')) delete sample.validation.expectedExpression
  assert.equal(verifyEvidence(old.run, old.evidence).complete, true)
})

test('missing, duplicate, reordered and unrelated evidence cannot verify a complete run', () => {
  const mutations = [
    ({ evidence }) => { evidence.id = 'different-run-id' },
    ({ evidence }) => { evidence.samples.shift() },
    ({ evidence }) => { evidence.samples[0].round = 0; evidence.samples[0].warmup = false },
    ({ evidence }) => { evidence.samples[0].warmup = false },
    ({ evidence }) => { [evidence.samples[0], evidence.samples[1]] = [evidence.samples[1], evidence.samples[0]] },
    ({ evidence }) => { evidence.preparations.unrelated = {} },
    ({ evidence }) => { evidence.errors.unrelated = '/PRIVATE_ERROR_PATH' },
    ({ evidence }) => { evidence.samples[0].project = 'unrelated' },
    ({ evidence }) => { delete evidence.preparations.yomitan },
    ({ evidence }) => { evidence.errors.yomitan = '/PRIVATE_ERROR_PATH' },
    ({ evidence }) => { evidence.samples[0].firstLookupMs = 0 },
    ({ evidence }) => { evidence.samples[0].verified = false },
  ]
  for (const mutate of mutations) {
    const input = fixture()
    mutate(input)
    assert.throws(() => verifyEvidence(input.run, input.evidence))
  }
})

test('recorded failures remain partial and an interrupted checkpoint cannot pass', () => {
  const { run, evidence } = partialFixture()
  const summary = verifyEvidence(run, evidence)
  assert.equal(summary.consistent, true)
  assert.equal(summary.complete, false)
  assert.equal(summary.publishable, true)
  assert.deepEqual(summary.projects.map(project => project.status), ['ok', 'failed', 'unavailable'])
  assert.equal(summary.measuredSamples, 4)
  assert.equal(summary.warmupSamples, 2)
  run.results[1].error = 'Import has not completed.'
  assert.throws(() => verifyEvidence(run, evidence), /interrupted checkpoint/)
  run.results[1].error = 'A later lookup failed'
  delete evidence.errors.yomitan
  assert.throws(() => verifyEvidence(run, evidence), /incomplete or interrupted/)
})

test('a consistent smoke run does not become publishable and legacy import runs are unsupported', () => {
  const { run, evidence } = fixture()
  run.protocol.iterations = 1
  run.protocol.warmups = 0
  for (const result of run.results) result.samples = result.samples.slice(0, 1)
  evidence.samples = evidence.samples.filter(sample => sample.round === 0)
  assert.equal(verifyEvidence(run, evidence).publishable, false)
  run.schemaVersion = 1
  run.protocol.id = 'import-v1'
  delete run.protocol.lookupTerm
  for (const result of run.results) for (const sample of result.samples) {
    delete sample.firstLookupMs
    delete sample.importAndFirstLookupMs
  }
  assert.throws(() => verifyEvidence(run, evidence), /schema version 2/)
})

test('recorded preparation failures are consistent but never complete or publishable', () => {
  const { run, evidence } = fixture()
  evidence.preparations = {}
  evidence.samples = []
  for (const result of run.results) {
    result.status = 'unavailable'
    result.error = 'Preparation failed'
    result.version = 'source build unavailable'
    result.runtime = { name: result.runtime.name, version: 'not run' }
    result.samples = []
    delete result.artifactSha256
    evidence.errors[result.project] = 'PRIVATE_BUILD_DIAGNOSTIC'
  }
  const summary = verifyEvidence(run, evidence)
  assert.equal(summary.consistent, true)
  assert.equal(summary.complete, false)
  assert.equal(summary.publishable, false)
  assert.equal(summary.measuredSamples + summary.warmupSamples, 0)
})

async function files(t, input = fixture()) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'benchmark-evidence-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const result = path.join(directory, 'result.json')
  const evidence = path.join(directory, 'evidence.json')
  await writeFile(result, JSON.stringify(input.run))
  await writeFile(evidence, JSON.stringify(input.evidence))
  return { result, evidence, directory }
}

test('CLI reports complete and partial status without printing private diagnostic content', async t => {
  for (const input of [fixture(), firefoxFixture(), partialFixture()]) {
    const sample = input.evidence.samples.find(sample => sample.project === 'yomitan')
    sample.diagnostics.push('PRIVATE_DIAGNOSTIC_TOKEN')
    const paths = await files(t, input)
    const before = await readFile(paths.evidence, 'utf8')
    const { stdout, stderr } = await exec(process.execPath, [script, paths.result, paths.evidence])
    assert.match(stdout, input.run.results.every(result => result.status === 'ok') ? /Consistent complete evidence/ : /Consistent partial evidence/)
    assert.match(stdout, /1 page diagnostics recorded/)
    assert.match(stdout, /not independently certified/)
    assert.doesNotMatch(stdout + stderr, /PRIVATE_/)
    assert.equal(await readFile(paths.evidence, 'utf8'), before)
  }
})

test('CLI rejects oversized, malformed and nonregular files without disclosing their contents or paths', async t => {
  const paths = await files(t)
  const rejects = args => assert.rejects(exec(process.execPath, [script, ...args]), error => {
    assert.equal(error.code, 1)
    assert.match(error.stderr, /Evidence check failed:/)
    assert.doesNotMatch(error.stdout + error.stderr, /PRIVATE_/)
    return true
  })
  await writeFile(paths.evidence, '{PRIVATE_DIAGNOSTIC_TOKEN')
  await rejects([paths.result, paths.evidence])
  await truncate(paths.evidence, 16 * 1024 * 1024 + 1)
  await rejects([paths.result, paths.evidence])
  await rejects([paths.result, paths.directory])
  await rejects([paths.result, path.join(paths.directory, 'PRIVATE_MISSING_PATH')])
  if (process.platform !== 'win32') {
    const link = path.join(paths.directory, 'PRIVATE_LINK_PATH')
    await symlink(paths.result, link)
    await rejects([link, paths.evidence])
  }
  await truncate(paths.result, 1024 * 1024 + 1)
  await rejects([paths.result, paths.evidence])
})
