// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { fixture as pairedFixture, currentFixture, storageFixture, publicationFixture, reviewedFixtureRevision } from './evidence-fixtures.mjs'

const exec = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const id = 'cli-submission-fixture'
const fixture = () => publicationFixture({ id, projectIds: ['yomitan'] })

async function workspace(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'benchmark-submission-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await Promise.all(['bench', 'lib', 'schema', 'scripts'].map(name => cp(path.join(root, name), path.join(directory, name), { recursive: true })))
  await symlink(path.join(root, 'node_modules'), path.join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
  return {
    directory,
    input: path.join(directory, 'input.json'),
    destination: path.join(directory, 'results', `${id}.json`),
    cli: path.join(directory, 'bench', 'cli.mjs'),
  }
}

const submit = (files, input = files.input, options = {}) => exec(process.execPath, [files.cli, 'submit', input], { timeout: 15_000, ...options })
const companionEvidence = input => input.slice(0, -5) + '.evidence.json'
const resultFiles = files => readdir(path.join(files.directory, 'results')).then(files => files.sort()).catch(error => {
  if (error.code === 'ENOENT') return []
  throw error
})

async function writeFixture(files, { run, evidence } = fixture()) {
  await writeFile(files.input, JSON.stringify(run))
  await writeFile(companionEvidence(files.input), JSON.stringify(evidence))
}

test('submit preserves exact input bytes and refuses to overwrite an existing run', async t => {
  const files = await workspace(t)
  const { run, evidence } = fixture()
  await writeFixture(files, { run, evidence })
  const bytes = Buffer.from(`\n\t${JSON.stringify(run, null, 4).replaceAll('\n', '\r\n')}\n`)
  await writeFile(files.input, bytes)
  const { stdout } = await submit(files)
  assert.match(stdout, /Prepared results\/cli-submission-fixture\.json/)
  assert.deepEqual(await readFile(files.destination), bytes)
  assert.deepEqual(await readFile(files.input), bytes)
  const { run: replacement } = fixture()
  replacement.contributor.name = 'A different contributor'
  await writeFile(files.input, JSON.stringify(replacement))
  await assert.rejects(submit(files), error => error.code === 1 && /already exists/.test(error.stderr))
  assert.deepEqual(await readFile(files.destination), bytes)
  assert.deepEqual(await resultFiles(files), [id + '.evidence.json', id + '.json'])
})

test('submit accepts the 1 MiB boundary but rejects oversized JSON before creating a result', async t => {
  const files = await workspace(t)
  const { run, evidence } = fixture()
  await writeFixture(files, { run, evidence })
  const json = Buffer.from(JSON.stringify(run))
  const bytes = Buffer.concat([json, Buffer.alloc(1024 * 1024 - json.length, ' ')])
  await writeFile(files.input, Buffer.concat([bytes, Buffer.from(' ')]))
  await assert.rejects(submit(files), error => error.code === 1 && /regular JSON file.*1 MiB/.test(error.stderr))
  assert.deepEqual(await resultFiles(files), [])
  await writeFile(files.input, bytes)
  await submit(files)
  assert.deepEqual(await readFile(files.destination), bytes)
})

test('malformed, invalid, missing and nonregular input cannot create a submitted result', async t => {
  const files = await workspace(t)
  const rejects = async input => {
    await assert.rejects(submit(files, input), error => error.code === 1)
    assert.deepEqual(await resultFiles(files), [])
  }
  await rejects(files.input)
  await writeFile(files.input, '{')
  await rejects(files.input)
  const { run: invalid } = fixture()
  invalid.results[0].runtime.version = 'not run'
  await writeFile(files.input, JSON.stringify(invalid))
  await rejects(files.input)
  await rejects(files.directory)
  if (process.platform !== 'win32') {
    await writeFixture(files)
    const link = path.join(files.directory, 'linked.json')
    await symlink(files.input, link)
    await rejects(link)
  }
})

test('submit rejects historical protocols and workflows outside the public repository', async t => {
  const files = await workspace(t)
  const legacy = pairedFixture()
  legacy.run.schemaVersion = 1
  Object.assign(legacy.run.protocol, { id: 'import-v1' })
  delete legacy.run.protocol.lookupTerm
  for (const result of legacy.run.results) {
    for (const sample of result.samples) {
      delete sample.firstLookupMs
      delete sample.importAndFirstLookupMs
    }
  }
  for (const { run, evidence } of [legacy, pairedFixture(), currentFixture(), storageFixture()]) {
    await writeFixture(files, { run, evidence })
    await assert.rejects(submit(files), error => error.code === 1 && /Publication requires schema 4, protocol import-first-definition-storage-v5, and evidence version 5/.test(error.stderr))
    assert.deepEqual(await resultFiles(files), [])
  }

  const hosted = fixture()
  hosted.run.contributor.kind = 'github-actions'
  hosted.run.source.workflowUrl = 'https://github.com/example/yomitan-benchmark/actions/runs/2'
  await writeFixture(files, hosted)
  await assert.rejects(submit(files), error => error.code === 1 && /workflow evidence must link to ManabiIO\/yomitan-benchmark/.test(error.stderr))
  assert.deepEqual(await resultFiles(files), [])
  hosted.run.source.workflowUrl = 'https://github.com/ManabiIO/yomitan-benchmark/actions/runs/2'
  await writeFixture(files, hosted)
  await submit(files)
  assert.deepEqual(await resultFiles(files), [id + '.evidence.json', id + '.json'])
})

test('submit cannot preserve shadowed metadata in otherwise valid result bytes', async t => {
  const files = await workspace(t)
  const { run, evidence } = fixture()
  run.hardware.label = 'Lab: "Desktop"'
  await writeFixture(files, { run, evidence })
  const json = JSON.stringify(run)
  const shadowed = json.replace('"label":', '"la\\u0062el":"/private/first-value","label":')
  assert.deepEqual(JSON.parse(shadowed), run)
  await writeFile(files.input, shadowed)
  await assert.rejects(submit(files), error => /unique keys/.test(error.stderr) && !error.stderr.includes('first-value'))
  assert.deepEqual(await resultFiles(files), [])
  await writeFile(files.input, json)
  await submit(files)
  assert.equal(await readFile(files.destination, 'utf8'), json)
})

test('submit rejects private metadata before writing either public file', async t => {
  const files = await workspace(t)
  for (const label of ['Workstation /Users/example/private', 'Bearer example-token', 'C:\\Users\\example']) {
    const { run, evidence } = fixture()
    run.hardware.label = label
    await writeFixture(files, { run, evidence })
    await assert.rejects(submit(files), error =>
      error.code === 1 && /Unexpected path, credential/.test(error.stderr) && !error.stderr.includes(label))
    assert.deepEqual(await resultFiles(files), [])
  }
})

test('submit requires a verified version 5 companion for every result', async t => {
  const files = await workspace(t)
  const { run, evidence } = fixture()
  await writeFile(files.input, JSON.stringify(run))
  await assert.rejects(submit(files), error => error.code === 1 && /Unable to read evidence/.test(error.stderr))
  assert.deepEqual(await resultFiles(files), [])

  const evidencePath = companionEvidence(files.input)
  await writeFile(evidencePath, JSON.stringify({ ...evidence, evidenceVersion: 4 }))
  await assert.rejects(submit(files), error => error.code === 1 && /protocol or suite revision/.test(error.stderr))
  assert.deepEqual(await resultFiles(files), [])
  const inconsistent = structuredClone(evidence)
  inconsistent.samples[0].runtime.version = '0.0.0'
  await writeFile(evidencePath, JSON.stringify(inconsistent))
  await assert.rejects(submit(files), error => error.code === 1 && /sample runtime differs/.test(error.stderr))
  assert.deepEqual(await resultFiles(files), [])

  await writeFile(evidencePath, JSON.stringify(evidence))
  const { stdout } = await submit(files)
  assert.match(stdout, /Prepared results\/cli-submission-fixture\.json/)
  assert.deepEqual(JSON.parse(await readFile(files.destination, 'utf8')), run)
  assert.deepEqual(await resultFiles(files), [id + '.evidence.json', id + '.json'])
})

test('measured Manabitan submission retains minimized evidence and rolls it back if the result cannot be installed', async t => {
  const files = await workspace(t)
  const { run, evidence } = publicationFixture({ id, projectIds: ['manabitan'], reviewed: true })
  for (const sample of evidence.samples) {
    sample.validation.maintenanceObservation.afterRestart.privateDetails = '/PRIVATE_RECEIPT_DETAIL'
    sample.diagnostics.push('PRIVATE_BROWSER_DIAGNOSTIC')
  }
  const hook = path.join(files.directory, 'reviewed-fixture.mjs')
  await writeFile(hook, `
import { maintenanceReceiptRevisions } from './lib/manabitan-maintenance.mjs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
maintenanceReceiptRevisions.add(${JSON.stringify(reviewedFixtureRevision)})
if (process.env.TEST_FAIL_RESULT_LINK) {
  const link = fs.link
  fs.link = async (source, destination) => {
    if (path.basename(destination) === 'cli-submission-fixture.json') throw new Error('Injected result installation failure')
    return link(source, destination)
  }
  syncBuiltinESMExports()
}
`)
  const inputBytes = Buffer.from(JSON.stringify(run))
  const evidenceBytes = Buffer.from(JSON.stringify(evidence))
  await writeFile(files.input, inputBytes)
  await writeFile(companionEvidence(files.input), evidenceBytes)
  const argumentsForSubmit = ['--import', hook, files.cli, 'submit', files.input]
  await assert.rejects(exec(process.execPath, argumentsForSubmit, { timeout: 15_000, env: { ...process.env, TEST_FAIL_RESULT_LINK: '1' } }),
    error => error.code === 1 && /Injected result installation failure/.test(error.stderr))
  assert.deepEqual(await resultFiles(files), [])

  const { stdout } = await exec(process.execPath, argumentsForSubmit, { timeout: 15_000 })
  assert.match(stdout, /cli-submission-fixture.evidence.json/)
  assert.deepEqual(await resultFiles(files), [id + '.evidence.json', id + '.json'])
  assert.deepEqual(await readFile(files.destination), inputBytes)
  const retained = await readFile(companionEvidence(files.destination), 'utf8')
  assert.doesNotMatch(retained, /PRIVATE_|"path":|"extensionPath":/)
  assert.deepEqual(await readFile(companionEvidence(files.input)), evidenceBytes)

  await assert.rejects(exec(process.execPath, argumentsForSubmit, { timeout: 15_000 }),
    error => error.code === 1 && /already exists/.test(error.stderr))
  assert.equal(await readFile(companionEvidence(files.destination), 'utf8'), retained)
})

async function mutationHook(files, phase) {
  const hook = path.join(files.directory, 'mutate-input.mjs')
  const marker = path.join(files.directory, 'staging-path.txt')
  const { run: replacement } = fixture()
  replacement.contributor.name = 'Changed after validation'
  await writeFile(hook, `
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
const writeFile = fs.writeFile
const link = fs.link
const replace = () => writeFile(process.env.TEST_SUBMIT_INPUT, Buffer.from(process.env.TEST_SUBMIT_BYTES, 'base64'))
fs.writeFile = async (file, ...args) => {
  const result = await writeFile(file, ...args)
  if (path.basename(String(file)) === 'result.json' && path.basename(path.dirname(String(file))).startsWith('.submit-')) {
    await writeFile(process.env.TEST_SUBMIT_MARKER, path.dirname(String(file)))
    if (process.env.TEST_SUBMIT_PHASE === 'staging') await replace()
  }
  return result
}
fs.link = async (source, destination, ...args) => {
  if (process.env.TEST_SUBMIT_PHASE === 'link' &&
      path.basename(destination) === path.basename(process.env.TEST_SUBMIT_DESTINATION) &&
      await fs.realpath(path.dirname(destination)) === await fs.realpath(path.dirname(process.env.TEST_SUBMIT_DESTINATION))) await replace()
  return link(source, destination, ...args)
}
syncBuiltinESMExports()
`)
  return {
    hook, marker,
    env: {
      ...process.env, TEST_SUBMIT_PHASE: phase, TEST_SUBMIT_INPUT: files.input,
      TEST_SUBMIT_DESTINATION: files.destination, TEST_SUBMIT_MARKER: marker,
      TEST_SUBMIT_BYTES: Buffer.from(JSON.stringify(replacement)).toString('base64'),
    },
  }
}

test('submit detects input changed after validation and removes its staged snapshot', async t => {
  const files = await workspace(t)
  await writeFixture(files)
  const hook = await mutationHook(files, 'staging')
  await assert.rejects(exec(process.execPath, ['--import', hook.hook, files.cli, 'submit', files.input], { timeout: 15_000, env: hook.env }),
    error => error.code === 1 && /Result file changed during validation/.test(error.stderr))
  assert.deepEqual(await resultFiles(files), [])
  const staging = await readFile(hook.marker, 'utf8')
  await assert.rejects(stat(staging), error => error.code === 'ENOENT')
})

test('late source changes cannot substitute unvalidated bytes during the exclusive installation', async t => {
  const files = await workspace(t)
  await writeFixture(files)
  const bytes = await readFile(files.input)
  const hook = await mutationHook(files, 'link')
  await exec(process.execPath, ['--import', hook.hook, files.cli, 'submit', files.input], { timeout: 15_000, env: hook.env })
  assert.notDeepEqual(await readFile(files.input), bytes)
  assert.deepEqual(await readFile(files.destination), bytes)
  await assert.rejects(stat(await readFile(hook.marker, 'utf8')), error => error.code === 'ENOENT')
})
