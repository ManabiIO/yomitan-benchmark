#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { executionOrder } from '../bench/system.mjs'
import { getDatasetProbe } from '../bench/dataset.mjs'
import { firefoxVersionAtLeast, validateDataset, validatePairedTimings, validateRun, validateStorageEligibility } from '../lib/results.mjs'
import { readJsonFile } from '../lib/json-file.mjs'
import { isSettledManabitanReceipt } from '../lib/manabitan-maintenance.mjs'

const datasets = JSON.parse(await readFile(new URL('../bench/datasets.json', import.meta.url), 'utf8'))
const projects = JSON.parse(await readFile(new URL('../bench/projects.json', import.meta.url), 'utf8'))
const timings = ['durationMs', 'firstLookupMs', 'importAndFirstLookupMs']
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const sameRuntime = (a, b) => record(a) && record(b) && isDeepStrictEqual(a, b)
const check = (condition, message) => { if (!condition) throw new Error(message) }

function verifyManabitanMaintenance(observation, dictionaryTitle, status) {
  const validGeneration = value => value === null || (typeof value === 'string' && value.length > 0 && value.length <= 256)
  check(record(observation) && observation.dictionaryTitle === dictionaryTitle
    && validGeneration(observation.generationId) && validGeneration(observation.restartGenerationId),
  'manabitan: maintenance observation must identify the imported dictionary and both generation observations')
  const { generationId, restartGenerationId, afterImport, afterRestart } = observation
  const settled = (receipt, generation) => record(receipt) && isSettledManabitanReceipt(receipt, dictionaryTitle, generation)
  check(afterImport === null || settled(afterImport, generationId),
    'manabitan: post-import maintenance receipt is invalid for the imported generation')
  check(afterRestart === null || (afterImport !== null && generationId === restartGenerationId && settled(afterRestart, restartGenerationId)),
    'manabitan: restarted maintenance receipt is invalid for the imported generation')
  if (status === 'measured') {
    check(afterImport !== null && afterRestart !== null && afterImport.phase === afterRestart.phase,
      'manabitan: measured storage needs matching settled maintenance receipts after import and restart')
  }
}

function validStorageSettling(observation, minimumPolls = 4, timeoutMs = 15_000) {
  // N readings spaced at least 250 ms apart span at least N − 1 intervals.
  return record(observation) && Number.isSafeInteger(observation.stablePolls)
    && observation.stablePolls >= minimumPolls && Number.isFinite(observation.quiescenceMs)
    && observation.quiescenceMs >= (observation.stablePolls - 1) * 250
    && observation.quiescenceMs <= timeoutMs
}

/** Checks recorded consistency only; does not attest hardware, clocks or source execution. */
export function verifyEvidence(run, evidence) {
  validateRun(run, { publication: false })
  check(run.schemaVersion >= 2, 'Evidence verification requires a schema version 2, 3 or 4 paired run')
  const current = run.schemaVersion >= 3
  const storageCurrent = run.schemaVersion === 4
  validateDataset(run.dataset)
  const dataset = datasets.find(item => item.id === run.dataset.id && item.sha256 === run.dataset.sha256)
  const probe = getDatasetProbe(dataset, run.protocol.id)
  check(run.protocol.lookupTerm === probe.term, 'Run lookup term differs from the locked dictionary query')
  if (current) {
    check(run.protocol.expectedExpression === probe.expression, 'Run expression differs from the locked dictionary expression')
  }
  check(run.results.every(result => result.error?.trim() !== 'Import has not completed.'), 'Evidence belongs to an interrupted checkpoint')
  check(record(evidence) && evidence.id === run.id, 'Evidence run ID does not match the result')
  if (current) check(evidence.evidenceVersion === (run.source.evidenceVersion ?? run.schemaVersion) && evidence.protocolId === run.protocol.id && evidence.suiteCommit === run.source.suiteCommit, 'Evidence protocol or suite revision differs from the result')
  const archiveRequired = run.source.evidenceVersion === 5
  check(record(evidence.preparations) && record(evidence.errors) && Array.isArray(evidence.samples), 'Evidence needs preparations, errors and samples')
  const ids = run.results.map(result => result.project)
  const browser = run.protocol.browser ?? 'chromium'
  const firefox = browser === 'firefox'
  const selected = new Set(ids)
  check([...Object.keys(evidence.preparations), ...Object.keys(evidence.errors)].every(id => selected.has(id)), 'Evidence contains an unselected project')
  const totalRounds = run.protocol.warmups + run.protocol.iterations
  check(evidence.samples.length <= totalRounds * ids.length, 'Evidence contains too many samples')
  const byProject = new Map(ids.map(id => [id, []]))
  for (const sample of evidence.samples) {
    check(record(sample) && selected.has(sample.project), 'Evidence sample has no selected project')
    byProject.get(sample.project).push(sample)
  }

  const summaries = []
  for (const result of run.results) {
    const id = result.project
    const project = projects.find(project => project.id === id)
    const native = project.kind === 'native'
    const runtimeName = native ? 'Native C++' : firefox ? 'Firefox' : 'Chromium'
    const samples = byProject.get(id)
    const hasEngineMode = id === 'hachidori' && (firefox || samples.some(sample => Object.hasOwn(sample.validation ?? {}, 'engineMode')))
    let engineMode
    const hasPreparation = Object.hasOwn(evidence.preparations, id)
    const hasError = Object.hasOwn(evidence.errors, id)
    check(result.status === 'ok' ? !hasError : hasError && typeof evidence.errors[id] === 'string' && evidence.errors[id].trim().length > 0,
      `${id}: status and error evidence disagree; the run may be incomplete or interrupted`)
    if (result.status === 'unavailable') {
      check(!hasPreparation && samples.length === 0 && result.samples.length === 0, `${id}: unavailable project has preparation or sample evidence`)
      check(result.artifactSha256 === undefined && result.version === 'source build unavailable', `${id}: unavailable project has contradictory build provenance`)
    } else {
      const prepared = evidence.preparations[id]
      check(hasPreparation && record(prepared), `${id}: preparation evidence is missing`)
      check((native ? prepared.build?.revision : prepared.revision) === result.revision, `${id}: prepared source revision differs from the result`)
      check(/^[a-f0-9]{64}$/.test(prepared.packageSha256 ?? '') && prepared.packageSha256 === result.artifactSha256,
        `${id}: prepared package hash differs from the result`)
      check(prepared.version === result.version, `${id}: prepared version differs from the result`)
      const build = prepared.build
      if (native) {
        check(build.type === 'Release' && record(build.flags)
          && ['CFLAGS', 'CXXFLAGS', 'LDFLAGS'].every(flag => typeof build.flags[flag] === 'string' && build.flags[flag].trim() === ''),
        `${id}: preparation does not record the default Release build`)
        check(typeof build.compiler === 'string' && build.compiler.trim()
          && prepared.version === `${result.revision.slice(0, 12)} · ${build.compiler} · Release`,
        `${id}: compiler build identity differs from the prepared version`)
      } else {
        check(prepared.repository === project.repository, `${id}: prepared source repository differs from the project`)
        check((current ? prepared.browser : prepared.browser ?? 'chromium') === browser, `${id}: prepared browser differs from the selected runtime`)
        check(record(build) && (id === 'hachidori'
          ? build.kind === 'upstream-vendored' && (firefox
            ? build.target === 'firefox' && build.command === 'python3 scripts/build-firefox.py --output-dir <prepared-extension>'
            : build.command === null && (!Object.hasOwn(build, 'target') || build.target === 'chrome'))
          : build.kind === 'upstream-source' && build.target === (firefox ? 'firefox' : 'chrome')), `${id}: preparation differs from the production browser build`)
        if (current && id !== 'hachidori') {
          const command = `npm ci && npm run license-report:html && npm run build -- --target ${firefox ? 'firefox' : 'chrome'} --version 0.0.0`
          check(build.command === command, `${id}: recorded command differs from the production browser build`)
          if (id === 'owotan') {
            check(build.engineCommand === 'npm run build:hoshidicts' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(build.emscripten ?? ''),
              `${id}: recorded OwOtan engine build command or Emscripten version is missing or invalid`)
          }
        }
        if (firefox) {
          check(typeof prepared.geckoAddonId === 'string' && prepared.geckoAddonId.length > 0 && prepared.geckoAddonId.length <= 255
            && !/[\s\u0000-\u001f]/u.test(prepared.geckoAddonId), `${id}: prepared Gecko add-on ID is missing or invalid`)
          check(typeof prepared.minimumBrowserVersion === 'string'
            && firefoxVersionAtLeast(prepared.minimumBrowserVersion, prepared.minimumBrowserVersion), `${id}: prepared Firefox minimum version is missing or invalid`)
        }
      }
      check(result.status === 'ok' ? samples.length === totalRounds : samples.length < totalRounds,
        `${id}: sample count contradicts completion status`)
      const measured = Math.max(0, samples.length - run.protocol.warmups)
      check(result.samples.length === measured, `${id}: measured sample counts differ`)
      for (const [index, sample] of samples.entries()) {
        const round = index - run.protocol.warmups
        check(sample.round === round && sample.warmup === (round < 0), `${id}: evidence rounds must be an uninterrupted warm-up and measurement prefix`)
        validatePairedTimings(sample)
        if (current) {
          check(Number.isFinite(sample.settleDurationMs) && sample.settleDurationMs >= run.protocol.settleMs && sample.settleDurationMs <= 60_000,
            `${id}: measured settle interval is missing or outside the protocol bounds`)
        }
        if (storageCurrent) {
          const storage = sample.storageMeasurement
          const expectedAdapter = native ? 'native-dictionary-files' : `${firefox ? 'firefox' : 'chromium'}-extension-origin`
          check(record(storage) && storage.method === 'targeted-persistent-bytes-v1' && storage.adapter === expectedAdapter,
            `${id}: targeted storage evidence or adapter identity is missing`)
          check(sample.storageStatus === storage.status, `${id}: public storage status differs from the evidence`)
          const hasDiagnostic = Object.hasOwn(storage, 'diagnostic')
          validateStorageEligibility(result, storage.status, storage.reason, hasDiagnostic)
          const expectedComponentKeys = native ? ['dictionaryFilesBytes'] : ['extensionLocalBytes', 'originStorageBytes']
          const validComponents = components => record(components)
            && isDeepStrictEqual(Object.keys(components).sort(), expectedComponentKeys)
            && Object.values(components).every(value => Number.isSafeInteger(value) && value >= 0)
          const sumComponents = components => Object.values(components).reduce((sum, value) => sum + value, 0)
          const checkComponents = (components, baselineBytes, finalBytes) => record(components)
            && validComponents(components.baseline) && validComponents(components.final)
            && sumComponents(components.baseline) === baselineBytes && sumComponents(components.final) === finalBytes
          if (storage.status === 'measured') {
            check(!Object.hasOwn(storage, 'reason')
              && (!native || !Object.hasOwn(storage, 'liveSettling')),
            `${id}: measured storage includes evidence from an incompatible adapter or status`)
            check(Number.isSafeInteger(storage.baselineBytes) && storage.baselineBytes >= 0
              && Number.isSafeInteger(storage.finalBytes) && storage.finalBytes > 0
              && Number.isSafeInteger(storage.deltaBytes) && storage.deltaBytes > 0
              && storage.finalBytes - storage.baselineBytes === storage.deltaBytes,
            `${id}: storage baseline, final size and growth are inconsistent`)
            check(validStorageSettling(storage), `${id}: storage quiescence evidence is incomplete or out of bounds`)
            check(checkComponents(storage.components, storage.baselineBytes, storage.finalBytes),
              `${id}: storage component evidence does not sum to its recorded byte totals`)
            if (!native) check(storage.components.final.originStorageBytes > storage.components.baseline.originStorageBytes,
              `${id}: extension-origin dictionary storage did not grow`)
            if (!native) check(validStorageSettling(storage.liveSettling)
              && validComponents(storage.liveSettling.components) && storage.liveSettling.components.originStorageBytes > 0,
            `${id}: live post-import storage settling is invalid or does not contain origin data`)
            check(sample.storageBytes === storage.deltaBytes && sample.storageUnavailableReason === undefined
              && sample.storageBaselineBytes === undefined && sample.storageFinalBytes === undefined,
            `${id}: public storage bytes differ from the verified evidence`)
          } else {
            check(storage.status === 'unavailable' && storage.reason === sample.storageUnavailableReason
              && !Object.hasOwn(sample, 'storageBytes')
              && ['baselineBytes', 'finalBytes', 'deltaBytes', 'quiescenceMs', 'stablePolls', 'components', 'liveSettling']
                .every(key => !Object.hasOwn(storage, key)),
            `${id}: storage unavailability must be explicit and cannot claim measured bytes`)
            if (hasDiagnostic) {
              const diagnostic = storage.diagnostic
              check(record(diagnostic) && diagnostic.status === 'diagnostic-only' && diagnostic.adapter === expectedAdapter
                && Number.isSafeInteger(diagnostic.baselineBytes) && diagnostic.baselineBytes >= 0
                && Number.isSafeInteger(diagnostic.finalBytes) && diagnostic.finalBytes >= 0
                && diagnostic.finalBytes - diagnostic.baselineBytes === diagnostic.deltaBytes
                && checkComponents(diagnostic.components, diagnostic.baselineBytes, diagnostic.finalBytes)
                && validStorageSettling(diagnostic)
                && sample.storageBaselineBytes === diagnostic.baselineBytes
                && sample.storageFinalBytes === diagnostic.finalBytes
                && validStorageSettling(diagnostic.liveSettling, 45, 60_000)
                && validComponents(diagnostic.liveSettling.components),
              `${id}: diagnostic storage observation is invalid or exposed as a qualified measurement`)
            } else {
              check(sample.storageBaselineBytes === undefined && sample.storageFinalBytes === undefined,
                `${id}: public diagnostic storage bytes lack matching evidence`)
            }
          }
        }
        check(sample.verified === true, `${id}: sample is not verified`)
        check((native ? sample.termCount : sample.observedRows) === dataset.termCount, `${id}: sample row count differs from the dictionary`)
        for (const field of ['termCount', 'observedRows']) {
          if (Object.hasOwn(sample, field)) check(sample[field] === dataset.termCount, `${id}: sample has contradictory row counts`)
        }
        check(sameRuntime(sample.runtime, result.runtime) && sample.runtime.name === runtimeName && sample.runtime.version !== 'not run',
          `${id}: sample runtime differs from the result`)
        const validation = sample.validation
        check(record(validation) && validation.probe === probe.term, `${id}: validation query differs from the dictionary`)
        if (native) {
          check(sample.runtime.version === prepared.version, `${id}: native runtime differs from the prepared binary`)
          check(validation.verified === true && validation.firstLookup === true && positiveInteger(validation.queryMatches), `${id}: first native lookup validation is missing`)
          check(validation.title === dataset.expectedTitle && validation.revision === dataset.revision,
            `${id}: native dictionary identity differs from the lock`)
          check(validation.importedTermCount === dataset.termCount && validation.persistedTermCount === dataset.termCount,
            `${id}: native persisted row count differs from the dictionary`)
          const fingerprints = ['archiveFingerprint', 'firstLookupFingerprint', 'restartFingerprint']
          if (archiveRequired || fingerprints.some(key => Object.hasOwn(validation, key))) {
            const archive = validation.archiveFingerprint
            check(record(archive) && positiveInteger(archive.definitionCount) && typeof archive.definitionSha256 === 'string'
              && /^[0-9a-f]{64}$/.test(archive.definitionSha256)
              && fingerprints.every(key => validation[key]?.definitionCount === archive.definitionCount
                && validation[key]?.definitionSha256 === archive.definitionSha256),
            `${id}: first and reopened native lookups must match the archive fingerprint`)
          }
          // Early v2 evidence omitted expectedExpression and used the query as
          // its expected headword. That is valid only when both lock fields agree.
          check(current || Object.hasOwn(validation, 'expectedExpression')
             ? validation.expectedExpression === probe.expression : probe.term === probe.expression,
            `${id}: expected expression is missing or differs from the dictionary`)
        } else {
          check(sample.observedTitle === dataset.expectedTitle, `${id}: browser dictionary title differs from the lock`)
          check(sample.browserVersion === sample.runtime.version, `${id}: browser version differs from the runtime`)
          check(sample.timingBoundary === 'file-input-change-to-import-ui-ready'
            && sample.firstLookupTimingBoundary === 'import-ui-ready-to-first-definition-data-response', `${id}: browser timing boundaries differ`)
          check(['title', 'rowCount', 'lookup', 'restart'].every(field => validation[field] === true), `${id}: browser persistence validation is missing`)
          const lookup = validation.firstLookup
          check(record(lookup) && lookup.probe === probe.term && positiveInteger(lookup.entryCount) && positiveInteger(lookup.definitionCount),
            `${id}: first browser definition lookup validation is missing`)
          if (current || firefox || ['expectedExpression', 'postImportDefinitionCount', 'restartDefinitionCount'].some(field => Object.hasOwn(validation, field))) {
            check(validation.expectedExpression === probe.expression
              && validation.postImportDefinitionCount === lookup.definitionCount && validation.restartDefinitionCount === lookup.definitionCount,
            `${id}: post-import or restarted definition validation is missing or differs from the dictionary`)
          }
          const hashes = [lookup.definitionSha256, validation.postImportDefinitionSha256, validation.restartDefinitionSha256]
          if (hashes.some(hash => hash !== undefined)) {
            check(typeof hashes[0] === 'string' && /^[0-9a-f]{64}$/.test(hashes[0]) && hashes.every(hash => hash === hashes[0]),
              `${id}: post-import and restarted definition fingerprints must match the first lookup`)
          }
          if (archiveRequired || Object.hasOwn(validation, 'archiveFingerprint')) {
            const archive = validation.archiveFingerprint
            check(record(archive) && typeof archive.definitionSha256 === 'string' && /^[0-9a-f]{64}$/.test(archive.definitionSha256)
              && positiveInteger(archive.definitionCount) && hashes.every(hash => hash === archive.definitionSha256)
              && [lookup.definitionCount, validation.postImportDefinitionCount, validation.restartDefinitionCount]
                .every(count => count === archive.definitionCount), `${id}: lookup evidence differs from the archive fingerprint`)
          }
          if (firefox) {
            check(firefoxVersionAtLeast(sample.runtime.version, prepared.minimumBrowserVersion), `${id}: Firefox runtime does not meet the prepared minimum version`)
            check(validation.extensionId === prepared.geckoAddonId && validation.restartExtensionId === prepared.geckoAddonId,
              `${id}: installed or restarted Gecko add-on ID differs from preparation`)
          }
          if (current || firefox || Object.hasOwn(validation, 'restartRuntime')) {
            check(sameRuntime(validation.restartRuntime, sample.runtime), `${id}: restarted runtime differs from the measured runtime`)
          }
          if (storageCurrent && id === 'manabitan') {
            if (sample.storageUnavailableReason !== 'background-optimization-completion-unobservable') {
              verifyManabitanMaintenance(validation.maintenanceObservation, sample.observedTitle, sample.storageStatus)
            } else {
              const completion = validation.optimizationCompletion
              check(!Object.hasOwn(validation, 'maintenanceObservation') && record(completion) && typeof completion.afterImport === 'string'
                && typeof completion.afterRestart === 'string'
                && completion.afterImport.trim().length > 0 && completion.afterRestart.trim().length > 0,
              `${id}: optimizer completion visibility must be recorded after import and restart`)
            }
          }
          if (hasEngineMode) {
            const modes = validation.engineMode
            check(record(modes) && ['before', 'afterImport', 'afterRestart'].every(phase => record(modes[phase])
              && Object.keys(modes[phase]).length === 2 && ['opfs', 'idbfs'].includes(modes[phase].storageBackend)
              && typeof modes[phase].threaded === 'boolean'), `${id}: observed storage or threading mode is missing or invalid`)
            check(isDeepStrictEqual(modes.before, modes.afterImport) && isDeepStrictEqual(modes.before, modes.afterRestart)
              && (!engineMode || isDeepStrictEqual(engineMode, modes.before)), `${id}: storage or threading mode changed during the run`)
            engineMode = modes.before
          }
          check(Array.isArray(sample.diagnostics) && sample.diagnostics.every(item => typeof item === 'string'), `${id}: browser diagnostics record is invalid`)
        }
        if (round >= 0) {
          const published = result.samples[round]
          check(published.iteration === round + 1 && timings.every(metric => published[metric] === sample[metric]),
            `${id}: published sample timings or iteration differ from the evidence`)
          if (current) check(published.settleDurationMs === sample.settleDurationMs, `${id}: published settle interval differs from the evidence`)
          if (storageCurrent) check(published.storageStatus === sample.storageStatus
            && published.storageBytes === sample.storageBytes
            && published.storageUnavailableReason === sample.storageUnavailableReason
            && published.storageBaselineBytes === sample.storageBaselineBytes
            && published.storageFinalBytes === sample.storageFinalBytes,
          `${id}: published storage data differs from the evidence`)
        }
      }
    }
    if (samples.length === 0) check(result.runtime.name === runtimeName && result.runtime.version === 'not run', `${id}: runtime has no sample evidence`)
    summaries.push({ project: id, status: result.status, warmups: Math.min(samples.length, run.protocol.warmups), measured: result.samples.length })
  }
  const expectedOrder = []
  for (let round = -run.protocol.warmups; round < run.protocol.iterations; round++) {
    for (const id of executionOrder(ids, run.protocol.orderSeed, round < 0 ? round + run.protocol.warmups : round)) {
      if (byProject.get(id).some(sample => sample.round === round)) expectedOrder.push(`${id}:${round}`)
    }
  }
  check(evidence.samples.every((sample, index) => `${sample.project}:${sample.round}` === expectedOrder[index]), 'Evidence execution order differs from the recorded seed and rotation')
  const successful = summaries.filter(project => project.status === 'ok').length
  let publishable = false
  try {
    validateRun(run)
    publishable = true
  } catch { /* Consistent smoke or failed-only runs remain reviewable. */ }
  return {
    id: run.id,
    consistent: true,
    complete: successful === summaries.length,
    publishable,
    projects: summaries,
    measuredSamples: summaries.reduce((total, project) => total + project.measured, 0),
    warmupSamples: summaries.reduce((total, project) => total + project.warmups, 0),
    diagnostics: evidence.samples.reduce((total, sample) => total + (Array.isArray(sample.diagnostics) ? sample.diagnostics.length : 0), 0),
  }
}

function selectFields(value, keys) {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
}

// Retain the verification fields for reviewed Manabitan publications. Omit
// local paths, raw errors, diagnostics, and unrelated build and lookup details.
export function evidenceForPublication(evidence) {
  const settled = value => selectFields(value, ['components', 'quiescenceMs', 'stablePolls'])
  const storage = value => {
    const projected = selectFields(value, ['status', 'method', 'adapter', 'reason', 'baselineBytes', 'finalBytes', 'deltaBytes', 'quiescenceMs', 'stablePolls'])
    if (value.components) projected.components = selectFields(value.components, ['baseline', 'final'])
    if (value.liveSettling) projected.liveSettling = settled(value.liveSettling)
    return projected
  }
  const receipt = value => value === null ? null : selectFields(value, [
    'dictionaryTitle', 'generationId', 'strategyVersion', 'phase', 'indexReady', 'backendPending', 'workerPending', 'lookupWarmError',
  ])
  return {
    ...selectFields(evidence, ['id', 'evidenceVersion', 'protocolId', 'suiteCommit']),
    preparations: Object.fromEntries(Object.entries(evidence.preparations).map(([id, entry]) => {
      const fields = selectFields(entry, ['version', 'packageSha256'])
      if (id === 'hoshidicts') {
        fields.build = {
          ...selectFields(entry.build, ['revision', 'type', 'compiler']),
          flags: selectFields(entry.build.flags, ['CFLAGS', 'CXXFLAGS', 'LDFLAGS']),
        }
      } else {
        Object.assign(fields, selectFields(entry, ['browser', 'revision', 'repository']))
        if (entry.browser === 'firefox') Object.assign(fields, selectFields(entry, ['geckoAddonId', 'minimumBrowserVersion']))
        fields.build = selectFields(entry.build, ['kind', 'target', 'command'])
        if (id === 'owotan') Object.assign(fields.build, selectFields(entry.build, ['engineCommand', 'emscripten']))
      }
      return [id, fields]
    })),
    errors: Object.fromEntries(Object.keys(evidence.errors).map(id => [id, 'See the companion result for the failure reason.'])),
    samples: evidence.samples.map(sample => {
      const { project, validation, storageMeasurement } = sample
      const sampleFields = selectFields(sample, [
        'project', 'round', 'warmup', 'durationMs', 'firstLookupMs', 'importAndFirstLookupMs', 'settleDurationMs',
        'verified', 'runtime', 'storageStatus', 'storageBytes', 'storageUnavailableReason', 'storageBaselineBytes', 'storageFinalBytes',
      ])
      const validationFields = selectFields(validation, ['probe', 'expectedExpression'])
      if (project === 'hoshidicts') {
        sampleFields.termCount = sample.termCount
        Object.assign(validationFields, selectFields(validation, [
          'verified', 'firstLookup', 'queryMatches', 'title', 'revision', 'importedTermCount', 'persistedTermCount',
        ]))
        for (const key of ['archiveFingerprint', 'firstLookupFingerprint', 'restartFingerprint']) {
          if (Object.hasOwn(validation, key)) validationFields[key] = selectFields(validation[key], ['definitionCount', 'definitionSha256'])
        }
      } else {
        Object.assign(sampleFields, selectFields(sample, [
          'observedRows', 'observedTitle', 'browserVersion', 'timingBoundary', 'firstLookupTimingBoundary',
        ]), { diagnostics: [] })
        Object.assign(validationFields, selectFields(validation, [
          'title', 'rowCount', 'lookup', 'restart', 'postImportDefinitionCount', 'restartDefinitionCount', 'restartRuntime',
          'postImportDefinitionSha256', 'restartDefinitionSha256',
        ]), { firstLookup: selectFields(validation.firstLookup, ['probe', 'entryCount', 'definitionCount', 'definitionSha256']) })
        if (Object.hasOwn(validation, 'archiveFingerprint')) {
          validationFields.archiveFingerprint = selectFields(validation.archiveFingerprint, ['definitionCount', 'definitionSha256'])
        }
        if (sample.runtime.name === 'Firefox') {
          Object.assign(validationFields, selectFields(validation, ['extensionId', 'restartExtensionId']))
        }
        if (project === 'hachidori' && validation.engineMode) {
          validationFields.engineMode = selectFields(validation.engineMode, ['before', 'afterImport', 'afterRestart'])
        }
        if (project === 'manabitan') {
          const observation = validation.maintenanceObservation
          if (observation) {
            validationFields.maintenanceObservation = {
              ...selectFields(observation, ['dictionaryTitle', 'generationId', 'restartGenerationId']),
              afterImport: receipt(observation.afterImport),
              afterRestart: receipt(observation.afterRestart),
            }
          } else {
            validationFields.optimizationCompletion = selectFields(validation.optimizationCompletion, ['afterImport', 'afterRestart'])
          }
        }
      }
      return {
        ...sampleFields,
        storageMeasurement: {
          ...storage(storageMeasurement),
          ...(storageMeasurement.diagnostic ? { diagnostic: storage(storageMeasurement.diagnostic) } : {}),
        },
        validation: validationFields,
      }
    }),
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node scripts/verify-evidence.mjs RESULT.json EVIDENCE.json\nChecks recorded consistency; does not independently certify hardware, timings or source execution.')
    return
  }
  check(args.length === 2, 'Usage: node scripts/verify-evidence.mjs RESULT.json EVIDENCE.json')
  const { value: run } = await readJsonFile(args[0])
  const { value: evidence } = await readJsonFile(args[1], { limit: 16 * 1024 * 1024, label: 'Evidence' })
  const summary = verifyEvidence(run, evidence)
  const counts = ['ok', 'failed', 'unavailable'].map(status => `${summary.projects.filter(project => project.status === status).length} ${status}`).join(', ')
  console.log(`Consistent ${summary.complete ? 'complete' : 'partial'} evidence: ${summary.id}`)
  console.log(`${counts}; ${summary.measuredSamples} measured samples and ${summary.warmupSamples} warm-ups checked.`)
  console.log(summary.publishable ? 'Complete successful projects meet the publication sample requirements.' : 'This run does not meet publication sample requirements.')
  if (summary.diagnostics) console.log(`${summary.diagnostics} page diagnostics recorded; diagnostic content omitted.`)
  console.log('Internal consistency only; hardware, timings and source execution are not independently certified.')
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`Evidence check failed: ${error.message}`)
    process.exitCode = 1
  })
}
