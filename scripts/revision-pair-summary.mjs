// SPDX-License-Identifier: GPL-3.0-or-later
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { summarize, validateRun } from '../lib/results.mjs'
import { readJsonFile } from '../lib/json-file.mjs'
import { verifyEvidence } from './verify-evidence.mjs'

const clean = value => String(value).replaceAll('|', '\\|').replace(/[\r\n]/g, ' ')
const milliseconds = value => `${value.toFixed(2)} ms`

/** Summarize verified single-import measurements after checking alternating order. */
export function summarizeRevisionPairSamples(samples, pairCount) {
  if (!Number.isSafeInteger(pairCount) || pairCount < 2 || pairCount > 6 || samples.length !== pairCount * 2) {
    throw new Error('Revision pair summary needs 2 to 6 complete baseline/candidate pairs')
  }
  const baseline = [], candidate = []
  for (let index = 0; index < samples.length; index++) {
    const expected = (Math.floor(index / 2) % 2 === 0)
      ? (index % 2 === 0 ? 'baseline' : 'candidate')
      : (index % 2 === 0 ? 'candidate' : 'baseline')
    const sample = samples[index]
    if (sample.variant !== expected || !['durationMs', 'firstLookupMs', 'importAndFirstLookupMs'].every(key => Number.isFinite(sample[key]) && sample[key] > 0)) {
      throw new Error(`Revision pair order or measurement ${index + 1} is invalid; expected ${expected}`)
    }
    const first = samples[0]
    const lookup = sample.firstLookup
    if (!/^[0-9a-f]{64}$/.test(lookup?.definitionSha256 ?? '')
      || lookup.definitionSha256 !== first.firstLookup.definitionSha256
      || lookup.entryCount !== first.firstLookup.entryCount || lookup.definitionCount !== first.firstLookup.definitionCount) {
      throw new Error(`Revision comparison sample ${index + 1} returned missing or different lookup evidence`)
    }
    const arm = expected === 'baseline' ? baseline : candidate
    if (!isDeepStrictEqual(sample.runtime, first.runtime) || (arm.length && sample.artifactSha256 !== arm[0].artifactSha256)) {
      throw new Error(`Revision comparison sample ${index + 1} changed browser version or package identity`)
    }
    arm.push(sample)
  }
  const metric = key => {
    const base = summarize(baseline.map(sample => ({ durationMs: sample[key] }))).median
    const cand = summarize(candidate.map(sample => ({ durationMs: sample[key] }))).median
    const fasterPairs = candidate.filter((sample, index) => sample[key] < baseline[index][key]).length
    return { baseline: base, candidate: cand, deltaMs: cand - base, deltaPercent: ((cand - base) / base) * 100, fasterPairs }
  }
  return {
    baselineCount: baseline.length,
    candidateCount: candidate.length,
    metrics: {
      import: metric('durationMs'),
      firstLookup: metric('firstLookupMs'),
      importAndFirstLookup: metric('importAndFirstLookupMs'),
    },
  }
}

async function main() {
  const { BASELINE_REVISION, CANDIDATE_REVISION, REVISION_PAIRS, DATASET } = process.env
  const pairCount = Number(REVISION_PAIRS)
  if (!/^[a-f0-9]{40}$/.test(BASELINE_REVISION ?? '') || !/^[a-f0-9]{40}$/.test(CANDIDATE_REVISION ?? '')
    || BASELINE_REVISION === CANDIDATE_REVISION || !Number.isSafeInteger(pairCount) || pairCount < 2 || pairCount > 6) {
    throw new Error('Set distinct full lowercase baseline/candidate revisions and 2 to 6 pairs')
  }
  const names = await readdir('artifacts').catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const results = names.filter(name => name.endsWith('.json') && !name.endsWith('.evidence.json')).sort()
  const records = []
  for (const name of results) {
    const run = validateRun((await readJsonFile(join('artifacts', name))).value, { publication: false })
    if (run.source?.suiteCommit === undefined) continue
    if (!run.results.some(result => result.project === 'manabitan' && [BASELINE_REVISION, CANDIDATE_REVISION].includes(result.revision))) continue
    if (name !== `${run.id}.json` || run.dataset.id !== DATASET || run.protocol.browser !== 'chromium'
      || run.protocol.iterations !== 1 || run.protocol.warmups !== 0 || run.results.length !== 1
      || run.results[0].project !== 'manabitan' || run.results[0].status !== 'ok') {
      throw new Error(`${name}: revision-pair result has the wrong dataset, protocol, project or status`)
    }
    const evidence = (await readJsonFile(join('artifacts', `${run.id}.evidence.json`), { limit: 16 * 1024 * 1024, label: 'Evidence' })).value
    const verified = verifyEvidence(run, evidence)
    if (!verified.complete || !Array.isArray(run.results[0].samples) || run.results[0].samples.length !== 1
      || run.results[0].samples[0].verified !== true) throw new Error(`${name}: successful sample or result/evidence verification is missing`)
    const result = run.results[0]
    records.push({ run, result, sample: result.samples[0], firstLookup: evidence.samples[0].validation.firstLookup })
  }
  records.sort((left, right) => left.run.createdAt.localeCompare(right.run.createdAt) || left.run.id.localeCompare(right.run.id))
  if (records.length !== pairCount * 2) throw new Error(`Expected ${pairCount * 2} verified revision-pair runs; found ${records.length}`)
  const first = records[0].run
  for (const { run } of records) {
    if (run.source.suiteCommit !== first.source.suiteCommit
      || !isDeepStrictEqual(run.hardware, first.hardware)
      || !isDeepStrictEqual(run.os, first.os)) {
      throw new Error('Revision-pair runs differ in benchmark suite, hardware or operating system')
    }
  }
  const samples = records.map(({ result, sample, firstLookup }) => ({
    variant: result.revision === BASELINE_REVISION ? 'baseline' : result.revision === CANDIDATE_REVISION ? 'candidate' : 'unknown',
    firstLookup,
    runtime: result.runtime,
    artifactSha256: result.artifactSha256,
    durationMs: sample.durationMs,
    firstLookupMs: sample.firstLookupMs,
    importAndFirstLookupMs: sample.importAndFirstLookupMs,
  }))
  const summary = summarizeRevisionPairSamples(samples, pairCount)
  console.log('# Alternating Manabitan revision comparison\n')
  console.log(`Dataset: ${clean(first.dataset.name)} · Chromium · ${pairCount} alternating fresh-profile pairs on one hosted VM.\n`)
  console.log(`Baseline: \`${BASELINE_REVISION}\`  `)
  console.log(`Candidate: \`${CANDIDATE_REVISION}\`\n`)
  console.log(`All samples returned the same ${samples[0].firstLookup.definitionCount} definitions with fingerprint \`${samples[0].firstLookup.definitionSha256}\`. Each revision used one package throughout. Both revisions used the same browser, benchmark suite, hardware and operating system.\n`)
  console.log('| Measurement | Baseline median | Candidate median | Difference of medians | Change | Pairs faster on candidate |\n|---|---:|---:|---:|---:|---:|')
  for (const [label, key] of [['Import', 'import'], ['First lookup', 'firstLookup'], ['Import + first lookup', 'importAndFirstLookup']]) {
    const value = summary.metrics[key]
    console.log(`| ${label} | ${milliseconds(value.baseline)} | ${milliseconds(value.candidate)} | ${value.deltaMs >= 0 ? '+' : ''}${milliseconds(value.deltaMs)} | ${value.deltaPercent >= 0 ? '+' : ''}${value.deltaPercent.toFixed(1)}% | ${value.fasterPairs}/${pairCount} |`)
  }
  console.log('')
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  try { await main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}
