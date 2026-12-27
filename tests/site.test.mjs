import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderSite, median, buildSite } from '../scripts/build-site.mjs'
import { maintenanceReceiptRevisions } from '../lib/manabitan-maintenance.mjs'
import { evidenceForPublication } from '../scripts/verify-evidence.mjs'
import { catalog, fixture, currentFixture, storageFixture, publicationFixture, reviewedFixtureRevision } from './evidence-fixtures.mjs'

const projects = [
  { id: 'yomitan', name: 'Yomitan', repository: 'https://github.com/yomidevs/yomitan', revision: 'a'.repeat(40), kind: 'extension', license: 'GPL-3.0-or-later' },
  { id: 'hoshidicts', name: 'HoshiDicts', repository: 'https://github.com/example/hoshidicts', revision: 'b'.repeat(40), kind: 'native', license: 'GPL-3.0' }
]
const dataset = { id: 'fixture', name: 'Test dictionary', revision: '2026-11-19', sha256: 'c'.repeat(64), bytes: 102400, termCount: 1000, sourceUrl: 'https://example.com/dictionary.zip' }
const run = {
  schemaVersion: 1,
  id: 'test-machine',
  createdAt: '2026-11-19T12:00:00Z',
  contributor: { name: 'Example contributor', kind: 'community', github: 'example' },
  hardware: { label: 'Test machine', cpu: 'Example CPU', logicalCores: 8, memoryBytes: 16 * 1024 ** 3, architecture: 'arm64' },
  os: { name: 'Example OS', release: '1.0' },
  source: { suiteCommit: 'd'.repeat(40), workflowUrl: 'https://github.com/ManabiIO/yomitan-benchmark/actions/runs/1' },
  dataset,
  protocol: { id: 'import-v1', iterations: 3, warmups: 1, orderSeed: 'test', headless: true, cachePolicy: 'fresh-database-warm-os-cache' },
  results: [
    { project: 'yomitan', revision: 'a'.repeat(40), version: '1.0', runtime: { name: 'Chromium', version: '140' }, status: 'ok', samples: [{ iteration: 1, durationMs: 3100, verified: true }, { iteration: 2, durationMs: 1500, verified: true }, { iteration: 3, durationMs: 1700, verified: true }], notes: [] },
    { project: 'hoshidicts', revision: 'b'.repeat(40), version: '2.0', runtime: { name: 'Native', version: 'gcc 14' }, status: 'failed', samples: [], notes: ['Importer failed before completion.'], error: 'Database unavailable' }
  ]
}

test('median handles unsorted, odd and even samples without modifying input', () => {
  const values = [3100, 1500, 1700]
  assert.equal(median(values), 1700)
  assert.deepEqual(values, [3100, 1500, 1700])
  assert.equal(median([400, 100, 300, 200]), 250)
  assert.equal(median([]), null)
})

test('rendered results contain raw samples, provenance and distinguish failed imports', () => {
  const html = renderSite({ runs: [run], projects, datasets: [dataset] })
  assert.match(html, /<strong>1\.700<\/strong>/)
  assert.match(html, /1\.500–3\.100 s · 3 samples/)
  assert.match(html, /3100 ms/)
  assert.match(html, /data\/runs\/test-machine\.json/)
  assert.match(html, /yomidevs\/yomitan\/commit\/a{40}/)
  assert.match(html, /Native library/)
  assert.match(html, /Browser extension/)
  assert.match(html, /Failed<\/p>/)
  assert.match(html, /No timing published/)
  assert.match(html, /Database unavailable/)
  assert.match(html, /Fresh database, warm OS cache/)
  assert.match(html, /16\.0 GiB/)
  assert.match(html, /<span class="runtime-summary">Native<\/span>/)
  assert.match(html, /<dd>Native gcc 14<\/dd>/)
  const runLabel = html.match(/<option value="test-machine"[^>]*>([^<]+)<\/option>/)[1]
  assert.match(runLabel, /^Test machine · /)
  assert.match(runLabel, /Example CPU · 1\/2 complete · Historical/)
  assert.match(runLabel, /12:00:00 UTC/)
  assert.match(html, /1 of 2 projects completed/)
  assert.match(html, /First lookup not measured; showing import order/)
  assert.doesNotMatch(runLabel, /test-machine/)
})

test('run choices and context distinguish browser targets without attributing a browser to native-only runs', () => {
  const firefox = structuredClone(run)
  firefox.id = 'firefox-machine'
  firefox.protocol.browser = 'firefox'
  firefox.results[0].runtime = { name: 'Firefox', version: '160.0.1' }
  const native = structuredClone(run)
  native.id = 'native-machine'
  native.results = native.results.filter(result => result.project === 'hoshidicts')
  const html = renderSite({ runs: [run, firefox, native], projects, datasets: [dataset] })
  for (const [id, label] of [['test-machine', 'Chromium'], ['firefox-machine', 'Firefox'], ['native-machine', 'Native only']]) {
    const option = html.match(new RegExp(`<option value="${id}"[^>]*>([^<]+)</option>`))[1]
    assert.ok(option.includes(` · ${label} · `))
    const panel = html.slice(html.indexOf(`id="run-${id}"`)).split('</section>')[0]
    assert.ok(panel.includes(`<div class="run-context"><span>${label}</span>`))
  }
})

test('all runs are available without JavaScript and dataset revisions remain separate', () => {
  const second = structuredClone(run)
  second.id = 'another-machine'
  second.hardware.label = 'Another machine'
  second.dataset.sha256 = 'e'.repeat(64)
  second.dataset.revision = '2026-11-18'
  second.createdAt = '2026-11-18T12:00:00Z'
  const html = renderSite({ runs: [second, run], projects, datasets: [dataset] })
  assert.equal((html.match(/class="run-panel"/g) || []).length, 2)
  assert.doesNotMatch(html, /class="run-panel"[^>]*\shidden/)
  assert.match(html, /fixture:c{64}/)
  assert.match(html, /fixture:e{64}/)
  assert.match(html, /<noscript>/)
  assert.ok(html.indexOf('id="run-test-machine"') < html.indexOf('id="run-another-machine"'))
})

test('paired results show both medians from the same samples and expose the lookup interval', () => {
  const paired = structuredClone(run)
  paired.schemaVersion = 2
  paired.protocol.id = 'import-first-lookup-v2'
  paired.protocol.lookupTerm = '日本'
  paired.results[0].samples.forEach((sample, index) => {
    sample.firstLookupMs = [100, 2000, 500][index]
    sample.importAndFirstLookupMs = sample.durationMs + sample.firstLookupMs
  })
  paired.schemaVersion = 4
  paired.protocol.id = 'import-first-definition-storage-v4'
  paired.protocol.storageMetric = 'targeted-persistent-bytes-v1'
  paired.protocol.warmups = 0
  paired.results[0].samples.forEach((sample, index) => { sample.storageBytes = [1, 1.5, 2.25][index] * 1024 ** 2 })
  const html = renderSite({ runs: [paired], projects, datasets: [dataset] })
  assert.match(html, /import-first-definition-storage-v4 · 3 measured · no discarded samples/)
  assert.match(html, /Five-second wait before the import timer starts/)
  assert.doesNotMatch(html, /Historical (?:import-only|timing-only) protocol/)
  assert.match(html, /data-metric="durationMs"[^>]*>[\s\S]*?<strong>1\.700<\/strong>/)
  assert.match(html, /data-metric="importAndFirstLookupMs"[^>]*>[\s\S]*?<strong>3\.200<\/strong>/)
  assert.doesNotMatch(html, /<strong>2\.200<\/strong>/, 'Adding separate medians would report the wrong combined duration')
  assert.match(html, /2\.200–3\.500 s · 3 samples/)
  assert.match(html, /<td>100 ms<\/td><td>3200 ms<\/td><td>1,048,576 B<\/td>/)
  assert.match(html, /data-metric="storageBytes" data-median-bytes="1572864"[^>]*>[\s\S]*?<strong>1\.5<\/strong><span>MiB<\/span>/)
  assert.match(html, /1\.0–2\.3 MiB · 3 samples/)
  assert.match(html, /targeted-persistent-bytes-v1/)
  assert.match(html, /First lookup: <span lang="ja">日本<\/span>/)
  assert.match(html, /No rendering/)
})

test('an unavailable v4 storage sample prevents a storage median but preserves verified timing', () => {
  const current = structuredClone(run)
  current.schemaVersion = 4
  current.protocol = { ...current.protocol, id: 'import-first-definition-storage-v4', warmups: 0, storageMetric: 'targeted-persistent-bytes-v1', lookupTerm: '日本' }
  const samples = current.results[0].samples
  for (const sample of samples) {
    sample.firstLookupMs = 100
    sample.importAndFirstLookupMs = sample.durationMs + 100
    sample.storageBytes = 1048576
  }
  delete samples[1].storageBytes

  const html = renderSite({ runs: [current], projects, datasets: [dataset] })
  assert.match(html, /data-metric="storageBytes"[^>]*>[\s\S]*?<p class="unmeasured-label">Unavailable<\/p>/)
  assert.doesNotMatch(html, /data-median-bytes/)
  assert.match(html, /data-metric="importAndFirstLookupMs" data-median-ms="1800"/)
  assert.match(html, /<td>1,048,576 B<\/td>/)
  assert.match(html, /<td>Unavailable<\/td>/)
  assert.doesNotMatch(html, /can keep optimizing/)
  assert.match(html, /Measured in 2 of 3 samples/)
  assert.match(html, /aria-label="Estimated growth after restart"/)
  assert.match(html, /Browser storage figures estimate growth after restart/)
  assert.doesNotMatch(html, /Browser storage observations/)

  const browserObservations = new Map([
    [1, { baseline: 1000, live: 2100000, restarted: 1049576 }],
    [3, { baseline: 1000, live: 1049576, restarted: 1049576 }]
  ])
  const storageByRun = new Map([[current.id, new Map([['yomitan', browserObservations]])]])
  const withEvidence = renderSite({ runs: [current], projects, datasets: [dataset], storageByRun })
  assert.match(withEvidence, /<caption>Browser storage observations<\/caption>[\s\S]*?Live after import[\s\S]*?After restart[\s\S]*?Change on restart/)
  assert.match(withEvidence, /<th scope="row">1<\/th><td>1,000 B<\/td><td>2,100,000 B<\/td><td>1,049,576 B<\/td><td>1,048,576 B<\/td><td>−1,050,424 B<\/td>/)
  assert.match(withEvidence, /<th scope="row">2<\/th>(<td>Unavailable<\/td>){5}/)
  assert.doesNotMatch(withEvidence, /data-median-bytes/)

  current.results[0].project = 'manabitan'
  delete samples[0].storageBytes
  delete samples[2].storageBytes
  for (const sample of samples) sample.storageUnavailableReason = 'background-optimization-completion-unobservable'
  samples[0].storageBaselineBytes = 0
  samples[0].storageFinalBytes = 2097152
  samples[1].storageFinalBytes = 1048576
  samples[2].storageBaselineBytes = 4096
  samples[2].storageFinalBytes = 2048
  const explained = renderSite({ runs: [current], projects, datasets: [dataset] })
  assert.match(explained, /<caption>Diagnostic storage observations<\/caption>[\s\S]*?Before import[\s\S]*?After restart/)
  assert.match(explained, /<th scope="row">1<\/th><td>0 B<\/td><td>2,097,152 B<\/td>/)
  assert.match(explained, /<th scope="row">2<\/th><td>Unavailable<\/td><td>1,048,576 B<\/td>/)
  assert.match(explained, /Optimization completion unknown/)
  assert.match(explained, /Observed change<\/th>/)
  assert.match(explained, /2,097,152 B<\/td><td>2\.0 MiB<\/td>/)
  assert.match(explained, /1,048,576 B<\/td><td>Unavailable<\/td>/)
  assert.match(explained, /2,048 B<\/td><td>−2\.0 KiB<\/td>/)
  assert.doesNotMatch(explained, /data-median-bytes/)
  assert.doesNotMatch(html, /Diagnostic storage observations/)
  assert.equal((explained.match(/<li>Manabitan can keep optimizing after the first lookup\. This build does not report when that work finishes\.<\/li>/g) || []).length, 1)

  storageByRun.get(current.id).set('manabitan', new Map([[1, { baseline: 0, live: 4194304, restarted: 2097152 }]]))
  const diagnostic = renderSite({ runs: [current], projects, datasets: [dataset], storageByRun })
  assert.match(diagnostic, /<caption>Diagnostic storage observations<\/caption>[\s\S]*?Live after import/)
  assert.match(diagnostic, /<th scope="row">1<\/th><td>0 B<\/td><td>4,194,304 B<\/td><td>2,097,152 B<\/td><td>2,097,152 B<\/td><td>−2,097,152 B<\/td>/)
  assert.doesNotMatch(diagnostic, /data-median-bytes/)
})

test('legacy import results never imply that their first lookup was timed', () => {
  const html = renderSite({ runs: [run], projects, datasets: [dataset] })
  const row = html.match(/<article class="result-row" data-project="yomitan">[\s\S]*?<\/article>/)[0]
  assert.equal((row.match(/class="measurement-value"/g) || []).length, 1)
  assert.match(row, /data-metric="importAndFirstLookupMs"[^>]*>[\s\S]*?Not measured/)
  assert.match(html, /Its verification lookup was not timed/)
  assert.doesNotMatch(row, /<strong>0\.000<\/strong>/)
  assert.doesNotMatch(row, /data-metric="importAndFirstLookupMs"[^>]*data-median-ms/)
  assert.match(row, /data-metric="storageBytes"[^>]*>[\s\S]*?Not measured/)
  assert.doesNotMatch(row, /data-median-bytes/)
})

test('static results rank by exact combined medians and put the combined measurement first', () => {
  const paired = structuredClone(run)
  paired.schemaVersion = 2
  paired.protocol.id = 'import-first-lookup-v2'
  paired.protocol.lookupTerm = '日本'
  paired.results.forEach((result, index) => {
    result.status = 'ok'
    delete result.error
    const durationMs = index ? 1000.03 : 1000.04
    const firstLookupMs = index ? 5 : 1
    result.samples = [1, 2, 3].map(iteration => ({ iteration, durationMs, firstLookupMs, importAndFirstLookupMs: durationMs + firstLookupMs, verified: true }))
  })
  const original = structuredClone(paired)
  const html = renderSite({ runs: [paired], projects, datasets: [dataset] })
  assert.deepEqual([...html.matchAll(/class="result-row" data-project="([^"]+)"/g)].map(match => match[1]), ['yomitan', 'hoshidicts'])
  assert.match(html, /data-metric="durationMs" data-median-ms="1000\.04"/)
  assert.match(html, /data-metric="firstLookupMs" data-median-ms="5"/)
  assert.match(html, /<option value="lookup">First lookup<\/option>/)
  assert.match(html, /data-metric="importAndFirstLookupMs" data-median-ms="1001\.04"/)
  assert.equal((html.match(/<strong>1\.000<\/strong>/g) || []).length, 2, 'Rounded display ties must not replace exact sort values')
  assert.match(html, /<select id="sort-filter"><option value="total">Import \+ first lookup<\/option><option value="import">Import<\/option>/)
  assert.match(html, /<span data-sort-note>Sorted by import \+ first lookup time\.<\/span>/)
  assert.ok(html.indexOf('data-metric="importAndFirstLookupMs"') < html.indexOf('data-metric="durationMs"'))
  assert.deepEqual(paired, original, 'Rendering sort metadata must leave raw paired samples unchanged')
})

test('latest run selection handles timestamps with and without milliseconds', () => {
  const newer = { ...structuredClone(run), id: 'fractional-second', createdAt: '2026-11-19T12:00:00.999Z' }
  const html = renderSite({ runs: [run, newer], projects, datasets: [dataset] })
  assert.ok(html.indexOf('id="run-fractional-second"') < html.indexOf('id="run-test-machine"'))
})

test('partial samples from a failed project never contribute a published median', () => {
  const partial = structuredClone(run)
  partial.results[1].samples = [{ iteration: 1, durationMs: 0.001, storageBytes: 42, verified: true, termCount: 1000 }]
  const html = renderSite({ runs: [partial], projects, datasets: [dataset] })
  assert.equal((html.match(/class="measurement-value"/g) || []).length, 1)
  assert.doesNotMatch(html, /0\.001 ms/)
  assert.match(html, /1 completed diagnostic sample/)
  assert.match(html, /No timing published/)
  const failedRow = html.match(/<article class="result-row result-row--unmeasured" data-project="hoshidicts">[\s\S]*?<\/article>/)[0]
  assert.doesNotMatch(failedRow, /data-median-(?:ms|bytes)=/, 'Partial failed samples must not receive a sortable timing')
})

test('failed imports without recorded runtime versions do not imply the browser never launched', () => {
  const failed = structuredClone(run)
  failed.results[0] = { ...failed.results[0], status: 'failed', samples: [], error: 'Verification failed', runtime: { name: 'Chromium', version: 'not run' } }
  const html = renderSite({ runs: [failed], projects, datasets: [dataset] })
  assert.match(html, /<span class="runtime-summary">Chromium<\/span>/)
  assert.match(html, /<dd>Chromium · Version not recorded<\/dd>/)
  assert.doesNotMatch(html, /Chromium not run/)
})

test('contributed text is escaped and unsupported URL schemes never become links', () => {
  const malicious = structuredClone(run)
  malicious.hardware.label = '<img src=x onerror="alert(1)">'
  malicious.results[0].notes = ['</script><script>alert(1)</script>']
  malicious.dataset.sourceUrl = 'javascript:alert(1)'
  const html = renderSite({ runs: [malicious], projects, datasets: [dataset] })
  assert.doesNotMatch(html, /<img src=x|<script>alert|href="javascript:/)
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/)
  assert.match(html, /&lt;\/script&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
})

test('optional package fingerprints are complete and escaped in version details', () => {
  const fingerprinted = structuredClone(run)
  fingerprinted.results[0].artifactSha256 = 'f'.repeat(64)
  fingerprinted.results[1].artifactSha256 = '<script>unsafe</script>'
  const html = renderSite({ runs: [fingerprinted], projects, datasets: [dataset] })
  assert.match(html, /<dt>Package SHA-256<\/dt><dd><code>f{64}<\/code>/)
  assert.match(html, /&lt;script&gt;unsafe&lt;\/script&gt;/)
  assert.doesNotMatch(html, /<script>unsafe/)
  assert.doesNotMatch(renderSite({ runs: [run], projects, datasets: [dataset] }), /Package SHA-256/)
})

test('empty site lists credits but never invents timings or measured machines', () => {
  const html = renderSite({ runs: [], projects, datasets: [dataset] })
  assert.match(html, /No published runs yet/)
  assert.match(html, /Yomitan/)
  assert.match(html, /HoshiDicts/)
  assert.doesNotMatch(html, /class="result-row(?:\s|")|class="measurement-value"|class="run-panel"|Machine &amp; run/)
  assert.doesNotMatch(html, /href="\/(?:styles|data)|src="\//)
})

test('dictionaries sharing a license retain separate credits without repeating editions', () => {
  const english = { ...dataset, name: 'JMdict · English', license: 'CC-BY-SA-4.0', attributionUrl: 'https://www.edrdg.org/edrdg/licence.html' }
  const earlier = { ...english, id: 'earlier-edition', revision: '2026-11-18', sha256: 'e'.repeat(64) }
  const names = { ...english, id: 'names', name: 'JMnedict · Names', sha256: 'f'.repeat(64) }
  const html = renderSite({ runs: [], projects, datasets: [english, earlier, names] })
  const credits = html.match(/<p class="dictionary-credits">([\s\S]*?)<\/p>/)[1]
  assert.equal((credits.match(/JMdict · English/g) || []).length, 1)
  assert.equal((credits.match(/JMnedict · Names/g) || []).length, 1)
  assert.equal((credits.match(/CC-BY-SA-4\.0/g) || []).length, 2)
})

test('build validates submitted runs, exports their exact data, and fails before replacing a good build', async t => {
  const root = await mkdtemp(join(tmpdir(), 'benchmark-site-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const directory of ['bench', 'results', 'site']) await mkdir(join(root, directory))
  const { run: valid, evidence } = publicationFixture({ projectIds: ['yomitan'] })
  valid.contributor.kind = 'github-actions'
  valid.source.workflowUrl = 'https://github.com/ManabiIO/yomitan-benchmark/actions/runs/456'
  evidence.samples[0].storageMeasurement.liveSettling.components = { extensionLocalBytes: 75, originStorageBytes: 3_000_075 }
  const original = JSON.stringify(valid, null, '\t') + '\n\n'
  const resultPath = join(root, 'results', valid.id + '.json')
  const evidencePath = join(root, 'results', valid.id + '.evidence.json')
  const htmlPath = join(root, 'dist/index.html')
  await Promise.all([
    writeFile(join(root, 'bench/projects.json'), JSON.stringify(projects)),
    writeFile(join(root, 'bench/datasets.json'), JSON.stringify(catalog)),
    writeFile(evidencePath, JSON.stringify(evidenceForPublication(evidence))),
    ...['styles.css', 'app.js', 'favicon.svg'].map(name => copyFile(new URL(`../site/${name}`, import.meta.url), join(root, 'site', name)))
  ])
  await assert.rejects(buildSite({ root }), /missing companion result/)
  await writeFile(resultPath, original)
  assert.equal((await buildSite({ root })).runs, 1)
  assert.equal(await readFile(join(root, 'dist/data/runs', valid.id + '.json'), 'utf8'), original)
  const builtHtml = await readFile(htmlPath, 'utf8')
  assert.match(builtHtml, /1\.001/)
  assert.match(builtHtml, /github\.com\/ManabiIO\/yomitan-benchmark\/actions\/runs\/456/)
  assert.match(builtHtml, /Lookup and storage evidence/)
  assert.match(builtHtml, /<th scope="row">1<\/th><td>150 B<\/td><td>3,000,150 B<\/td><td>2,000,150 B<\/td><td>2,000,000 B<\/td><td>−1,000,000 B<\/td>/)
  assert.doesNotMatch(await readFile(join(root, 'dist/data/results.json'), 'utf8'), /liveSettling/)

  const { run: settled, evidence: settledEvidence } = publicationFixture({ id: 'settled-fixture', projectIds: ['manabitan'], reviewed: true })
  await writeFile(join(root, 'results', settled.id + '.json'), JSON.stringify(settled))
  maintenanceReceiptRevisions.add(reviewedFixtureRevision)
  t.after(() => maintenanceReceiptRevisions.delete(reviewedFixtureRevision))
  await assert.rejects(buildSite({ root }), /requires a verified companion evidence file/)
  for (const sample of settledEvidence.samples) {
    sample.validation.maintenanceObservation.afterImport.phase = 'completed'
    sample.validation.maintenanceObservation.afterRestart.phase = 'completed'
  }
  await writeFile(join(root, 'results', settled.id + '.evidence.json'), JSON.stringify(evidenceForPublication(settledEvidence)))
  assert.equal((await buildSite({ root })).runs, 2)
  const settledHtml = await readFile(htmlPath, 'utf8')
  assert.match(settledHtml, /Optimization confirmed after restart<\/th>[\s\S]*?<td>Completed<\/td>/)

  for (const makeLegacy of [fixture, currentFixture, storageFixture]) {
    const { run: legacy } = makeLegacy()
    legacy.id = valid.id
    await writeFile(resultPath, JSON.stringify(legacy))
    await assert.rejects(buildSite({ root }), /Publication requires schema 4, protocol import-first-definition-storage-v5, and evidence version 5/)
  }
  const wrongWorkflow = structuredClone(valid)
  wrongWorkflow.source.workflowUrl = 'https://github.com/example/yomitan-benchmark/actions/runs/456'
  await writeFile(resultPath, JSON.stringify(wrongWorkflow))
  await assert.rejects(buildSite({ root }), /workflow evidence must link to ManabiIO\/yomitan-benchmark/)
  await writeFile(resultPath, JSON.stringify({ ...valid, schemaVersion: 999 }))
  await assert.rejects(buildSite({ root }), /Invalid run/)
  await writeFile(resultPath, original)
  evidence.samples[0].durationMs += 1000
  await writeFile(evidencePath, JSON.stringify(evidenceForPublication(evidence)))
  await assert.rejects(buildSite({ root }), /paired sample durations/)
  assert.equal(await readFile(htmlPath, 'utf8'), settledHtml)
})
