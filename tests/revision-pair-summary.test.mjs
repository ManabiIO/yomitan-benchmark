import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeRevisionPairSamples } from '../scripts/revision-pair-summary.mjs'

const sample = (variant, durationMs, firstLookupMs) => ({
  variant,
  durationMs,
  firstLookupMs,
  importAndFirstLookupMs: durationMs + firstLookupMs,
  firstLookup: { probe: '日本', entryCount: 2, definitionCount: 2, definitionSha256: 'c'.repeat(64) },
  runtime: { name: 'Chromium', version: '159.0' },
  artifactSha256: (variant === 'baseline' ? 'a' : 'b').repeat(64),
})

test('revision summary checks alternating order and reports candidate medians and deltas', () => {
  const result = summarizeRevisionPairSamples([
    sample('baseline', 100, 10), sample('candidate', 90, 12),
    sample('candidate', 110, 8), sample('baseline', 120, 9),
  ], 2)
  assert.equal(result.baselineCount, 2)
  assert.equal(result.candidateCount, 2)
  assert.equal(result.metrics.import.baseline, 110)
  assert.equal(result.metrics.import.candidate, 100)
  assert.equal(result.metrics.import.deltaMs, -10)
  assert.equal(result.metrics.firstLookup.deltaMs, 0.5)
  assert.equal(result.metrics.firstLookup.fasterPairs, 1)
  assert.equal(result.metrics.import.fasterPairs, 2)
  assert.equal(result.metrics.importAndFirstLookup.deltaMs, -9.5)
})

test('revision pairs require equivalent lookup data, browser and per-revision package across every run', () => {
  const samples = [sample('baseline', 3, 2), sample('candidate', 2, 1), sample('candidate', 2, 1), sample('baseline', 3, 2)]
  for (const overwrite of [{ definitionSha256: undefined }, { definitionSha256: 'd'.repeat(64) }, { entryCount: 3 }, { definitionCount: 1 }]) {
    const changed = structuredClone(samples)
    Object.assign(changed[1].firstLookup, overwrite)
    assert.throws(() => summarizeRevisionPairSamples(changed, 2), /sample 2.*lookup evidence/)
  }
  for (const update of [{ runtime: { name: 'Chromium', version: '158.0' } }, { artifactSha256: 'f'.repeat(64) }]) {
    const changed = structuredClone(samples)
    Object.assign(changed[2], update)
    assert.throws(() => summarizeRevisionPairSamples(changed, 2), /sample 3.*browser version or package identity/)
  }
})

test('revision summary rejects incomplete, non-alternating and invalid measurements', () => {
  assert.throws(() => summarizeRevisionPairSamples([], 2), /complete baseline\/candidate pairs/)
  assert.throws(() => summarizeRevisionPairSamples([sample('baseline', 1, 1), sample('candidate', 1, 1)], 1), /2 to 6/)
  assert.throws(() => summarizeRevisionPairSamples([
    sample('baseline', 1, 1), sample('candidate', 1, 1), sample('baseline', 1, 1), sample('candidate', 1, 1),
  ], 2), /expected candidate/)
  const invalid = [sample('baseline', 1, 1), sample('candidate', 1, 1), sample('candidate', 1, 1), sample('baseline', 1, 0)]
  assert.throws(() => summarizeRevisionPairSamples(invalid, 2), /measurement 4 is invalid/)
})
