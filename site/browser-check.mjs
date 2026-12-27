// Explicit browser qualification. Fixture pages are served from memory and are
// never written into results/ or dist/.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile, mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { renderSite } from '../scripts/build-site.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const projects = JSON.parse(await readFile(resolve(root, 'bench/projects.json'), 'utf8'))
const dataset = { id: 'browser-fixture', name: 'Browser test dictionary', revision: 'test-only-a', sha256: 'a'.repeat(64), bytes: 1024, termCount: 12, sourceUrl: 'https://github.com/example/fixture/releases/download/test/dictionary.zip' }
const alternateDataset = { ...dataset, revision: 'test-only-b', sha256: 'b'.repeat(64) }
const emptyDataset = { ...dataset, id: 'empty-fixture', name: 'No runs fixture', revision: 'test-only-empty', sha256: 'c'.repeat(64) }
const fixture = {
  schemaVersion: 4,
  id: 'browser-test-machine-a',
  createdAt: '2026-11-19T12:00:00Z',
  contributor: { name: 'Browser test fixture', kind: 'local' },
  hardware: { label: 'Test machine A', cpu: 'Test CPU with a long descriptive name', logicalCores: 16, availableCores: 2, memoryBytes: 32 * 1024 ** 3, memoryLimitBytes: 8 * 1024 ** 3, architecture: 'x64', storage: 'Temporary browser fixture', virtualization: 'container' },
  os: { name: 'Test OS', release: '1' },
  source: { suiteCommit: 'd'.repeat(40) },
  dataset,
  protocol: { id: 'import-first-definition-storage-v4', storageMetric: 'targeted-persistent-bytes-v1', lookupTerm: '日本', iterations: 3, warmups: 0, orderSeed: 42, headless: true, cachePolicy: 'fresh-database-warm-os-cache' },
  results: projects.map((project, index) => ({
    project: project.id,
    revision: project.revision,
    version: 'Browser test only',
    runtime: { name: project.kind === 'native' ? 'Native' : 'Chromium', version: 'test-runtime' },
    status: index === 4 ? 'unavailable' : 'ok',
    samples: index === 4 ? [] : [1, 2, 3].map(iteration => ({ iteration, durationMs: (index + 1) * 1000 + iteration * 20, firstLookupMs: 100 + iteration, importAndFirstLookupMs: (index + 1) * 1000 + iteration * 20 + 100 + iteration, storageBytes: (5 - index) * 1024 ** 2 + iteration, termCount: 12, verified: true })),
    notes: ['Synthetic fixture for interface testing only.'],
    ...(index === 4 ? { error: 'Test of unavailable-result presentation.' } : {})
  }))
}
fixture.results.find(result => result.project === 'manabitan').revision = '67d2f09380ba42b75d699249bdacda90766807b8'
const second = { ...structuredClone(fixture), id: 'browser-test-machine-b', hardware: { ...fixture.hardware, label: 'Test machine B' }, createdAt: '2026-11-18T12:00:00Z' }
second.schemaVersion = 1
second.protocol.id = 'import-v1'
second.protocol.warmups = 1
delete second.protocol.lookupTerm
delete second.protocol.storageMetric
for (const result of second.results) for (const sample of result.samples) {
  delete sample.firstLookupMs
  delete sample.importAndFirstLookupMs
  delete sample.storageBytes
}
const alternate = { ...structuredClone(fixture), id: 'browser-test-dataset-b', dataset: alternateDataset, createdAt: '2026-11-17T12:00:00Z' }
const unsafe = { ...structuredClone(fixture), id: 'browser-test-escaping', hardware: { ...fixture.hardware, label: '<img src=x onerror="window.__unsafe=true">' } }
const sortFixture = { ...structuredClone(fixture), id: 'browser-test-sort' }
for (const [project, durationMs, firstLookupMs] of [['hoshidicts', 1000.04, 99.9998], ['yomitan', 1000.03, 200], ['owotan', 1000.02, 100.0002]]) {
  const result = sortFixture.results.find(result => result.project === project)
  for (const sample of result.samples) Object.assign(sample, { durationMs, firstLookupMs, importAndFirstLookupMs: durationMs + firstLookupMs })
}
const partial = sortFixture.results.find(result => result.project === 'manabitan')
partial.status = 'failed'
partial.error = 'Fixture of a failed run with an earlier completed sample.'
partial.samples = [{ iteration: 1, durationMs: .001, firstLookupMs: .001, importAndFirstLookupMs: .002, storageBytes: 1, termCount: 12, verified: true }]
const wideTimings = { ...structuredClone(fixture), id: 'browser-test-wide-values' }
for (const [project, durationMs, firstLookupMs] of [['yomitan', 129954, 66], ['manabitan', 3599000, 999], ['owotan', 1000, 119999.99]]) {
  const result = wideTimings.results.find(result => result.project === project)
  for (const sample of result.samples) Object.assign(sample, { durationMs, firstLookupMs, importAndFirstLookupMs: durationMs + firstLookupMs })
}
const mixedStorage = { ...structuredClone(fixture), id: 'browser-test-mixed-storage' }
delete mixedStorage.results[0].samples[1].storageBytes
const developmentBuild = { ...structuredClone(fixture), id: 'browser-test-development-build' }
developmentBuild.results.find(result => result.project === 'manabitan').revision = '5cc93d53921ba8ffb6a5dd0a2d1b95285d97d29b'
const maintenanceEvidence = { ...structuredClone(fixture), id: 'browser-test-maintenance-evidence' }
maintenanceEvidence.results.find(result => result.project === 'manabitan').samples[0].storageStatus = 'measured'
const noStorage = { ...structuredClone(fixture), id: 'browser-test-no-storage' }
for (const result of noStorage.results) for (const sample of result.samples) delete sample.storageBytes
const pages = new Map([
  ['/yomitan-benchmark/', renderSite({ runs: [fixture, second, alternate], projects, datasets: [dataset, alternateDataset, emptyDataset] })],
  ['/yomitan-benchmark/empty.html', renderSite({ runs: [], projects, datasets: [dataset] })],
  ['/yomitan-benchmark/escaped.html', renderSite({ runs: [unsafe], projects, datasets: [dataset] })],
  ['/yomitan-benchmark/sort.html', renderSite({ runs: [sortFixture], projects, datasets: [dataset] })],
  ['/yomitan-benchmark/wide-values.html', renderSite({ runs: [wideTimings], projects, datasets: [dataset] })],
  ['/yomitan-benchmark/mixed-storage.html', renderSite({ runs: [mixedStorage], projects, datasets: [dataset] })],
  ['/yomitan-benchmark/development-build.html', renderSite({ runs: [developmentBuild], projects, datasets: [dataset] })],
  ['/yomitan-benchmark/maintenance-evidence.html', renderSite({ runs: [maintenanceEvidence], projects, datasets: [dataset] })],
  ['/yomitan-benchmark/no-storage.html', renderSite({ runs: [noStorage], projects, datasets: [dataset] })]
])
const assets = new Map(await Promise.all(['styles.css', 'app.js', 'favicon.svg'].map(async name => [`/yomitan-benchmark/${name}`, await readFile(resolve(root, 'site', name))])))
const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname
  if (pages.has(path)) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(pages.get(path))
  } else if (assets.has(path)) {
    const type = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'image/svg+xml'
    response.writeHead(200, { 'content-type': type })
    response.end(assets.get(path))
  } else {
    response.writeHead(404)
    response.end('Not found')
  }
})

async function assertMeasurementLayout(page, width) {
  const cells = await page.locator('.run-panel:visible .measurement:has(.measurement-value)').evaluateAll(measurements => measurements.map(measurement => {
    const box = element => {
      const { left, right, top, bottom, width } = element.getBoundingClientRect()
      return { left, right, top, bottom, width }
    }
    const text = [...measurement.querySelectorAll('.measurement-value > *')].map(box)
    return {
      label: `${measurement.closest('[data-project]').dataset.project}/${measurement.dataset.metric}`,
      measurement: box(measurement), value: box(measurement.querySelector('.measurement-value')),
      track: box(measurement.querySelector('.bar-track')), text,
    }
  }))
  assert.ok(cells.length, `No measured cells at ${width}px`)
  const inside = (child, parent) => child.left >= parent.left - .25 && child.right <= parent.right + .25
    && child.top >= parent.top - .25 && child.bottom <= parent.bottom + .25
  for (const cell of cells) {
    assert.ok(cell.track.width > 0, `Empty track: ${cell.label} at ${width}px`)
    assert.ok(inside(cell.track, cell.measurement), `Track escapes its cell: ${cell.label} at ${width}px`)
    for (const text of cell.text) {
      assert.ok(inside(text, cell.value) && inside(text, cell.measurement), `Value escapes its cell: ${cell.label} at ${width}px`)
      const gap = Math.max(text.left - cell.track.right, cell.track.left - text.right, text.top - cell.track.bottom, cell.track.top - text.bottom)
      assert.ok(gap >= 3.75, `Value needs at least 4px clear of its bar: ${cell.label} at ${width}px (gap ${gap}px)`)
    }
  }
  const widths = cells.map(cell => cell.track.width)
  assert.ok(Math.max(...widths) - Math.min(...widths) <= 1, `Track lengths must match across projects and metrics at ${width}px`)
}

async function assertSelection(page, datasetKey, runId = null) {
  await page.waitForFunction(({ datasetKey, runId }) => {
    const visible = document.querySelector('.run-panel:not([hidden])')
    return document.getElementById('dataset-filter').value === datasetKey
      && document.getElementById('run-filter').value === (runId || '')
      && (visible?.dataset.runId || null) === runId
  }, { datasetKey, runId }, { timeout: 5000 })
  assert.equal(await page.locator('.run-panel:visible').count(), runId ? 1 : 0)
  assert.equal(await page.locator('#run-filter').isDisabled(), !runId)
  assert.equal(await page.locator('[data-empty-state]').isVisible(), !runId)
}

let browser
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${server.address().port}/yomitan-benchmark/`
  browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), headless: true, ...(process.platform === 'darwin' ? { args: ['--disable-features=MacAppCodeSignClone'] } : {}) })
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin)
  assert.equal(await page.locator('.run-panel:visible').count(), 1)
  assert.equal(await page.locator('.run-panel:visible h3').textContent(), 'Test machine A')
  assert.equal(await page.locator('.run-panel:visible [data-metric="durationMs"] .measurement-value').count(), 4)
  assert.equal(await page.locator('.run-panel:visible [data-metric="importAndFirstLookupMs"] .measurement-value').count(), 4)
  assert.equal(await page.locator('.run-panel:visible [data-project="hoshidicts"] [data-metric="importAndFirstLookupMs"] strong').textContent(), '1.142')
  assert.equal(await page.locator('.run-panel:visible [data-project="hoshidicts"] [data-metric="storageBytes"] strong').textContent(), '5.0')
  assert.equal(await page.locator('.run-panel:visible [data-metric="storageBytes"] .measurement-value').count(), 4)
  assert.equal(await page.locator('#run-filter option').count(), 2)
  assert.doesNotMatch(await page.locator(`#run-filter option[value="${fixture.id}"]`).textContent(), /Manabitan development build/)
  await page.selectOption('#run-filter', second.id)
  assert.equal(await page.locator('.run-panel:visible h3').textContent(), 'Test machine B')
  assert.equal(await page.locator('.run-panel:visible [data-metric="importAndFirstLookupMs"] .measurement-value').count(), 0)
  assert.equal(await page.locator('.run-panel:visible [data-metric="importAndFirstLookupMs"] .unmeasured-label').filter({ hasText: 'Not measured' }).count(), 4)
  assert.equal(new URL(page.url()).searchParams.get('run'), second.id)
  const historyLength = await page.evaluate(() => history.length)
  await page.selectOption('#run-filter', second.id)
  assert.equal(await page.evaluate(() => history.length), historyLength, 'Reselecting the current run must not add a duplicate history entry')
  await page.selectOption('#dataset-filter', `${alternateDataset.id}:${alternateDataset.sha256}`)
  assert.equal(await page.locator('#run-filter option').count(), 1)
  assert.equal(await page.locator('.run-panel:visible').getAttribute('data-run-id'), alternate.id)
  await page.selectOption('#dataset-filter', `${emptyDataset.id}:${emptyDataset.sha256}`)
  assert.equal(await page.locator('.run-panel:visible').count(), 0)
  assert.equal(await page.locator('[data-empty-state]').isVisible(), true)
  assert.equal(await page.locator('#run-filter').isDisabled(), true)
  assert.equal(new URL(page.url()).searchParams.has('run'), false, 'An empty dictionary must not retain the previous run in its URL')

  await page.goBack()
  await assertSelection(page, `${alternateDataset.id}:${alternateDataset.sha256}`, alternate.id)
  await page.goBack()
  await assertSelection(page, `${dataset.id}:${dataset.sha256}`, second.id)
  await page.goBack()
  await assertSelection(page, `${dataset.id}:${dataset.sha256}`, fixture.id)
  assert.equal(page.url(), origin, 'Back to the unfiltered URL restores the latest run')
  await page.goForward()
  await assertSelection(page, `${dataset.id}:${dataset.sha256}`, second.id)
  await page.goForward()
  await assertSelection(page, `${alternateDataset.id}:${alternateDataset.sha256}`, alternate.id)
  await page.goForward()
  await assertSelection(page, `${emptyDataset.id}:${emptyDataset.sha256}`)
  await page.reload()
  await assertSelection(page, `${emptyDataset.id}:${emptyDataset.sha256}`)

  await page.goto(`${origin}?dataset=${alternateDataset.id}:${alternateDataset.sha256}`)
  await assertSelection(page, `${alternateDataset.id}:${alternateDataset.sha256}`, alternate.id)
  await page.goto(`${origin}?dataset=${alternateDataset.id}:${alternateDataset.sha256}&run=${second.id}`)
  await assertSelection(page, `${dataset.id}:${dataset.sha256}`, second.id)
  await page.goto(`${origin}?dataset=${alternateDataset.id}:${alternateDataset.sha256}&run=unknown`)
  await assertSelection(page, `${alternateDataset.id}:${alternateDataset.sha256}`, alternate.id)
  await page.goto(`${origin}?dataset=unknown&run=unknown`)
  await assertSelection(page, `${dataset.id}:${dataset.sha256}`, fixture.id)
  await page.goto(`${origin}#run-${second.id}`)
  await assertSelection(page, `${dataset.id}:${dataset.sha256}`, second.id)
  await page.goto(`${origin}?run=${second.id}`)
  assert.equal(await page.locator('.run-panel:visible').getAttribute('data-run-id'), second.id)
  await page.locator('.run-panel:visible .result-details summary').first().click()
  assert.equal(await page.locator('.run-panel:visible .sample-table:visible tbody tr').count(), 3)
  await page.locator('.run-panel:visible .run-details summary').click()
  assert.match(await page.locator('.run-panel:visible .run-detail-grid').textContent(), /2 available/)
  assert.match(await page.locator('.run-panel:visible .run-detail-grid').textContent(), /8\.0 GiB limit/)

  for (const width of [320, 390, 521, 600, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Page overflow at ${width}px`)
    for (const selector of ['#dataset-filter', '#run-filter', '#sort-filter', '.button-primary']) {
      const box = await page.locator(selector).boundingBox()
      assert.ok(box.height >= 44, `${selector} target height at ${width}px`)
    }
  }
  await page.addStyleTag({ content: '* { line-height: 1.5 !important; letter-spacing: .12em !important; word-spacing: .16em !important } p { margin-bottom: 2em !important }' })
  await page.setViewportSize({ width: 320, height: 1000 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Text-spacing reflow')
  await page.goto(`${origin}sort.html?source=retained`)
  const order = () => page.locator('.run-panel:visible .result-row').evaluateAll(rows => rows.map(row => row.dataset.project))
  const importOrder = ['owotan', 'yomitan', 'hoshidicts', 'hachidori', 'manabitan']
  const totalOrder = ['owotan', 'hoshidicts', 'yomitan', 'hachidori', 'manabitan']
  assert.deepEqual(await order(), totalOrder, 'Default ordering uses exact paired medians')
  assert.equal(await page.locator('#sort-filter').inputValue(), 'total')
  await page.locator('[data-project="yomitan"] .result-details > summary').click()
  const originalRows = await page.locator('.run-panel:visible .result-row').evaluateAll(rows => Object.fromEntries(rows.map(row => [row.dataset.project, row.innerHTML])))
  await page.selectOption('#sort-filter', 'import')
  assert.deepEqual(await order(), importOrder, 'Import sort uses exact import medians and keeps unavailable and failed projects after measured rows')
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'Sorted by import time.')
  assert.equal(new URL(page.url()).searchParams.get('sort'), 'import')
  assert.equal(new URL(page.url()).searchParams.get('source'), 'retained')
  assert.deepEqual(await page.locator('.run-panel:visible .result-row').evaluateAll(rows => Object.fromEntries(rows.map(row => [row.dataset.project, row.innerHTML]))), originalRows, 'Sorting preserves both columns, raw samples and open disclosures')
  const sortHistoryLength = await page.evaluate(() => history.length)
  await page.selectOption('#sort-filter', 'import')
  assert.equal(await page.evaluate(() => history.length), sortHistoryLength)
  await page.goBack()
  await page.waitForFunction(() => document.getElementById('sort-filter').value === 'total')
  assert.deepEqual(await order(), totalOrder)
  await page.goForward()
  await page.waitForFunction(() => document.getElementById('sort-filter').value === 'import')
  assert.deepEqual(await order(), importOrder)
  await page.reload()
  assert.deepEqual(await order(), importOrder, 'A direct import-sort URL restores the same comparison')
  assert.equal(await page.locator('.run-panel:visible [data-completion]').textContent(), '3 of 5 projects completed')
  assert.equal(await page.locator('[data-project="manabitan"] .diagnostic-samples').textContent(), '1 completed diagnostic sample. Diagnostic timings are in the run JSON.')
  await page.goto(`${origin}?run=${second.id}&sort=total`)
  await assertSelection(page, `${dataset.id}:${dataset.sha256}`, second.id)
  assert.equal(await page.locator('#sort-filter').inputValue(), 'total')
  assert.deepEqual(await order(), ['hoshidicts', 'yomitan', 'manabitan', 'owotan', 'hachidori'])
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'First lookup not measured; showing import order.')
  await page.selectOption('#run-filter', fixture.id)
  assert.equal(await page.locator('#sort-filter').inputValue(), 'total', 'Changing runs retains the chosen metric')
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'Sorted by import + first lookup time.')
  await page.selectOption('#dataset-filter', `${alternateDataset.id}:${alternateDataset.sha256}`)
  assert.equal(await page.locator('#sort-filter').inputValue(), 'total', 'Changing dictionaries retains the chosen metric')
  await page.selectOption('#dataset-filter', `${emptyDataset.id}:${emptyDataset.sha256}`)
  assert.equal(await page.locator('#sort-filter').isDisabled(), true)
  assert.equal(new URL(page.url()).searchParams.get('sort'), null)
  await page.goBack()
  await assertSelection(page, `${alternateDataset.id}:${alternateDataset.sha256}`, alternate.id)
  assert.equal(await page.locator('#sort-filter').inputValue(), 'total')
  assert.equal(await page.locator('#sort-filter').isDisabled(), false)
  await page.goto(`${origin}sort.html?sort=lookup`)
  assert.equal(await page.locator('#sort-filter').inputValue(), 'lookup')
  assert.deepEqual(await order(), ['hoshidicts', 'owotan', 'yomitan', 'hachidori', 'manabitan'], 'Rounded first-lookup ties use the full recorded precision')
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'Sorted by first lookup time.')
  await page.goto(`${origin}?run=${second.id}&sort=lookup`)
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'First lookup not measured; showing import order.')
  assert.equal(await page.locator('.run-panel:visible [data-metric="firstLookupMs"][data-median-ms]').count(), 0)
  await page.goto(`${origin}sort.html?sort=unknown`)
  assert.equal(await page.locator('#sort-filter').inputValue(), 'total')
  assert.deepEqual(await order(), totalOrder, 'Unknown sort values use the established default')
  await page.goto(`${origin}sort.html?sort=storage`)
  assert.deepEqual(await order(), ['owotan', 'yomitan', 'hoshidicts', 'hachidori', 'manabitan'])
  assert.equal(await page.locator('#sort-filter').inputValue(), 'storage')
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'Sorted by dictionary storage.')
  await page.selectOption('#sort-filter', 'total')
  await page.goBack()
  assert.equal(await page.locator('#sort-filter').inputValue(), 'storage')
  await page.goto(`${origin}?run=${second.id}&sort=storage`)
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'Dictionary storage not measured. First lookup not measured; showing import order.')
  assert.equal(await page.locator('.run-panel:visible [data-metric="storageBytes"] .unmeasured-label').filter({ hasText: 'Not measured' }).count(), 4)
  await page.goto(`${origin}mixed-storage.html`)
  assert.equal((await order())[0], 'hoshidicts', 'Unavailable storage preserves the latency rank')
  const nativeRow = page.locator('[data-project="hoshidicts"]')
  const storage = nativeRow.locator('[data-metric="storageBytes"]')
  assert.equal(await storage.locator('.unmeasured-label').textContent(), 'Unavailable')
  assert.equal(await storage.getAttribute('data-median-bytes'), null)
  assert.equal(await nativeRow.locator('.sample-table td').filter({ hasText: /^Unavailable$/ }).count(), 1)
  await page.selectOption('#sort-filter', 'storage')
  assert.deepEqual(await order(), ['owotan', 'manabitan', 'yomitan', 'hoshidicts', 'hachidori'])
  await page.goto(`${origin}no-storage.html?sort=storage`)
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), 'Dictionary storage unavailable. Sorted by import + first lookup time.')
  assert.equal((await order())[0], 'hoshidicts')
  await page.goto(`${origin}wide-values.html`)
  assert.equal(await page.locator('[data-project="yomitan"] [data-metric="durationMs"] strong').textContent(), '129.954')
  assert.equal(await page.locator('[data-project="yomitan"] [data-metric="importAndFirstLookupMs"] strong').textContent(), '130.020')
  assert.equal(await page.locator('[data-project="manabitan"] [data-metric="importAndFirstLookupMs"] strong').textContent(), '3599.999')
  for (const width of [320, 390, 521, 600, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Large-value page overflow at ${width}px`)
    await assertMeasurementLayout(page, width)
  }
  await page.goto(origin)
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.className), 'skip-link')
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(37, 29, 44)')

  if (process.env.SITE_SCREENSHOTS) {
    const directory = resolve(process.env.SITE_SCREENSHOTS)
    await mkdir(directory, { recursive: true })
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    })
    await page.emulateMedia({ colorScheme: 'light' })
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.screenshot({ path: resolve(directory, 'site-desktop.png'), fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: resolve(directory, 'site-mobile.png'), fullPage: true })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: resolve(directory, 'site-mobile-dark.png'), fullPage: true })
  }
  await page.goto(`${origin}empty.html`)
  assert.equal(await page.locator('[data-empty-state]').isVisible(), true)
  assert.equal(await page.locator('.measurement-value').count(), 0)
  await page.goto(`${origin}escaped.html`)
  assert.equal(await page.locator('.run-panel:visible h3 img').count(), 0)
  assert.equal(await page.evaluate(() => window.__unsafe), undefined)
  await page.goto(`${origin}development-build.html`)
  assert.match(await page.locator(`#run-filter option[value="${developmentBuild.id}"]`).textContent(), /Manabitan development build/)
  assert.match(await page.locator('.run-panel:visible [data-project="manabitan"] .project-kind').textContent(), /Development build/)
  await page.goto(`${origin}maintenance-evidence.html`)
  await page.locator('.run-details > summary').click()
  assert.equal(await page.locator('.run-details a').filter({ hasText: 'Maintenance evidence' }).count(), 1)
  const noScript = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } })
  const plain = await noScript.newPage()
  await plain.goto(`${origin}?sort=import#run-${second.id}`)
  assert.equal(await plain.locator('.run-panel:visible').count(), 3)
  assert.equal(await plain.locator('[data-filters]').isVisible(), false)
  assert.equal(await plain.locator('noscript').isVisible(), true)
  assert.deepEqual(await plain.locator(`#run-${fixture.id} .result-row`).evaluateAll(rows => rows.map(row => row.dataset.project)), ['hoshidicts', 'yomitan', 'manabitan', 'owotan', 'hachidori'])
  assert.deepEqual(await plain.locator('[data-sort-note]').allTextContents(), ['Sorted by import + first lookup time.', 'First lookup not measured; showing import order.', 'Sorted by import + first lookup time.'])
  assert.equal(await plain.locator(':target').getAttribute('id'), `run-${second.id}`)
  await plain.goto(`${origin}sort.html?sort=import`)
  assert.deepEqual(await plain.locator('.result-row').evaluateAll(rows => rows.map(row => row.dataset.project)), totalOrder)
  await plain.goto(origin)
  assert.equal(await plain.locator(`#run-${fixture.id} [data-metric="importAndFirstLookupMs"] .measurement-value:visible`).count(), 4)
  assert.equal(await plain.locator(`#run-${fixture.id} [data-metric="firstLookupMs"] .measurement-value:visible`).count(), 4)
  assert.deepEqual(errors, [])
  await noScript.close()
  process.stdout.write('Site browser checks passed: filters, metric sorting, history and deep links, provenance, disclosure, responsive layout, large timing labels, equal bar scales, dark mode, escaping and no-JavaScript fallback\n')
} finally {
  if (browser) {
    try { await Promise.allSettled(browser.contexts().map(context => context.close())) }
    finally { await browser.close() }
  }
  await new Promise(resolve => server.close(resolve))
}
