// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { publicationFixture } from './evidence-fixtures.mjs'

const exec = promisify(execFile)
const script = fileURLToPath(new URL('../scripts/run-summary.mjs', import.meta.url))
const nativeFixture = options => publicationFixture({ projectIds: ['hoshidicts'], ...options })

async function summarizeFixture(t, run, evidence) {
  const directory = await mkdtemp(join(tmpdir(), 'benchmark-summary-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, 'artifacts'))
  await writeFile(join(directory, 'artifacts', `${run.id}.json`), JSON.stringify(run))
  if (evidence) await writeFile(join(directory, 'artifacts', `${run.id}.evidence.json`), JSON.stringify(evidence))
  try {
    const { stdout } = await exec(process.execPath, [script], { cwd: directory })
    return { output: stdout, status: 0 }
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error
    return { output: error.stdout, status: error.code }
  }
}

test('a smoke summary identifies unpublishable measurements and offers no submission command', async t => {
  const { run, evidence } = nativeFixture({ smoke: true })
  const { output, status } = await summarizeFixture(t, run, evidence)
  assert.equal(status, 0)
  assert.match(output, /Smoke check only; these timings cannot be submitted or published/)
  assert.match(output, /Request a full benchmark run before submitting results/)
  assert.doesNotMatch(output, /npm run bench -- submit/)
})

test('a full comparison summary only offers submission guidance for a verified pair', async t => {
  const { run, evidence } = nativeFixture()
  const { output, status } = await summarizeFixture(t, run, evidence)
  assert.equal(status, 0)
  assert.match(output, /Native C\+\+ only/)
  assert.match(output, /Evidence check passed/)
  assert.match(output, /npm run verify:evidence/)
  assert.match(output, /npm run bench -- submit/)
  assert.doesNotMatch(output, /Smoke check only/)

  const inconsistent = structuredClone(evidence)
  inconsistent.samples[0].settleDurationMs += 1
  for (const invalidEvidence of [null, inconsistent]) {
    const { output, status } = await summarizeFixture(t, run, invalidEvidence)
    assert.equal(status, 1)
    assert.match(output, /evidence is missing or inconsistent/)
    assert.doesNotMatch(output, /npm run bench -- submit/)
  }
})

test('storage summaries lead with readiness and show first lookup and settled storage', async t => {
  const { run, evidence } = nativeFixture()
  const { output, status } = await summarizeFixture(t, run, evidence)
  assert.equal(status, 0)
  assert.match(output, /5 seconds to settle before timing/)
  assert.match(output, /Project \| Import \+ first lookup median/)
  assert.match(output, /First lookup median \| Settled storage median/)
  assert.match(output, /20\.00 ms \| 0\.10 MiB/)
})

test('failed and interrupted artifacts remain reviewable without submission guidance', async t => {
  const { run, evidence } = nativeFixture()
  const result = run.results[0]
  result.status = 'failed'
  result.samples.pop()
  result.error = 'Import failed during sample 3'
  evidence.samples.pop()
  evidence.errors.hoshidicts = 'Fixture import failure'
  const failed = await summarizeFixture(t, run, evidence)
  assert.equal(failed.status, 0)
  assert.match(failed.output, /This artifact is not publishable/)
  assert.doesNotMatch(failed.output, /npm run bench -- submit/)

  result.error = 'Import has not completed.'
  const interrupted = await summarizeFixture(t, run, evidence)
  assert.equal(interrupted.status, 1)
  assert.match(interrupted.output, /This artifact is not publishable/)
  assert.doesNotMatch(interrupted.output, /npm run bench -- submit/)
})

test('direct comparisons count faster rounds per metric, including ties, only after evidence verification', async t => {
  const { run, evidence } = publicationFixture({ projectIds: ['hachidori', 'manabitan'] })
  const [hachidori, manabitan] = run.results
  for (const [round, sample] of manabitan.samples.entries()) {
    const { durationMs, firstLookupMs } = round === 0 ? hachidori.samples[round] : { durationMs: 900, firstLookupMs: 30 }
    const timings = { durationMs, firstLookupMs, importAndFirstLookupMs: durationMs + firstLookupMs }
    Object.assign(sample, timings)
    Object.assign(evidence.samples.find(sample => sample.project === manabitan.project && sample.round === round), timings)
  }
  const { output, status } = await summarizeFixture(t, run, evidence)
  assert.equal(status, 0)
  assert.match(output, /Faster rounds out of 3/)
  assert.match(output, /Measurement \| hachidori \| manabitan \| Ties/)
  assert.match(output, /Import \+ first lookup \| 0 \| 2 \| 1/)
  assert.match(output, /Import \| 0 \| 2 \| 1/)
  assert.match(output, /First lookup \| 2 \| 0 \| 1/)
  const unverified = await summarizeFixture(t, run, null)
  assert.equal(unverified.status, 1)
  assert.doesNotMatch(unverified.output, /Faster rounds/)
})
