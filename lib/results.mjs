import { readFile, readdir } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import Ajv from 'ajv'
import { currentProtocol, getDatasetProbe } from '../bench/dataset.mjs'
import { readJsonFile } from './json-file.mjs'
import { maintenanceReceiptRevisions } from './manabitan-maintenance.mjs'

const schema = JSON.parse(await readFile(new URL('../schema/run.schema.json', import.meta.url), 'utf8'))
const validateSchema = new Ajv({ allErrors: true, strict: true }).compile(schema)
const datasets = JSON.parse(await readFile(new URL('../bench/datasets.json', import.meta.url), 'utf8'))
const metrics = new Set(['durationMs', 'firstLookupMs', 'importAndFirstLookupMs'])
const summaryMetrics = new Set([...metrics, 'storageBytes'])

function parseFirefoxVersion(value) {
  const match = typeof value === 'string' && /^(\d+(?:\.\d+){0,3})([ab]\d+|esr)?$/u.exec(value)
  if (!match) return null
  const parts = match[1].split('.').map(Number)
  return parts.every(Number.isSafeInteger) ? { parts, prerelease: Boolean(match[2] && match[2] !== 'esr') } : null
}

export function firefoxVersionAtLeast(version, minimum) {
  if (typeof minimum !== 'string' || !/^\d+(?:\.\d+){1,3}$/u.test(minimum)) return false
  const actual = parseFirefoxVersion(version)
  const required = parseFirefoxVersion(minimum)
  if (!actual || !required) return false
  for (let index = 0; index < Math.max(actual.parts.length, required.parts.length); index++) {
    const difference = (actual.parts[index] ?? 0) - (required.parts[index] ?? 0)
    if (difference) return difference > 0
  }
  return !actual.prerelease
}

export function validateDataset(dataset) {
  const locked = datasets.find(item => item.id === dataset.id && item.sha256 === dataset.sha256)
  const fields = ['id', 'name', 'revision', 'sha256', 'bytes', 'termCount', 'sourceUrl']
  if (!locked || fields.some(field => dataset[field] !== locked[field])) {
    throw new Error('Dataset metadata does not match a checked-in archive lock')
  }
  return dataset
}

export function validatePairedTimings(sample) {
  for (const metric of metrics) {
    if (!Number.isFinite(sample?.[metric]) || sample[metric] <= 0 || sample[metric] > 3_600_000) {
      throw new Error(`Invalid duration: ${metric} must be finite and between 0 and 3600000 ms`)
    }
  }
  const { durationMs, firstLookupMs, importAndFirstLookupMs } = sample
  // All three intervals use the same monotonic clock. Allow arithmetic
  // rounding, not an independently measured or reconstructed total.
  const total = durationMs + firstLookupMs
  const tolerance = Math.max(1e-6, 8 * Number.EPSILON * total)
  if (importAndFirstLookupMs < durationMs || Math.abs(importAndFirstLookupMs - total) > tolerance) {
    throw new Error('Import plus first lookup must equal the paired sample durations')
  }
  return sample
}

export function requiresPublishedEvidence(run) {
  if (run.schemaVersion !== 4) return false
  if (run.source.evidenceVersion === 5) return true
  return run.results.some(result => result.project === 'manabitan'
    && result.samples.some(sample => sample.storageStatus === 'measured'))
}

export function validatePublicationFormat(run) {
  if (run.schemaVersion !== 4 || run.protocol.id !== currentProtocol || run.source.evidenceVersion !== 5) {
    throw new Error(`Publication requires schema 4, protocol ${currentProtocol}, and evidence version 5`)
  }
  const workflowUrl = run.source.workflowUrl
  if (workflowUrl && !/^https:\/\/github\.com\/ManabiIO\/yomitan-benchmark\/actions\/runs\/[0-9]+$/i.test(workflowUrl)) {
    throw new Error('Published workflow evidence must link to ManabiIO/yomitan-benchmark')
  }
}

export function validateStorageEligibility({ project, revision }, status, unavailableReason, hasDiagnostic) {
  // A revision can gain support after a run. Its original diagnostic counters
  // still describe an unobserved optimizer and can never qualify as measured.
  if (project === 'manabitan' && status === 'unavailable' && unavailableReason === 'background-optimization-completion-unobservable') return
  const unreviewedManabitan = project === 'manabitan' && !maintenanceReceiptRevisions.has(revision)
  if (unreviewedManabitan && status === 'measured') {
    throw new Error(`${project}: storage must remain unqualified while background optimization is unobservable`)
  }
  if (status === 'unavailable') {
    const unavailableReasons = ['storage-quiescence-unavailable', project === 'hoshidicts' ? 'native-dictionary-bytes-unavailable' : 'adapter-storage-api-unavailable']
    if (unreviewedManabitan || !unavailableReasons.includes(unavailableReason)) {
      throw new Error(`${project}: storage unavailable reason does not match the adapter`)
    }
  }
  if (hasDiagnostic) {
    throw new Error(`${project}: diagnostic storage observations do not match the adapter or status`)
  }
}

export function validateRun(run, { publication = true } = {}) {
  if (!validateSchema(run)) {
    throw new Error(`Invalid run: ${validateSchema.errors.map(error => `${error.instancePath || '/'} ${error.message}`).join('; ')}`)
  }
  if (run.source.evidenceVersion !== undefined && run.schemaVersion !== 4) throw new Error('Archive evidence requires a v4 storage run')
  if (run.protocol.id === currentProtocol && run.source.evidenceVersion !== 5) throw new Error('Single-kanji runs require archive evidence version 5')
  if (!Number.isFinite(Date.parse(run.createdAt))) throw new Error('Invalid run date')
  if (new Date(run.createdAt).toISOString() !== run.createdAt.replace(/Z$/, run.createdAt.includes('.') ? 'Z' : '.000Z')) {
    throw new Error('Invalid calendar date')
  }
  if (Date.parse(run.createdAt) > Date.now() + 24 * 60 * 60 * 1000) throw new Error('Run date is in the future')
  if (publication && (run.protocol.iterations < 3 || (run.schemaVersion < 3 && run.protocol.warmups < 1))) {
    throw new Error(run.schemaVersion < 3
      ? 'Published runs need at least 3 measured iterations and 1 warm-up'
      : 'Published runs need at least 3 measured iterations')
  }
  if (run.schemaVersion >= 3 && run.protocol.warmups !== 0) throw new Error('Readiness protocols require zero warm-ups')
  if (publication) {
    validateDataset(run.dataset)
    if (run.schemaVersion >= 2) {
      const locked = datasets.find(item => item.id === run.dataset.id && item.sha256 === run.dataset.sha256)
      const probe = getDatasetProbe(locked, run.protocol.id)
      if (run.protocol.lookupTerm !== probe.term) {
        throw new Error('First lookup term does not match the checked-in dictionary probe')
      }
      if (run.schemaVersion >= 3 && run.protocol.expectedExpression !== probe.expression) {
        throw new Error('Expected definition expression does not match the checked-in dictionary probe')
      }
    }
  }
  if (run.contributor.kind === 'github-actions' && !run.source.workflowUrl) {
    throw new Error('GitHub Actions runs must link their workflow evidence')
  }
  if (run.hardware.availableCores > run.hardware.logicalCores) {
    throw new Error('Available cores cannot exceed logical cores')
  }
  if (run.hardware.memoryLimitBytes > run.hardware.memoryBytes) {
    throw new Error('Memory limit cannot exceed reported memory')
  }
  const projects = new Set()
  const browser = run.protocol.browser ?? 'chromium'
  if (run.schemaVersion === 1 && browser !== 'chromium') throw new Error('Legacy import-only runs use Chromium')
  let firefoxRuntime
  for (const result of run.results) {
    if (projects.has(result.project)) throw new Error(`Duplicate project: ${result.project}`)
    projects.add(result.project)
    if (result.status === 'ok' && (result.samples.length !== run.protocol.iterations || result.error)) {
      throw new Error(`${result.project}: successful results require every iteration and no error`)
    }
    if (result.status !== 'ok' && !result.error) throw new Error(`${result.project}: missing failure reason`)
    if (result.status === 'unavailable' && result.samples.length) throw new Error(`${result.project}: unavailable result cannot have samples`)
    if (result.status === 'failed' && result.samples.length >= run.protocol.iterations) {
      throw new Error(`${result.project}: failed results cannot contain every measured iteration`)
    }
    if (publication && result.error?.trim() === 'Import has not completed.') {
      throw new Error(`${result.project}: unfinished checkpoint cannot be published`)
    }
    const native = result.project === 'hoshidicts'
    if (result.runtime.name !== (native ? 'Native C++' : browser === 'firefox' ? 'Firefox' : 'Chromium')) {
      throw new Error(`${result.project}: runtime does not match the project adapter`)
    }
    const recordedFirefox = !native && browser === 'firefox' && result.runtime.version !== 'not run'
    if (recordedFirefox !== Boolean(result.runtime.automation)) {
      throw new Error(`${result.project}: automation provenance must accompany a recorded Firefox runtime only`)
    }
    if (recordedFirefox) {
      if (!parseFirefoxVersion(result.runtime.version)) throw new Error(`${result.project}: invalid Firefox runtime version`)
      if (firefoxRuntime && !isDeepStrictEqual(result.runtime, firefoxRuntime)) {
        throw new Error('All recorded Firefox runtimes in one run must use the same browser and automation')
      }
      firefoxRuntime = result.runtime
    }
    if (result.samples.length && result.runtime.version.trim() === 'not run') {
      throw new Error(`${result.project}: measured samples require a recorded runtime version`)
    }
    if (native && result.runtime.version !== 'not run' && result.runtime.version !== result.version) {
      throw new Error(`${result.project}: native runtime differs from the built version`)
    }
    if (run.schemaVersion >= 2) {
      if (result.status === 'unavailable') {
        if (result.version !== 'source build unavailable' || result.runtime.version !== 'not run') {
          throw new Error(`${result.project}: unavailable result has contradictory build or runtime metadata`)
        }
      } else if (result.version === 'source build unavailable') {
        throw new Error(`${result.project}: prepared result requires a built version`)
      }
    }
    const iterations = new Set()
    for (const sample of result.samples) {
      if (!Number.isFinite(sample.durationMs)) throw new Error(`${result.project}: duration must be finite`)
      if (run.schemaVersion >= 2) {
        try { validatePairedTimings(sample) } catch (cause) {
          throw new Error(`${result.project}: ${cause.message}`, { cause })
        }
        if (run.schemaVersion >= 3 && (!Number.isFinite(sample.settleDurationMs)
          || sample.settleDurationMs < run.protocol.settleMs || sample.settleDurationMs > 60_000)) {
          throw new Error(`${result.project}: invalid pre-import settle duration`)
        }
        if (run.schemaVersion === 4) {
          const hasDiagnostic = Object.hasOwn(sample, 'storageBaselineBytes') || Object.hasOwn(sample, 'storageFinalBytes')
          validateStorageEligibility(result, sample.storageStatus, sample.storageUnavailableReason, hasDiagnostic)
        }
      }
      if (sample.termCount !== run.dataset.termCount) throw new Error(`${result.project}: imported row count differs from source`)
      if (sample.iteration > run.protocol.iterations || iterations.has(sample.iteration)) {
        throw new Error(`${result.project}: duplicate or out-of-range iteration`)
      }
      iterations.add(sample.iteration)
    }
    if (result.status === 'ok' && Array.from({ length: run.protocol.iterations }, (_, i) => i + 1).some(i => !iterations.has(i))) {
      throw new Error(`${result.project}: missing measured iteration`)
    }
    if (result.status === 'failed' && Array.from({ length: result.samples.length }, (_, i) => i + 1).some(i => !iterations.has(i))) {
      throw new Error(`${result.project}: failed samples must be an uninterrupted prefix of measured iterations`)
    }
  }
  if (publication && !run.results.some(result => result.status === 'ok')) throw new Error('No successful results to publish')
  return run
}

export function summarize(samples, metric = 'durationMs') {
  if (!summaryMetrics.has(metric)) throw new Error(`Unknown duration metric: ${metric}`)
  if (!samples.length) return null
  const values = samples.map(sample => typeof sample === 'number' ? sample : sample?.[metric])
  if (metric !== 'durationMs') {
    // A legacy sample never implies a zero-cost lookup. Only entirely missing
    // optional metrics are unavailable; partial records are invalid evidence.
    const absent = samples.map(sample => sample !== null && typeof sample === 'object' && !Object.hasOwn(sample, metric))
    if (absent.every(Boolean)) return null
    if (absent.some(Boolean)) throw new Error(`Incomplete duration metric: ${metric}`)
  }
  if (values.some(value => !Number.isFinite(value) || value <= 0)) throw new Error(metric === 'storageBytes' ? 'Invalid storage measurement' : 'Invalid duration')
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  const median = values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
  return { median, min: values[0], max: values.at(-1), count: values.length }
}

export async function loadResults(directory, options = {}) {
  let names
  try { names = await readdir(directory) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const runs = []
  const ids = new Set()
  for (const name of names.filter(name => name.endsWith('.json') && !name.endsWith('.evidence.json')).sort()) {
    const path = join(directory, name)
    let run
    try { run = validateRun((await readJsonFile(path)).value, options) } catch (error) {
      throw new Error(`${name}: ${error.message}`, { cause: error })
    }
    if (basename(name, '.json') !== run.id) throw new Error(`${name}: filename must match run id`)
    if (ids.has(run.id)) throw new Error(`Duplicate run id: ${run.id}`)
    ids.add(run.id)
    runs.push(run)
  }
  return runs.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id))
}
