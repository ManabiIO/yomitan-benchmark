// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { currentProtocol, pairedImportOptions, getDatasetProbe, prepareDataset } from '../bench/dataset.mjs'
import { installDefinitionValidator } from '../bench/definition-fingerprint.mjs'

const exec = promisify(execFile)

test('all imports and traces use one shared kanji while old probes keep their original meaning', async () => {
  const locks = JSON.parse(await readFile(new URL('../bench/datasets.json', import.meta.url), 'utf8'))
  const names = locks.find(dataset => dataset.id === 'jmnedict-2026-02-16')
  for (const lock of locks) {
    const options = pairedImportOptions(lock)
    assert.equal(options.settleMs, 5000)
    assert.deepEqual(getDatasetProbe(options.dataset), { term: '遠', expression: '遠' })
    assert.equal(options.dataset.probeTerm, '遠')
    assert.equal(getDatasetProbe(lock, currentProtocol).term, '遠')
    for (const id of ['import-first-definition-v3', 'import-first-definition-storage-v4']) {
      assert.equal(getDatasetProbe(lock, id).term, '日本')
    }
  }
  for (const term of ['日本', 'あ', '遠\n', '', undefined]) {
    assert.throws(() => pairedImportOptions({ ...names, singleKanjiProbe: { term, expression: term } }), /single kanji/)
  }
  assert.throws(() => pairedImportOptions({ ...names, singleKanjiProbe: { term: '遠', expression: '近' } }), /single kanji/)
  assert.equal(getDatasetProbe(names).term, '大阪府')
})

test('canonical lookup queries stay distinct from their expected returned expressions', () => {
  const dataset = { probe: { term: 'にほん', expression: '日本' }, probeTerm: 'にほん' }
  assert.deepEqual(getDatasetProbe(dataset), { term: 'にほん', expression: '日本' })
  assert.deepEqual(getDatasetProbe({ probeTerm: '日本' }), { term: '日本', expression: '日本' })
  assert.deepEqual(getDatasetProbe({ ...dataset, pairedProbe: { term: '日本', expression: '日本' } }, 'import-first-definition-storage-v4'), { term: '日本', expression: '日本' })
  assert.throws(() => getDatasetProbe({ ...dataset, probeTerm: '日本' }), /conflicts with the locked query/)
  for (const value of [undefined, null, '', ' ', 42, '日本\0', 'a'.repeat(241)]) {
    for (const key of ['term', 'expression']) {
      assert.throws(() => getDatasetProbe({ probe: { ...dataset.probe, [key]: value }, probeTerm: 'にほん' }), /query term and expected expression/)
    }
  }
  assert.throws(() => getDatasetProbe({ probe: null, probeTerm: '日本' }), /query term and expected expression/)
  assert.throws(() => getDatasetProbe({}), /query term and expected expression/)
})

test('invalid or contradictory probes fail before creating a cache or downloading', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dataset-probe-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cache = path.join(root, 'never-created')
  t.mock.method(globalThis, 'fetch', () => assert.fail('Invalid probes must not download an archive'))
  const base = { id: 'test-dictionary', sha256: 'a'.repeat(64), probe: { term: 'にほん', expression: '日本' } }
  for (const lock of [{ ...base, probe: { term: '', expression: '日本' } }, { ...base, probeTerm: '日本' }]) {
    await assert.rejects(prepareDataset(lock, cache), /probe/)
    await assert.rejects(stat(cache), { code: 'ENOENT' })
  }
})

test('archive inspection verifies the expected expression while prepared metadata retains the query', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dataset-reading-probe-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = path.join(root, 'datasets')
  await mkdir(directory)
  const archive = path.join(directory, 'fixture.zip')
  const index = { title: 'Reading probe fixture', format: 3, revision: 'test' }
  const rows = [['日本', 'にほん', '', '', 0, ['Japan'], 1, '']]
  await exec(process.env.PYTHON || 'python3', ['-c', `import json,sys,zipfile
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('index.json', sys.argv[2])
    archive.writestr('term_bank_1.json', sys.argv[3])
`, archive, JSON.stringify(index), JSON.stringify(rows)])
  const data = await readFile(archive)
  const dataset = {
    id: 'test-reading-dictionary', sha256: createHash('sha256').update(data).digest('hex'),
    expectedTitle: index.title, revision: index.revision, bytes: data.length, termCount: 1,
    probe: { term: 'にほん', expression: '日本' },
  }
  const cachedArchive = path.join(directory, `${dataset.id}-${dataset.sha256.slice(0, 12)}.zip`)
  await rename(archive, cachedArchive)
  t.mock.method(globalThis, 'fetch', () => assert.fail('The checked fixture archive is already cached'))
  const prepared = await prepareDataset(dataset, root)
  assert.equal(prepared.path, cachedArchive)
  assert.equal(prepared.probeTerm, 'にほん', 'CLI/native query and published lookupTerm must use the locked query')
  assert.deepEqual(prepared.probe, { term: 'にほん', expression: '日本' })
  assert.equal(prepared.definitionFingerprints['日本'].raw.definitionCount, 1)
  assert.equal(prepared.definitionFingerprints['日本'].noMetadata.definitionCount, 1)
  assert.equal(prepared.definitionFingerprints['日本'].resolved.definitionCount, 1)
  assert.match(prepared.definitionFingerprints['日本'].raw.definitionSha256, /^[a-f0-9]{64}$/)
  assert.deepEqual(dataset.probe, { term: 'にほん', expression: '日本' })
})

test('prepared archive records feed the production validator with JS number and key semantics', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dataset-definition-oracle-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = path.join(root, 'datasets')
  await mkdir(directory)
  const archive = path.join(directory, 'fixture.zip')
  const glossary = [{ type: 'structured-content', content: {
    tag: 'div', version: 1.0, score: 1e+21, metadata: { z: 2, a: 'Japan' }, content: [
      { tag: 'img', path: 'img/test.png', width: 80, height: 100, sizeUnits: 'px', collapsible: true, collapsed: false, background: false },
      { tag: 'span', content: 'Japan' },
    ],
  } }]
  const index = { title: 'Definition fingerprint fixture', format: 3, revision: 'test' }
  const image = { type: 'image', path: 'img/map.png', width: 50 }
  const illustrated = { type: 'structured-content', content: { tag: 'span', content: { tag: 'img', path: 'img/test.png' } } }
  const mapEntries = [image, illustrated, { type: 'text', text: 'Map' }]
  const rows = [
    ['日本', '', '', '', 0, glossary, 1, ''],
    ['日本', '', '', '', 0, glossary, 1, ''],
    ...mapEntries.map(item => ['図', 'ず', '', '', 0, [item], 2, '']),
  ]
  await exec(process.env.PYTHON || 'python3', ['-c', `import json,sys,zipfile
with zipfile.ZipFile(sys.argv[1], 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('index.json', sys.argv[2])
    archive.writestr('term_bank_1.json', sys.argv[3])
    archive.writestr('img/test.png', bytes.fromhex('89504e470d0a1a0a0000000d494844520000000100000001'))
    archive.writestr('img/map.png', bytes.fromhex('89504e470d0a1a0a0000000d494844520000000200000003'))
`, archive, JSON.stringify(index), JSON.stringify(rows)])
  const data = await readFile(archive)
  const dataset = {
    id: 'test-definition-dictionary', sha256: createHash('sha256').update(data).digest('hex'),
    expectedTitle: index.title, revision: index.revision, bytes: data.length, termCount: rows.length,
    probe: { term: '日本', expression: '日本' },
    pairedProbe: { term: '図', expression: '図' },
  }
  const cachedArchive = path.join(directory, `${dataset.id}-${dataset.sha256.slice(0, 12)}.zip`)
  await rename(archive, cachedArchive)
  t.mock.method(globalThis, 'fetch', () => assert.fail('The checked fixture archive is already cached'))
  const prepared = await prepareDataset(dataset, root)
  const fingerprints = prepared.definitionFingerprints['日本']
  assert.equal(fingerprints.raw.definitionCount, 2, 'duplicate source records remain distinct')
  assert.equal(fingerprints.noMetadata.definitionCount, 2, 'image materialization retains duplicates')
  assert.equal(fingerprints.resolved.definitionCount, 2, 'resolved image materialization retains duplicates')
  installDefinitionValidator()
  try {
    const rawHachidoriResponse = { ok: true, results: [{ term: {
      expression: '日本', reading: '',
      glossaries: [{ dictionary: index.title, glossary: JSON.stringify(glossary) }, { dictionary: index.title, glossary: JSON.stringify(glossary) }],
    } }] }
    const rawMatched = await globalThis.__yomitanBenchmarkDefinitionEvidence(rawHachidoriResponse, {
      projectId: 'hachidori', term: '日本', expectedExpression: '日本', title: index.title,
      expectedFingerprint: fingerprints.raw,
    })
    assert.equal(rawMatched.definitionSha256, fingerprints.raw.definitionSha256)

    const mapFingerprints = prepared.definitionFingerprints['図']
    for (const fingerprint of Object.values(mapFingerprints)) assert.equal(fingerprint.definitionCount, 3)
    const mapProbe = { term: '図', expectedExpression: '図', title: index.title }
    await globalThis.__yomitanBenchmarkDefinitionEvidence({ ok: true, results: [{ term: {
      expression: '図', reading: 'ず', glossaries: mapEntries.map(item => ({ dictionary: index.title, glossary: JSON.stringify([item]) })),
    } }] }, { ...mapProbe, projectId: 'hachidori', expectedFingerprint: mapFingerprints.raw })
    for (const [projectId, variant] of [['yomitan', 'resolved'], ['manabitan', 'noMetadata']]) {
      const intrinsic = projectId === 'yomitan'
      const entries = [
        { ...image, width: intrinsic ? 2 : 0, height: intrinsic ? 3 : 0, preferredWidth: 50 },
        { type: 'structured-content', content: { tag: 'span', content: {
          tag: 'img', path: 'img/test.png', width: intrinsic ? 1 : 0, height: intrinsic ? 1 : 0,
        } } },
        'Map',
      ]
      const definitions = entries.map(item => ({ dictionary: index.title, headwordIndices: [0], entries: [item] }))
      const result = { dictionaryEntries: [{ headwords: [{ term: '図', reading: 'ず' }], definitions }] }
      const request = { ...mapProbe, projectId, expectedFingerprint: mapFingerprints[variant] }
      await globalThis.__yomitanBenchmarkDefinitionEvidence({ result }, request)
      const implicitSize = definitions[1].entries[0].content.content
      delete implicitSize.width
      delete implicitSize.height
      if (intrinsic) {
        await assert.rejects(globalThis.__yomitanBenchmarkDefinitionEvidence({ result }, request), /do not match the locked archive/)
      } else {
        await globalThis.__yomitanBenchmarkDefinitionEvidence({ result }, request)
        implicitSize.width = 0
        await assert.rejects(globalThis.__yomitanBenchmarkDefinitionEvidence({ result }, request), /do not match the locked archive/)
      }
      implicitSize.width = intrinsic ? 1 : 0
      implicitSize.height = intrinsic ? 1 : 0
      definitions.shift()
      await assert.rejects(globalThis.__yomitanBenchmarkDefinitionEvidence({ result }, request), /do not match the locked archive/)
    }

    const makeResponse = dimensions => {
      const materializedGlossary = JSON.parse(JSON.stringify(glossary))
      for (const item of materializedGlossary[0].content.content) {
        if (item.tag === 'img') Object.assign(item, {
          width: dimensions[0], height: dimensions[1], preferredWidth: 80, preferredHeight: 100,
        })
      }
      return { result: { dictionaryEntries: [{
        headwords: [{ term: '日本', reading: '' }],
        definitions: [materializedGlossary, materializedGlossary].map(entries => ({ dictionary: index.title, headwordIndices: [0], entries })),
      }] } }
    }
    const noMetadata = await globalThis.__yomitanBenchmarkDefinitionEvidence(makeResponse([0, 0]), {
      projectId: 'manabitan', term: '日本', expectedExpression: '日本', title: index.title,
      expectedFingerprint: fingerprints.noMetadata,
    })
    assert.equal(noMetadata.definitionSha256, fingerprints.noMetadata.definitionSha256)
    const resolvedResponse = makeResponse([1, 1])
    const resolved = await globalThis.__yomitanBenchmarkDefinitionEvidence(resolvedResponse, {
      projectId: 'yomitan', term: '日本', expectedExpression: '日本', title: index.title,
      expectedFingerprint: fingerprints.resolved,
    })
    assert.equal(resolved.definitionSha256, fingerprints.resolved.definitionSha256)
    for (const mutate of [
      content => { content.find(item => item.tag === 'img').path = 'img/wrong.webp' },
      content => { content.find(item => item.tag === 'img').width = 85 },
      content => { content.find(item => item.tag === 'img').preferredWidth = 60 },
      content => { content.find(item => item.tag === 'span').content = 'Wrong definition' },
    ]) {
      const consistentlyWrong = JSON.parse(JSON.stringify(resolvedResponse))
      for (const definition of consistentlyWrong.result.dictionaryEntries[0].definitions) {
        mutate(definition.entries[0].content.content)
      }
      await assert.rejects(globalThis.__yomitanBenchmarkDefinitionEvidence(consistentlyWrong, {
        projectId: 'yomitan', term: '日本', expectedExpression: '日本', title: index.title,
        expectedFingerprint: fingerprints.resolved,
      }), /do not match the locked archive/)
    }
  } finally {
    delete globalThis.__yomitanBenchmarkDefinitionEvidence
  }
})
