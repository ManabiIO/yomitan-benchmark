import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { installDefinitionValidator } from '../bench/definition-fingerprint.mjs'
import { prepareHoshi, runHoshiImport } from '../bench/adapters/hoshi.mjs'

const project = {
  repository: 'https://github.com/Manhhao/hoshidicts',
  revision: '34074bdfabd46f18195fc085cd56659871a12cd9'
}

const verifiedSample = {
  durationMs: 2,
  firstLookupMs: 3,
  importAndFirstLookupMs: 5,
  termCount: 3,
  verified: true,
  queryMatches: 1,
  lookupEntries: [{ expression: '日本', reading: 'にほん', glossaries: [{ dictionary: 'Test dictionary', glossary: '["Japan"]' }] }]
}

async function sampleFixture(t, response, persistedCount = 3, restartEntries = response.lookupEntries) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'hoshi-adapter-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const archive = path.join(directory, 'dictionary.zip')
  await writeFile(archive, 'The unit test does not execute a dictionary importer')
  const runner = path.join(directory, 'runner')
  const title = 'Test dictionary'
  const payload = { ...response, title }
  await writeFile(runner, `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
if (process.argv[2] === '--verify-lookup') {
  if (path.basename(process.argv[3]) !== ${JSON.stringify(title)} || !fs.existsSync(path.join(process.argv[3], 'phf.table'))) {
    throw new Error('Wrong dictionary was reopened')
  }
  process.stdout.write(${JSON.stringify(JSON.stringify(restartEntries))})
} else {
  const directory = path.join(process.argv[3], ${JSON.stringify(title)})
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, 'index.json'), JSON.stringify({ title: ${JSON.stringify(title)}, revision: 'test', importSuccess: true, counts: { terms: { total: ${persistedCount} } } }))
  fs.writeFileSync(path.join(directory, 'blobs.bin'), 'test data')
  fs.writeFileSync(path.join(directory, 'phf.table'), 'test index')
  fs.writeFileSync(path.join(path.dirname(directory), 'runner-arguments.json'), JSON.stringify(process.argv.slice(2)))
  process.stdout.write(${JSON.stringify(JSON.stringify(payload))})
}
`)
  await chmod(runner, 0o755)
  const definitionFingerprints = await installDefinitionValidator({ 日本: [{ reading: 'にほん', glossary: ['Japan'] }] })
  return {
    project,
    prepared: { path: runner, version: 'test runner', build: { revision: project.revision }, packageSha256: createHash('sha256').update(await readFile(runner)).digest('hex') },
    dataset: { path: archive, definitionFingerprints, termCount: 3, probeTerm: '日本', expectedTitle: title, revision: 'test' },
    databaseDir: path.join(directory, 'database')
  }
}

test('native source preparation refuses moving refs and unrelated repositories before fetching', async () => {
  await assert.rejects(prepareHoshi({ ...project, revision: 'main' }, '.cache'), /full lowercase Git commit/)
  await assert.rejects(prepareHoshi({ ...project, repository: 'https://example.com/hoshidicts' }, '.cache'), /source must be/)
})

test('native samples reject incomplete imports and missing persisted lookup evidence', { skip: process.platform === 'win32' }, async t => {
  for (const response of [
    { ...verifiedSample, termCount: 2 },
    { ...verifiedSample, verified: false },
    { ...verifiedSample, queryMatches: 0 },
    { ...verifiedSample, durationMs: -1 }
  ]) {
    const sample = await sampleFixture(t, response)
    await assert.rejects(runHoshiImport(sample), /validation/)
  }
})

test('native samples require paired first-lookup timings from the same interval', { skip: process.platform === 'win32' }, async t => {
  for (const response of [
    { ...verifiedSample, firstLookupMs: undefined },
    { ...verifiedSample, importAndFirstLookupMs: undefined },
    { ...verifiedSample, firstLookupMs: 0 },
    { ...verifiedSample, firstLookupMs: -3 },
    { ...verifiedSample, firstLookupMs: '3' },
    { ...verifiedSample, importAndFirstLookupMs: 2 },
    { ...verifiedSample, importAndFirstLookupMs: 4.9 },
    { ...verifiedSample, importAndFirstLookupMs: Infinity }
  ]) {
    const sample = await sampleFixture(t, response)
    await assert.rejects(runHoshiImport(sample), /timing.*first-lookup validation/)
  }
})

test('native first lookup must contain a definition for the exact term and imported dictionary', { skip: process.platform === 'win32' }, async t => {
  const entries = glossary => [{ expression: '日本', reading: 'にほん', glossaries: [{ dictionary: 'Test dictionary', glossary }] }]
  for (const lookupEntries of [
    undefined,
    [],
    entries('[]'),
    entries('null'),
    entries('[""]'),
    entries('["  "]'),
    entries('[{"type":"structured-content","content":{"tag":"span"}}]'),
    entries('not JSON'),
    [{ expression: '猫', glossaries: [{ dictionary: 'Test dictionary', glossary: '["cat"]' }] }],
    [{ expression: '日本', reading: 'にほん', glossaries: [{ dictionary: 'Another dictionary', glossary: '["Japan"]' }] }]
  ]) {
    const sample = await sampleFixture(t, { ...verifiedSample, lookupEntries })
    await assert.rejects(runHoshiImport(sample), /first lookup did not return the locked archive definitions/)
  }
  const sample = await sampleFixture(t, {
    ...verifiedSample,
    lookupEntries: entries('[{"type":"structured-content","content":{"tag":"span","content":["Japan"]}}]')
  })
  sample.dataset.definitionFingerprints = await installDefinitionValidator({
    日本: [{ reading: 'にほん', glossary: [{ type: 'structured-content', content: { content: ['Japan'], tag: 'span' } }] }],
  })
  assert.equal((await runHoshiImport(sample)).verified, true)
})

test('native first and reopened lookups must return every archive reading and glossary', { skip: process.platform === 'win32' }, async t => {
  const entry = verifiedSample.lookupEntries[0]
  const complete = [entry, { ...entry, reading: 'にっぽん' }]
  const records = { 日本: complete.map(({ reading }) => ({ reading, glossary: ['Japan'] })) }
  const expected = await installDefinitionValidator(records)
  const result = { ...verifiedSample, lookupEntries: complete, queryMatches: complete.length }
  for (const wrong of [[entry], [entry, entry], [entry, { ...complete[1], glossaries: [{ dictionary: 'Test dictionary', glossary: '["wrong"]' }] }]]) {
    const first = await sampleFixture(t, { ...result, lookupEntries: wrong }, 3, complete)
    first.dataset.definitionFingerprints = expected
    await assert.rejects(runHoshiImport(first), /first lookup did not return the locked archive definitions/)
    const reopened = await sampleFixture(t, result, 3, wrong)
    reopened.dataset.definitionFingerprints = expected
    await assert.rejects(runHoshiImport(reopened), /restart lookup did not return the locked archive definitions/)
  }
  const sample = await sampleFixture(t, result, 3, [...complete].reverse())
  sample.dataset.definitionFingerprints = expected
  const { validation } = await runHoshiImport(sample)
  assert.deepEqual(validation.firstLookupFingerprint, expected.日本.raw)
  assert.deepEqual(validation.restartFingerprint, expected.日本.raw)
})

test('native samples never reuse or erase an existing database', { skip: process.platform === 'win32' }, async t => {
  const sample = await sampleFixture(t, verifiedSample)
  const result = await runHoshiImport(sample)
  assert.equal(result.verified, true)
  assert.equal(result.durationMs, 2)
  assert.equal(result.firstLookupMs, 3)
  assert.equal(result.importAndFirstLookupMs, 5)
  assert.equal(result.validation.firstLookup, true)
  assert.equal(result.validation.probe, '日本')
  const sentinel = path.join(sample.databaseDir, 'existing-dictionary')
  await writeFile(sentinel, 'keep')
  await assert.rejects(runHoshiImport(sample), /must be empty/)
  assert.equal(await readFile(sentinel, 'utf8'), 'keep')
})

test('native queries and expected expressions are separate arguments and conflicting aliases fail', { skip: process.platform === 'win32' }, async t => {
  const sample = await sampleFixture(t, verifiedSample)
  sample.dataset.probe = { term: 'にほん', expression: '日本' }
  sample.dataset.probeTerm = 'にほん'
  const result = await runHoshiImport(sample)
  assert.equal(result.validation.probe, 'にほん')
  assert.equal(result.validation.expectedExpression, '日本')
  const args = JSON.parse(await readFile(path.join(sample.databaseDir, 'runner-arguments.json'), 'utf8'))
  assert.deepEqual(args.slice(3), ['にほん', '日本', '0'])

  const wrongExpression = await sampleFixture(t, verifiedSample)
  wrongExpression.dataset.probe = { term: 'にほん', expression: '猫' }
  wrongExpression.dataset.probeTerm = 'にほん'
  await assert.rejects(runHoshiImport(wrongExpression), /Missing locked archive fingerprint for 猫/)

  const conflicting = await sampleFixture(t, verifiedSample)
  conflicting.dataset.probe = { term: 'にほん', expression: '日本' }
  await assert.rejects(runHoshiImport(conflicting), /probeTerm conflicts with the locked query/)
})

test('native verification rejects a persisted count that disagrees with a successful import report', { skip: process.platform === 'win32' }, async t => {
  const sample = await sampleFixture(t, verifiedSample, 2)
  await assert.rejects(runHoshiImport(sample), /persisted summary.*row count validation/)
})

test('native executable replacement cannot reuse the original build provenance', { skip: process.platform === 'win32' }, async t => {
  const sample = await sampleFixture(t, verifiedSample)
  await writeFile(sample.prepared.path, (await readFile(sample.prepared.path, 'utf8')) + '\n')
  await assert.rejects(runHoshiImport(sample), /binary hash does not match/)
})

test('qualified native preparation rejects custom compiler flags before any source fetch', async t => {
  const previous = process.env.CXXFLAGS
  process.env.CXXFLAGS = '-march=native'
  t.after(() => {
    if (previous === undefined) delete process.env.CXXFLAGS
    else process.env.CXXFLAGS = previous
  })
  await assert.rejects(prepareHoshi(project, '.cache'), /default compiler flags/)
})
