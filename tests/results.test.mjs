import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { loadResults, summarize, validatePairedTimings, validateRun } from '../lib/results.mjs'

const catalog = JSON.parse(await readFile(new URL('../bench/datasets.json', import.meta.url), 'utf8'))
const projects = JSON.parse(await readFile(new URL('../bench/projects.json', import.meta.url), 'utf8'))
const datasetFields = ['id', 'name', 'revision', 'sha256', 'bytes', 'termCount', 'sourceUrl']
const exec = promisify(execFile)

function fixture(datasetLock = catalog[0]) {
  const dataset = Object.fromEntries(datasetFields.map(key => [key, datasetLock[key]]))
  const project = projects.find(project => project.id === 'yomitan')
  return {
    schemaVersion: 1,
    id: 'verified-test-machine',
    createdAt: '2026-11-19T00:00:00.000Z',
    contributor: { name: 'Test contributor', kind: 'community', github: 'benchmark-test' },
    hardware: {
      label: 'Test laptop', cpu: 'Example CPU', logicalCores: 8, availableCores: 4,
      memoryBytes: 16 * 1024 ** 3, architecture: 'x64', virtualization: 'physical'
    },
    os: { name: 'Test OS', release: '1.0' },
    source: { suiteCommit: 'd'.repeat(40) },
    dataset,
    protocol: {
      id: 'import-v1', iterations: 3, warmups: 1, orderSeed: 20261119,
      headless: true, cachePolicy: 'fresh-database-warm-os-cache'
    },
    results: [{
      project: project.id, revision: project.revision, version: 'Pinned source',
      runtime: { name: 'Chromium', version: 'Test browser' }, status: 'ok', notes: [],
      samples: [1400, 1200, 1300].map((durationMs, index) => ({
        iteration: index + 1, durationMs, termCount: dataset.termCount, verified: true
      }))
    }]
  }
}

function pairedFixture(datasetLock = catalog[0]) {
  const run = fixture(datasetLock)
  run.schemaVersion = 2
  run.protocol.id = 'import-first-lookup-v2'
  run.protocol.lookupTerm = datasetLock.probe.term
  run.results[0].artifactSha256 = 'b'.repeat(64)
  run.results[0].samples = [100, 200, 1000].map((durationMs, index) => ({
    iteration: index + 1,
    durationMs,
    firstLookupMs: [1000, 20, 10][index],
    importAndFirstLookupMs: durationMs + [1000, 20, 10][index],
    verified: true,
    termCount: run.dataset.termCount,
  }))
  return run
}

function storageFixture(projectId) {
  const run = pairedFixture()
  run.schemaVersion = 4
  Object.assign(run.protocol, {
    id: 'import-first-definition-storage-v4',
    storageMetric: 'targeted-persistent-bytes-v1',
    settleMs: 5000,
    warmups: 0,
    lookupTerm: catalog[0].pairedProbe.term,
    expectedExpression: catalog[0].pairedProbe.expression,
  })
  const project = projects.find(project => project.id === projectId)
  const [result] = run.results
  const revision = projectId === 'manabitan' ? '67d2f09380ba42b75d699249bdacda90766807b8' : project.revision
  Object.assign(result, { project: project.id, revision })
  if (project.kind === 'native') result.runtime = { name: 'Native C++', version: result.version }
  for (const sample of result.samples) {
    Object.assign(sample, { settleDurationMs: 5000, storageStatus: 'measured', storageBytes: 1000 })
  }
  return run
}

test('single-kanji timings require archive evidence and cannot be relabeled as historical results', () => {
  const run = storageFixture('hoshidicts')
  run.protocol.id = 'import-first-definition-storage-v5'
  assert.throws(() => validateRun(run), /require archive evidence/)
  run.source.evidenceVersion = 5
  assert.throws(() => validateRun(run), /lookup term/)
  run.protocol.lookupTerm = run.protocol.expectedExpression = '遠'
  assert.equal(validateRun(run), run)
  run.protocol.id = 'import-first-definition-storage-v4'
  assert.throws(() => validateRun(run), /lookup term/)
})

function firefoxFixture() {
  const run = pairedFixture()
  run.protocol.browser = 'firefox'
  run.results[0].runtime = {
    name: 'Firefox', version: '153.0',
    automation: {
      library: 'selenium-webdriver', libraryVersion: '4.44.0',
      driver: 'geckodriver', driverVersion: '0.37.0', driverSha256: 'c'.repeat(64),
      executableSha256: 'd'.repeat(64), browserBuildId: '20261101010203',
      profileStrategy: 'in-place-temporary-addon-reinstall',
      preferences: { 'extensions.webextensions.keepStorageOnUninstall': true, 'extensions.webextensions.keepUuidOnUninstall': true },
    },
  }
  return run
}

async function resultDirectory(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'benchmark-results-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('a complete run retains its raw samples and locked dataset metadata', () => {
  const run = fixture()
  const before = structuredClone(run)
  assert.equal(validateRun(run), run)
  assert.deepEqual(run, before)
  assert.equal(run.dataset.sha256, catalog[0].sha256)
})

test('a paired run retains both timing intervals and its locked first lookup term', () => {
  const run = pairedFixture()
  const before = structuredClone(run)
  assert.equal(validateRun(run), run)
  assert.deepEqual(run, before)
  assert.equal(run.protocol.lookupTerm, catalog[0].probe.term)
  for (const sample of run.results[0].samples) assert.equal(validatePairedTimings(sample), sample)
})

test('Firefox runs preserve explicit browser provenance while historical runs default to Chromium', () => {
  for (const run of [fixture(), pairedFixture(), firefoxFixture()]) {
    const before = structuredClone(run)
    assert.equal(validateRun(run), run)
    assert.deepEqual(run, before)
  }
  const explicitChromium = fixture()
  explicitChromium.protocol.browser = 'chromium'
  assert.equal(validateRun(explicitChromium), explicitChromium)
  const legacyFirefox = fixture()
  legacyFirefox.protocol.browser = 'firefox'
  assert.throws(() => validateRun(legacyFirefox), /Invalid run|Legacy/)
  const unselected = firefoxFixture()
  delete unselected.protocol.browser
  assert.throws(() => validateRun(unselected), /runtime.*adapter/)
  const native = firefoxFixture()
  native.results[0].project = 'hoshidicts'
  native.results[0].runtime = { name: 'Native C++', version: native.results[0].version }
  assert.equal(validateRun(native), native)
})

test('Firefox automation identifies only recorded Firefox runtimes and one consistent environment', () => {
  const missing = firefoxFixture()
  delete missing.results[0].runtime.automation
  assert.throws(() => validateRun(missing), /automation provenance/)
  const chromium = firefoxFixture()
  chromium.protocol.browser = 'chromium'
  chromium.results[0].runtime.name = 'Chromium'
  assert.throws(() => validateRun(chromium), /automation provenance/)
  const notRun = firefoxFixture()
  notRun.results[0].status = 'failed'
  notRun.results[0].error = 'Warm-up failed'
  notRun.results[0].samples = []
  notRun.results[0].runtime.version = 'not run'
  assert.throws(() => validateRun(notRun, { publication: false }), /automation provenance/)
  delete notRun.results[0].runtime.automation
  assert.equal(validateRun(notRun, { publication: false }), notRun)
  const mixed = firefoxFixture()
  const second = structuredClone(mixed.results[0])
  second.project = 'manabitan'
  mixed.results.push(second)
  assert.equal(validateRun(mixed), mixed)
  second.runtime.automation.executableSha256 = 'e'.repeat(64)
  assert.throws(() => validateRun(mixed), /same browser and automation/)
  second.runtime = { name: 'Chromium', version: '159.0.0.0' }
  assert.throws(() => validateRun(mixed), /runtime.*adapter/)
})

test('Firefox automation fields, preferences and runtime versions reject missing or contradictory provenance', () => {
  const changes = [
    runtime => { runtime.version = 'unknown' },
    runtime => { runtime.version = '9007199254740992.0' },
    runtime => { runtime.automation.library = 'playwright' },
    runtime => { runtime.automation.libraryVersion = 'latest' },
    runtime => { runtime.automation.driver = 'chromedriver' },
    runtime => { delete runtime.automation.driverVersion },
    runtime => { delete runtime.automation.driverSha256 },
    runtime => { runtime.automation.executableSha256 = 'invalid hash' },
    runtime => { runtime.automation.browserBuildId = 'unknown' },
    runtime => { runtime.automation.profileStrategy = 'copied-profile' },
    runtime => { runtime.automation.preferences['extensions.webextensions.keepStorageOnUninstall'] = false },
    runtime => { delete runtime.automation.preferences['extensions.webextensions.keepUuidOnUninstall'] },
    runtime => { runtime.automation.preferences['dom.ipc.processCount'] = 1 },
    runtime => { runtime.automation.executablePath = '/PRIVATE_BROWSER_PATH' },
  ]
  for (const change of changes) {
    const run = firefoxFixture()
    change(run.results[0].runtime)
    assert.throws(() => validateRun(run), /Invalid run|invalid Firefox runtime/)
  }
})

test('schema versions cannot mix import-only and paired protocols or samples', () => {
  const badRuns = []
  const mismatchedVersion = pairedFixture()
  mismatchedVersion.schemaVersion = 1
  badRuns.push(mismatchedVersion)
  const mismatchedProtocol = pairedFixture()
  mismatchedProtocol.protocol.id = 'import-v1'
  badRuns.push(mismatchedProtocol)
  const upgradedVersionOnly = fixture()
  upgradedVersionOnly.schemaVersion = 2
  badRuns.push(upgradedVersionOnly)
  const missingProbe = pairedFixture()
  delete missingProbe.protocol.lookupTerm
  badRuns.push(missingProbe)
  const legacyProbe = fixture()
  legacyProbe.protocol.lookupTerm = catalog[0].probe.term
  badRuns.push(legacyProbe)
  const unknownVersion = pairedFixture()
  unknownVersion.schemaVersion = 3
  badRuns.push(unknownVersion)
  const v3 = pairedFixture()
  v3.schemaVersion = 3
  v3.protocol.id = 'import-first-definition-v3'
  v3.protocol.expectedExpression = catalog[0].pairedProbe.expression
  v3.protocol.settleMs = 5000
  v3.protocol.lookupTerm = catalog[0].pairedProbe.term
  v3.protocol.warmups = 0
  for (const sample of v3.results[0].samples) sample.settleDurationMs = 5000
  assert.equal(validateRun(v3, { publication: false }), v3)
  const v2WithV3Protocol = pairedFixture()
  v2WithV3Protocol.protocol.id = 'import-first-definition-v3'
  v2WithV3Protocol.protocol.expectedExpression = catalog[0].pairedProbe.expression
  v2WithV3Protocol.protocol.settleMs = 5000
  badRuns.push(v2WithV3Protocol)
  const v3MissingSettle = structuredClone(v3)
  delete v3MissingSettle.results[0].samples[0].settleDurationMs
  badRuns.push(v3MissingSettle)
  const v3WithStorage = structuredClone(v3)
  v3WithStorage.results[0].samples[0].storageBytes = 120
  badRuns.push(v3WithStorage)
  const v4 = structuredClone(v3)
  v4.schemaVersion = 4
  v4.protocol.id = 'import-first-definition-storage-v4'
  v4.protocol.storageMetric = 'targeted-persistent-bytes-v1'
  for (const [index, sample] of v4.results[0].samples.entries()) {
    sample.storageStatus = 'measured'
    sample.storageBytes = 1000 + index
  }
  assert.equal(validateRun(v4, { publication: false }), v4)
  const missingStorage = structuredClone(v4)
  delete missingStorage.results[0].samples[0].storageBytes
  badRuns.push(missingStorage)
  const v2WithStorage = pairedFixture()
  v2WithStorage.results[0].samples[0].storageBytes = 100
  badRuns.push(v2WithStorage)
  for (const metric of ['firstLookupMs', 'importAndFirstLookupMs']) {
    const missingInterval = pairedFixture()
    delete missingInterval.results[0].samples[1][metric]
    badRuns.push(missingInterval)
    const legacyInterval = fixture()
    legacyInterval.results[0].samples[1][metric] = 1
    badRuns.push(legacyInterval)
    const failedPartial = pairedFixture()
    failedPartial.results[0].status = 'failed'
    failedPartial.results[0].error = 'The next sample failed'
    failedPartial.results[0].samples.pop()
    delete failedPartial.results[0].samples[0][metric]
    badRuns.push(failedPartial)
  }
  for (const run of badRuns) assert.throws(() => validateRun(run, { publication: false }), /Invalid run/i)
})

test('paired timings require positive finite intervals before an adapter sample can be saved', () => {
  for (const metric of ['durationMs', 'firstLookupMs', 'importAndFirstLookupMs']) {
    for (const duration of [undefined, null, '1200', NaN, Infinity, -Infinity, 0, -1, 3600001]) {
      const run = pairedFixture()
      run.results[0].samples[1][metric] = duration
      assert.throws(() => validateRun(run), /Invalid run|duration/i, `Accepted ${metric}: ${String(duration)}`)
      assert.throws(() => validatePairedTimings(run.results[0].samples[1]), /duration/i)
    }
  }
  assert.throws(() => validatePairedTimings(null), /duration/i)
})

test('combined durations must equal the two intervals from the same sample', () => {
  for (const total of [1, 199, 200, 201, 219.99, 220.01, 300]) {
    const run = pairedFixture()
    run.results[0].samples[1].importAndFirstLookupMs = total
    assert.throws(() => validateRun(run), /paired sample durations/i)
  }
  const rounded = pairedFixture()
  rounded.results[0].samples[1] = {
    ...rounded.results[0].samples[1], durationMs: 0.1, firstLookupMs: 0.2, importAndFirstLookupMs: 0.3
  }
  assert.equal(validateRun(rounded), rounded)
  const absentIterations = pairedFixture()
  absentIterations.results[0].samples.pop()
  assert.throws(() => validateRun(absentIterations), /every iteration|missing measured/i)
})

test('published paired runs must use the dictionary lock’s first lookup term', () => {
  for (const term of ['東京', '日本 ', '', ' ']) {
    const run = pairedFixture()
    run.protocol.lookupTerm = term
    assert.throws(() => validateRun(run), /lookup|probe|Invalid run/i)
  }
})

test('each locked dictionary uses its own archive, row count and first query', () => {
  for (const dataset of catalog) {
    const paired = pairedFixture(dataset)
    const legacy = fixture(dataset)
    assert.equal(validateRun(paired), paired)
    assert.equal(validateRun(legacy), legacy)
    for (const other of catalog.filter(other => other.id !== dataset.id || other.sha256 !== dataset.sha256)) {
      const mixedArchive = structuredClone(paired)
      mixedArchive.dataset.sha256 = other.sha256
      assert.throws(() => validateRun(mixedArchive), /archive lock/)
      if (other.termCount !== dataset.termCount) {
        const mixedCount = structuredClone(paired)
        mixedCount.results[0].samples[0].termCount = other.termCount
        assert.throws(() => validateRun(mixedCount), /row count differs/)
      }
      if (other.probe.term !== dataset.probe.term) {
        const mixedQuery = structuredClone(paired)
        mixedQuery.protocol.lookupTerm = other.probe.term
        assert.throws(() => validateRun(mixedQuery), /lookup term.*dictionary probe/)
      }
    }
  }
})

test('invalid timings cannot enter results or summary statistics', () => {
  for (const duration of [undefined, null, '1200', NaN, Infinity, -Infinity, 0, -1, 3600001]) {
    const run = fixture()
    run.results[0].samples[1].durationMs = duration
    assert.throws(() => validateRun(run), /Invalid run|duration/i, `Accepted duration ${String(duration)}`)
  }
  for (const duration of [NaN, Infinity, -Infinity, 0, -1, '1200']) {
    assert.throws(() => summarize([100, duration, 200]), /duration/i)
  }
})

test('successful runs require exactly the requested, distinct measured iterations', () => {
  const missing = fixture()
  missing.results[0].samples.pop()
  assert.throws(() => validateRun(missing), /every iteration|missing measured/i)

  const extra = fixture()
  extra.results[0].samples.push({ ...extra.results[0].samples[0], iteration: 4 })
  assert.throws(() => validateRun(extra), /every iteration|out-of-range/i)

  for (const iterations of [[1, 1, 3], [1, 2, 4], [0, 2, 3]]) {
    const run = fixture()
    for (let index = 0; index < iterations.length; index++) run.results[0].samples[index].iteration = iterations[index]
    assert.throws(() => validateRun(run), /iteration|Invalid run/i)
  }
})

test('one project cannot be submitted twice and every sample must have all source rows', () => {
  const duplicate = fixture()
  duplicate.results.push(structuredClone(duplicate.results[0]))
  assert.throws(() => validateRun(duplicate), /Duplicate project/i)

  const incomplete = fixture()
  incomplete.results[0].samples[1].termCount--
  assert.throws(() => validateRun(incomplete), /row count/i)

  const unverified = fixture()
  unverified.results[0].samples[1].verified = false
  assert.throws(() => validateRun(unverified), /verified|Invalid run/i)
})

test('failure statuses remain explicit and cannot masquerade as complete comparisons', () => {
  const contradictory = fixture()
  contradictory.results[0].error = 'Persistence verification failed'
  assert.throws(() => validateRun(contradictory), /successful results/i)

  for (const status of ['failed', 'unavailable']) {
    const noReason = fixture()
    noReason.results[0].status = status
    noReason.results[0].samples = []
    assert.throws(() => validateRun(noReason, { publication: false }), /failure reason/i)
  }

  const unavailable = fixture()
  unavailable.results[0].status = 'unavailable'
  unavailable.results[0].error = 'Build unavailable'
  assert.throws(() => validateRun(unavailable, { publication: false }), /unavailable.*samples/i)

  const partial = fixture()
  const failed = structuredClone(partial.results[0])
  failed.project = 'manabitan'
  failed.revision = projects.find(project => project.id === 'manabitan').revision
  failed.status = 'failed'
  failed.error = 'The last import failed verification'
  failed.samples.pop()
  partial.results.push(failed)
  assert.equal(validateRun(partial).results[1].status, 'failed')
  assert.equal(partial.results[1].samples.length, 2)

  const allFailed = fixture()
  allFailed.results[0].status = 'failed'
  allFailed.results[0].error = 'Import failed'
  allFailed.results[0].samples.pop()
  assert.equal(validateRun(allFailed, { publication: false }), allFailed)
  assert.throws(() => validateRun(allFailed), /No successful results/i)
})

test('failed results retain only an uninterrupted prefix before the failed iteration', () => {
  for (const create of [fixture, pairedFixture]) {
    for (const iterations of [[], [1], [1, 2], [2], [1, 3], [1, 2, 3]]) {
      const run = create()
      const result = run.results[0]
      result.status = 'failed'
      result.error = 'The next import failed verification'
      result.samples = iterations.map(iteration => result.samples[iteration - 1])
      if (iterations.length < 3 && iterations.every((iteration, index) => iteration === index + 1)) {
        assert.equal(validateRun(run, { publication: false }), run)
      } else {
        assert.throws(() => validateRun(run, { publication: false }), /failed.*iteration|uninterrupted prefix/)
      }
    }
  }
})

test('an unfinished checkpoint cannot be published even if another project finished', () => {
  const run = pairedFixture()
  const pending = structuredClone(run.results[0])
  pending.project = 'manabitan'
  pending.revision = projects.find(project => project.id === 'manabitan').revision
  pending.status = 'failed'
  pending.error = 'Import has not completed.'
  pending.samples = []
  pending.runtime.version = 'not run'
  run.results.push(pending)
  assert.equal(validateRun(run, { publication: false }), run)
  assert.throws(() => validateRun(run), /unfinished checkpoint cannot be published/)
  pending.error = 'Import or persistence verification failed during warm-up.'
  assert.equal(validateRun(run), run)
})

test('runtime metadata must identify the actual adapter and a measured runtime version', () => {
  for (const create of [fixture, pairedFixture]) {
    const wrongRuntime = create()
    wrongRuntime.results[0].runtime.name = 'Firefox'
    assert.throws(() => validateRun(wrongRuntime), /runtime.*adapter/)
    for (const version of ['not run', ' not run ']) {
      const missingVersion = create()
      missingVersion.results[0].runtime.version = version
      assert.throws(() => validateRun(missingVersion), /recorded runtime version/)
      missingVersion.results[0].status = 'failed'
      missingVersion.results[0].error = 'Later import failed'
      missingVersion.results[0].samples.pop()
      assert.throws(() => validateRun(missingVersion, { publication: false }), /recorded runtime version/)
      missingVersion.results[0].samples = []
      missingVersion.results[0].runtime.version = 'not run'
      assert.equal(validateRun(missingVersion, { publication: false }), missingVersion)
    }
    const native = create()
    native.results[0].project = 'hoshidicts'
    native.results[0].revision = projects.find(project => project.id === 'hoshidicts').revision
    native.results[0].runtime = { name: 'Native C++', version: native.results[0].version }
    assert.equal(validateRun(native), native)
    native.results[0].runtime.version = 'A different compiler build'
    assert.throws(() => validateRun(native), /native runtime differs/)
  }
})

test('paired preparation needs a package fingerprint and unavailable builds cannot claim one', () => {
  const legacy = fixture()
  delete legacy.results[0].artifactSha256
  assert.equal(validateRun(legacy), legacy)
  const run = pairedFixture()
  delete run.results[0].artifactSha256
  assert.throws(() => validateRun(run), /artifactSha256/)
  run.results[0].status = 'failed'
  run.results[0].error = 'Warm-up failed'
  run.results[0].samples = []
  run.results[0].runtime.version = 'not run'
  assert.throws(() => validateRun(run, { publication: false }), /artifactSha256/)
  run.results[0].status = 'unavailable'
  run.results[0].version = 'source build unavailable'
  assert.equal(validateRun(run, { publication: false }), run)
  for (const change of [
    result => { result.artifactSha256 = 'b'.repeat(64) },
    result => { result.version = '0.0.0' },
    result => { result.runtime.version = '159.0.8154.6' },
  ]) {
    const contradictory = structuredClone(run)
    change(contradictory.results[0])
    assert.throws(() => validateRun(contradictory, { publication: false }), /Invalid run|unavailable.*metadata/)
  }
  const prepared = pairedFixture()
  prepared.results[0].version = 'source build unavailable'
  assert.throws(() => validateRun(prepared), /prepared result.*built version/)
})

test('historical source revisions remain valid independently of the current project pins', () => {
  for (const create of [fixture, pairedFixture]) {
    const run = create()
    run.results[0].revision = 'f'.repeat(40)
    assert.equal(validateRun(run), run)
  }
})

test('hardware limits cannot exceed the recorded machine or use unsafe byte counts', () => {
  const fraction = fixture()
  fraction.hardware.availableCores = 0.25
  fraction.hardware.memoryLimitBytes = fraction.hardware.memoryBytes / 2
  assert.equal(validateRun(fraction), fraction)
  const cores = fixture()
  cores.hardware.availableCores = cores.hardware.logicalCores + 1
  assert.throws(() => validateRun(cores), /cores.*logical cores/)
  const memory = fixture()
  memory.hardware.memoryLimitBytes = memory.hardware.memoryBytes + 1
  assert.throws(() => validateRun(memory), /Memory limit.*reported memory/)
  for (const field of ['memoryBytes', 'memoryLimitBytes']) {
    for (const value of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const run = fixture()
      run.hardware[field] = value
      assert.throws(() => validateRun(run), /Invalid run/)
    }
  }
  for (const field of ['bytes', 'termCount']) {
    const run = fixture()
    run.dataset[field] = Number.MAX_SAFE_INTEGER + 1
    if (field === 'termCount') for (const sample of run.results[0].samples) sample.termCount = run.dataset.termCount
    assert.throws(() => validateRun(run, { publication: false }), /Invalid run/)
  }
})

test('blank descriptions and failure reasons cannot stand in for recorded metadata', () => {
  for (const change of [
    run => { run.contributor.name = '  ' },
    run => { run.hardware.cpu = '\t' },
    run => { run.hardware.label = '  ' },
    run => { run.os.release = '\n' },
    run => { run.results[0].version = '  ' },
    run => { run.results[0].runtime.version = '  ' },
    run => { run.results[0].notes.push('  ') },
    run => { run.results[0].status = 'failed'; run.results[0].error = '  '; run.results[0].samples.pop() },
  ]) {
    const run = fixture()
    change(run)
    assert.throws(() => validateRun(run, { publication: false }), /Invalid run/)
  }
})

test('smoke runs remain valid local evidence but cannot be published', () => {
  const smoke = fixture()
  smoke.protocol.iterations = 1
  smoke.protocol.warmups = 0
  smoke.results[0].samples = smoke.results[0].samples.slice(0, 1)
  assert.equal(validateRun(smoke, { publication: false }), smoke)
  assert.throws(() => validateRun(smoke), /at least 3.*1 warm-up/i)

  const noWarmup = fixture()
  noWarmup.protocol.warmups = 0
  assert.throws(() => validateRun(noWarmup), /warm-up/i)
})

test('publication checks the entire dictionary lock rather than trusting a matching hash alone', () => {
  const replacements = {
    id: 'different-dictionary',
    name: 'Altered dictionary name',
    revision: 'Different revision',
    sha256: 'f'.repeat(64),
    bytes: catalog[0].bytes + 1,
    termCount: catalog[0].termCount + 1,
    sourceUrl: 'https://github.com/example/dictionary/releases/download/test/archive.zip'
  }
  for (const [field, value] of Object.entries(replacements)) {
    const run = fixture()
    run.dataset[field] = value
    if (field === 'termCount') for (const sample of run.results[0].samples) sample.termCount = value
    assert.throws(() => validateRun(run), /dataset|dictionary|lock/i, `Accepted altered dataset ${field}`)
  }
})

test('GitHub Actions attribution must link to the workflow evidence', () => {
  const run = fixture()
  run.contributor.kind = 'github-actions'
  assert.throws(() => validateRun(run), /workflow evidence/i)
  run.source.workflowUrl = 'https://github.com/ManabiIO/yomitan-benchmark/actions/runs/123'
  assert.equal(validateRun(run), run)
  run.source.workflowUrl = 'javascript:alert(1)'
  assert.throws(() => validateRun(run), /Invalid run/i)
})

test('calendar dates and unknown fields cannot silently pass validation', () => {
  const invalidDate = fixture()
  invalidDate.createdAt = '2026-02-30T12:00:00.000Z'
  assert.throws(() => validateRun(invalidDate), /calendar date/i)
  const future = fixture()
  future.createdAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
  assert.throws(() => validateRun(future), /future/i)
  const privateField = fixture()
  privateField.hardware.hostname = 'private-machine-name'
  assert.throws(() => validateRun(privateField), /additional properties/i)
})

test('summaries compute medians without sorting or rewriting source evidence', () => {
  const samples = [300, 100, 200]
  assert.deepEqual(summarize(samples), { median: 200, min: 100, max: 300, count: 3 })
  assert.deepEqual(samples, [300, 100, 200])
  assert.deepEqual(summarize([{ durationMs: 400 }, { durationMs: 100 }]), { median: 250, min: 100, max: 400, count: 2 })
  assert.equal(summarize([]), null)
})

test('the combined median uses paired totals rather than adding separate medians', () => {
  const samples = pairedFixture().results[0].samples
  const before = structuredClone(samples)
  const imports = summarize(samples)
  const lookups = summarize(samples, 'firstLookupMs')
  const combined = summarize(samples, 'importAndFirstLookupMs')
  assert.deepEqual(imports, { median: 200, min: 100, max: 1000, count: 3 })
  assert.deepEqual(lookups, { median: 20, min: 10, max: 1000, count: 3 })
  assert.deepEqual(combined, { median: 1010, min: 220, max: 1100, count: 3 })
  assert.notEqual(combined.median, imports.median + lookups.median)
  assert.deepEqual(samples, before)
})

test('lookup statistics stay unavailable for legacy samples and reject partial records', () => {
  const legacy = fixture().results[0].samples
  for (const metric of ['firstLookupMs', 'importAndFirstLookupMs']) {
    assert.equal(summarize(legacy, metric), null)
    assert.equal(summarize([], metric), null)
    assert.throws(() => summarize([legacy[0], pairedFixture().results[0].samples[1]], metric), /Incomplete duration/i)
    for (const value of [undefined, null, NaN, Infinity, 0, -1, '200']) {
      assert.throws(() => summarize([{ [metric]: value }], metric), /Invalid duration/i)
    }
  }
  assert.throws(() => summarize(legacy, 'unknown'), /Unknown duration metric/i)
  assert.throws(() => summarize([{}]), /Invalid duration/i)
})

test('workflow summaries distinguish paired medians from unmeasured historical lookups', async t => {
  const directory = await resultDirectory(t)
  await mkdir(path.join(directory, 'artifacts'))
  const legacy = fixture()
  const paired = pairedFixture()
  paired.id = 'paired-test-machine'
  const failed = structuredClone(paired.results[0])
  failed.project = 'manabitan'
  failed.status = 'failed'
  failed.error = 'First lookup did not return usable data'
  failed.samples.pop()
  paired.results.push(failed)
  await writeFile(path.join(directory, 'artifacts', `${legacy.id}.json`), JSON.stringify(legacy))
  await writeFile(path.join(directory, 'artifacts', `${paired.id}.json`), JSON.stringify(paired))
  const script = fileURLToPath(new URL('../scripts/run-summary.mjs', import.meta.url))
  const { stdout } = await exec(process.execPath, [script], { cwd: directory }).catch(error => ({ stdout: error.stdout }))
  assert.match(stdout, /Import \+ first lookup median/)
  assert.match(stdout, /First data lookup: 日本/)
  assert.match(stdout, /Import-only run\. First data lookup was not timed/)
  assert.match(stdout, /\| yomitan \| 1\.300 s \| 1\.200–1\.400 s \| Not measured \| — \| 3 \| ok \|/)
  assert.match(stdout, /\| yomitan \| 0\.200 s \| 0\.100–1\.000 s \| 1\.010 s \| 0\.220–1\.100 s \| 3 \| ok \|/)
  assert.match(stdout, /\| manabitan \| — \| — \| — \| — \| 2 \| failed \|/)
  assert.ok(stdout.includes('npm run verify:evidence -- artifacts/paired-test-machine.json artifacts/paired-test-machine.evidence.json'))
  assert.ok(!stdout.includes(`npm run verify:evidence -- artifacts/${legacy.id}.json`))
})

test('result files enforce adapter storage eligibility without requiring an evidence sidecar', async t => {
  const directory = await resultDirectory(t)
  const background = 'background-optimization-completion-unobservable'
  const browserApi = 'adapter-storage-api-unavailable'
  const nativeBytes = 'native-dictionary-bytes-unavailable'
  const quiescence = 'storage-quiescence-unavailable'
  for (const [project, reason, diagnostic, expected] of [
    ['manabitan', null, false, /storage must remain unqualified/],
    ['manabitan', background, false, null],
    ['manabitan', background, true, null],
    ['manabitan', quiescence, false, /storage unavailable reason/],
    ['yomitan', null, false, null],
    ['yomitan', browserApi, false, null],
    ['yomitan', browserApi, true, /diagnostic storage observations/],
    ['yomitan', nativeBytes, false, /storage unavailable reason/],
    ['yomitan', background, false, /storage unavailable reason/],
    ['hoshidicts', null, false, null],
    ['hoshidicts', nativeBytes, false, null],
    ['hoshidicts', nativeBytes, true, /diagnostic storage observations/],
    ['hoshidicts', browserApi, false, /storage unavailable reason/],
  ]) {
    const run = storageFixture(project)
    for (const sample of run.results[0].samples) {
      if (reason) {
        delete sample.storageBytes
        Object.assign(sample, { storageStatus: 'unavailable', storageUnavailableReason: reason })
      }
      if (diagnostic) Object.assign(sample, { storageBaselineBytes: 1024, storageFinalBytes: 0 })
    }
    await writeFile(path.join(directory, `${run.id}.json`), JSON.stringify(run))
    if (expected) {
      await assert.rejects(loadResults(directory), expected)
    } else {
      assert.deepEqual(await loadResults(directory), [run])
    }
  }
})

test('result files must use their run ID as the filename', async t => {
  const directory = await resultDirectory(t)
  await writeFile(path.join(directory, 'different-filename.json'), JSON.stringify(fixture()))
  await assert.rejects(loadResults(directory), /filename must match run id/i)
})

test('symlinked result files and directories with a JSON suffix are rejected', async t => {
  const root = await resultDirectory(t)
  const directory = path.join(root, 'results')
  await mkdir(directory)
  const external = path.join(root, 'outside.json')
  await writeFile(external, JSON.stringify(fixture()))
  await symlink(external, path.join(directory, `${fixture().id}.json`))
  await assert.rejects(loadResults(directory), /regular JSON file/i)
  await rm(path.join(directory, `${fixture().id}.json`))
  await mkdir(path.join(directory, 'directory.json'))
  await assert.rejects(loadResults(directory), /regular JSON file/i)
})

test('malformed and oversized submitted JSON fail before a site can ingest them', async t => {
  const directory = await resultDirectory(t)
  const file = path.join(directory, `${fixture().id}.json`)
  await writeFile(file, '{"schemaVersion":')
  await assert.rejects(loadResults(directory), /verified-test-machine\.json:/)
  await writeFile(file, ' '.repeat(1024 * 1024 + 1))
  await assert.rejects(loadResults(directory), /regular JSON file.*1 MiB/i)
})

test('result loading preserves complete records and consistently orders equal-date runs', async t => {
  const directory = await resultDirectory(t)
  const older = fixture()
  older.id = 'older-test-machine'
  older.createdAt = '2026-11-18T00:00:00.000Z'
  const first = fixture()
  first.id = 'aaa-test-machine'
  const second = fixture()
  second.id = 'bbb-test-machine'
  const evidence = { id: first.id, evidenceVersion: 3 }
  await Promise.all([second, older, first].map(run => writeFile(path.join(directory, `${run.id}.json`), JSON.stringify(run))))
  await writeFile(path.join(directory, `${first.id}.evidence.json`), JSON.stringify(evidence))
  const loaded = await loadResults(directory)
  assert.deepEqual(loaded.map(run => run.id), [first.id, second.id, older.id])
  assert.deepEqual(loaded, [first, second, older])
  assert.deepEqual(await loadResults(path.join(directory, 'not-created-yet')), [])
})
