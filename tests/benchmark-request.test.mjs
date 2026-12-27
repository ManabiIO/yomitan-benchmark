import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'
import { resolveBenchmarkRequest } from '../scripts/benchmark-request.mjs'

const standard = 'jmdict-en-2026-02-16'
const names = 'jmnedict-2026-02-16'
const jitendex = 'jitendex-2026-10-03'
const vndb = 'vndb-characters-1-0-0'
const comparisons = [
  ['hoshidicts-manabitan', 'hoshidicts,manabitan'],
  ['hachidori-manabitan', 'hachidori,manabitan'],
]
const developRevision = '5cc93d53921ba8ffb6a5dd0a2d1b95285d97d29b'
const baselineRevision = 'd5d0f655600a0fcf9156814d53e2f4d9e1375be0'
const candidateRevision = '80cb3f13bdebea8db1b47a00b89665c4cbf6020a'
const create = ref => resolveBenchmarkRequest({ eventName: 'create', event: { ref_type: 'branch', ref } })
const dispatch = inputs => resolveBenchmarkRequest({ eventName: 'workflow_dispatch', event: { inputs } })

test('branch creation and unreviewed inputs cannot request a hosted import', () => {
  assert.throws(() => create('benchmark-run/test'), /manual dispatch/)
  for (const eventName of ['push', 'pull_request', 'schedule']) assert.throws(() => resolveBenchmarkRequest({ eventName, event: {} }))
  assert.throws(() => dispatch({ manabitan_revision: 'f'.repeat(40) }), /reviewed public/)
  assert.throws(() => dispatch({ baseline_revision: baselineRevision, candidate_revision: 'f'.repeat(40) }), /reviewed public/)
})

test('manual requests validate the selected dictionary, project and iteration count', () => {
  assert.deepEqual(dispatch(undefined), { dataset: standard, projects: 'all', iterations: 5, browser: 'chromium', smoke: false })
  assert.deepEqual(dispatch({ dataset: names, projects: 'hachidori', iterations: '3' }), { dataset: names, projects: 'hachidori', iterations: 3, browser: 'chromium', smoke: false })
  assert.deepEqual(dispatch({ dataset: standard, projects: 'hoshidicts', iterations: 30, browser: 'chromium', smoke: false }), { dataset: standard, projects: 'hoshidicts', iterations: 30, browser: 'chromium', smoke: false })
  for (const dataset of ['', 'unknown', `${names}\nprojects=all`]) assert.throws(() => dispatch({ dataset }), /locked dataset/)
  for (const projects of ['', 'unknown', 'yomitan,hachidori', ...comparisons.map(([, ids]) => ids)]) assert.throws(() => dispatch({ projects }), /project/)
  for (const iterations of [0, 2, 31, 4.5, '5e0', ' 5', '', true, [], NaN, Infinity]) assert.throws(() => dispatch({ iterations }), /iterations/)
})

test('manual project combinations select both engines', () => {
  for (const [selection, ids] of comparisons) {
    for (const dataset of [jitendex, vndb]) {
      assert.deepEqual(dispatch({ dataset, projects: selection }), { dataset, projects: ids, iterations: 5, browser: 'chromium', smoke: false })
    }
  }
})

test('a manual development comparison may override only Manabitan with an exact commit', () => {
  for (const [selection, ids] of comparisons) {
    assert.deepEqual(dispatch({ dataset: jitendex, projects: selection, manabitan_revision: developRevision }), {
      dataset: jitendex, projects: ids, iterations: 5, browser: 'chromium', smoke: false,
      manabitanRevision: developRevision,
    })
    for (const manabitan_revision of ['main', 'A'.repeat(40), 'a'.repeat(39), 123]) {
      assert.throws(() => dispatch({ projects: selection, manabitan_revision }), /Manabitan revision/)
    }
  }
})

test('an alternating revision-pair request resolves exact revisions and permits only supported datasets', () => {
  for (const dataset of [standard, names, jitendex, vndb]) {
    assert.deepEqual(dispatch({ dataset, baseline_revision: baselineRevision, candidate_revision: candidateRevision, revision_pairs: '3' }), {
      dataset, projects: 'manabitan', iterations: 1, browser: 'chromium', smoke: true,
      baselineRevision, candidateRevision, revisionPairs: 3,
    })
  }
  for (const [projects] of comparisons) {
    assert.throws(() => dispatch({ projects, baseline_revision: baselineRevision, candidate_revision: candidateRevision }),
      /Revision pair mode requires Chromium and the Manabitan project/)
  }
  for (const inputs of [
    { baseline_revision: baselineRevision },
    { baseline_revision: baselineRevision, candidate_revision: 'A'.repeat(40) },
    { baseline_revision: baselineRevision, candidate_revision: baselineRevision },
    { dataset: 'unknown', baseline_revision: baselineRevision, candidate_revision: candidateRevision },
    { browser: 'firefox', baseline_revision: baselineRevision, candidate_revision: candidateRevision },
    { manabitan_revision: developRevision, baseline_revision: baselineRevision, candidate_revision: candidateRevision },
    { smoke: true, baseline_revision: baselineRevision, candidate_revision: candidateRevision },
    ...[1, 7, '4.5', ''].map(revision_pairs => ({ baseline_revision: baselineRevision, candidate_revision: candidateRevision, revision_pairs })),
  ]) assert.throws(() => dispatch(inputs))
})

test('Actions output is written only after the whole request has been validated', async t => {
  const directory = await mkdtemp(join(os.tmpdir(), 'benchmark-request-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const event = join(directory, 'event.json')
  const output = join(directory, 'outputs')
  const command = fileURLToPath(new URL('../scripts/benchmark-request.mjs', import.meta.url))
  const env = { ...process.env, GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: output }
  await writeFile(event, JSON.stringify({ inputs: { dataset: names, projects: 'hachidori-manabitan' } }))
  await assert.rejects(promisify(execFile)(process.execPath, [command], { env: { ...env, GITHUB_REF: 'refs/heads/other' } }), /require main/)
  await promisify(execFile)(process.execPath, [command], { env })
  const expected = `dataset=${names}\nprojects=hachidori,manabitan\niterations=5\nbrowser=chromium\nsmoke=false\n`
  assert.equal(await readFile(output, 'utf8'), expected)
  await writeFile(event, JSON.stringify({ inputs: { dataset: 'misspelled' } }))
  await assert.rejects(promisify(execFile)(process.execPath, [command], { env }), /Choose a locked dataset/)
  assert.equal(await readFile(output, 'utf8'), expected)
})


test('dispatch rejects unrecognized browser and smoke values before setup', () => {
  assert.deepEqual(dispatch({ browser: 'firefox', smoke: 'true' }), {
    dataset: standard, projects: 'all', iterations: 5, browser: 'firefox', smoke: true,
  })
  for (const smoke of [true, 'true']) assert.equal(dispatch({ smoke }).smoke, true)
  for (const smoke of [false, 'false']) assert.equal(dispatch({ smoke }).smoke, false)
  for (const browser of ['Firefox', 'safari', '', null, true, []]) assert.throws(() => dispatch({ browser }), /browser/)
  for (const smoke of ['yes', '1', 1, '', null, []]) assert.throws(() => dispatch({ smoke }), /Smoke/)
})
