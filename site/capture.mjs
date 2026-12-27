// Capture the real generated site. No fixture data is created or substituted.
// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { loadResults, summarize } from '../lib/results.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const directory = await realpath(resolve(root, 'dist'))
const screenshots = resolve(process.env.SITE_SCREENSHOTS || resolve(root, 'artifacts/site-preview'))
const runs = await loadResults(resolve(root, 'results'))
const projectKinds = new Map(JSON.parse(await readFile(resolve(root, 'bench/projects.json'), 'utf8')).map(project => [project.id, project.kind]))
const exported = JSON.parse(await readFile(resolve(directory, 'data/results.json'), 'utf8'))
assert.deepEqual(exported, runs, 'Generated data must match the validated checked-in results')
const basePath = '/yomitan-benchmark/'
const contentTypes = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' }
const datasetKey = dataset => `${dataset.id}:${dataset.sha256}`

async function selectRun(page, run) {
  const key = datasetKey(run.dataset)
  await page.selectOption('#dataset-filter', key)
  await page.selectOption('#run-filter', run.id)
  assert.equal(await page.locator('#dataset-filter').inputValue(), key)
  assert.equal(await page.locator('#run-filter').inputValue(), run.id)
  assert.equal(await page.locator('.run-panel:visible').count(), 1)
  assert.equal(await page.locator('.run-panel:visible').getAttribute('data-run-id'), run.id)
  assert.equal(await page.locator('.run-panel:visible').getAttribute('data-dataset-key'), key)
  const parameters = new URL(page.url()).searchParams
  assert.equal(parameters.get('dataset'), key, 'Selected dictionary must match its shareable URL')
  assert.equal(parameters.get('run'), run.id, 'Selected run must match its shareable URL')
}

async function assertRunRuntime(page, run) {
  const browserName = run.protocol.browser === 'firefox' ? 'Firefox' : 'Chromium'
  const browserLabel = run.results.every(result => projectKinds.get(result.project) === 'native') ? 'Native only' : browserName
  const option = await page.locator('#run-filter option:checked').textContent()
  assert.ok(option.startsWith(`${run.hardware.label} · ${browserLabel} · ${run.hardware.cpu} · `), `${run.id} must identify its browser in the selected run option`)
  assert.equal(await page.locator('.run-panel:visible .run-context > span').first().textContent(), browserLabel, `${run.id} must identify its browser in the visible run context`)
  const completed = run.results.filter(result => result.status === 'ok').length
  assert.equal(await page.locator('.run-panel:visible [data-completion]').textContent(), `${completed} of ${run.results.length} projects completed`)
  const projects = []
  for (const result of run.results) {
    assert.ok(projectKinds.has(result.project), `${run.id}/${result.project} must have a known project kind`)
    const native = projectKinds.get(result.project) === 'native'
    const runtimeName = native ? 'Native C++' : browserName
    assert.equal(result.runtime.name, runtimeName, `${run.id}/${result.project} must retain its actual native or browser runtime`)
    const row = page.locator(`.run-panel:visible [data-project="${result.project}"]`)
    assert.equal(await row.locator('.project-kind').textContent(), native ? 'Native library · reference' : 'Browser extension')
    const summary = await row.locator('.runtime-summary').textContent()
    const expectedSummary = native || result.runtime.version === 'not run' ? runtimeName : `${runtimeName} ${result.runtime.version}`
    assert.equal(summary, expectedSummary, `${run.id}/${result.project} must show its recorded runtime in the collapsed summary`)
    const runtimeDetail = await row.locator('.detail-pairs').evaluate(list => [...list.querySelectorAll(':scope > div')]
      .find(group => group.querySelector('dt')?.textContent === 'Runtime')?.querySelector('dd')?.textContent)
    const version = result.runtime.version === 'not run' ? '· Version not recorded' : result.runtime.version
    assert.equal(runtimeDetail, `${runtimeName} ${version}`, `${run.id}/${result.project} must preserve its exact runtime version in the details`)
    projects.push({ project: result.project, runtime: { name: runtimeName, version: result.runtime.version }, summary })
  }
  return { runId: run.id, browserLabel, projects }
}

function statistic(result, field) {
  if (result.status !== 'ok') return null
  if (field !== 'storageBytes') return summarize(result.samples, field)
  if (result.samples.some(sample => sample.storageBytes == null)) return null
  return summarize(result.samples, field)
}

async function assertRunSort(page, run, sort) {
  await page.selectOption('#sort-filter', sort)
  const metric = { total: 'importAndFirstLookupMs', import: 'durationMs', storage: 'storageBytes' }[sort]
  const value = (result, field) => statistic(result, field)?.median ?? Infinity
  const ordered = [...run.results].sort((a, b) => value(a, metric) - value(b, metric)
    || (sort === 'storage' ? value(a, 'importAndFirstLookupMs') - value(b, 'importAndFirstLookupMs') : 0)
    || value(a, 'durationMs') - value(b, 'durationMs') || a.project.localeCompare(b.project))
  const projectOrder = ordered.map(result => result.project)
  assert.deepEqual(await page.locator('.run-panel:visible .result-row').evaluateAll(rows => rows.map(row => row.dataset.project)), projectOrder, `${run.id} must sort by exact ${metric} medians, with missing values after measured projects`)
  assert.equal(await page.locator('#sort-filter').inputValue(), sort)
  assert.equal(new URL(page.url()).searchParams.get('sort'), sort === 'total' ? null : sort)
  const measuredProjects = ordered.filter(result => Number.isFinite(value(result, metric))).map(result => result.project)
  const paired = run.results.some(result => statistic(result, 'importAndFirstLookupMs'))
  const defaultDescription = paired ? 'Sorted by import + first lookup time.' : 'First lookup not measured; showing import order.'
  const description = sort === 'import' ? 'Sorted by import time.'
    : sort === 'storage' ? measuredProjects.length ? 'Sorted by dictionary storage.' : `Dictionary storage ${run.protocol.storageMetric ? 'unavailable' : 'not measured'}. ${defaultDescription}`
      : defaultDescription
  assert.equal(await page.locator('.run-panel:visible [data-sort-note]').textContent(), description)
  return { runId: run.id, sort, projectOrder, measuredProjects }
}

const server = createServer(async (request, response) => {
  try {
    if (!['GET', 'HEAD'].includes(request.method)) {
      response.writeHead(405)
      response.end()
      return
    }
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
    if (!pathname.startsWith(basePath)) {
      response.writeHead(404)
      response.end('Not found')
      return
    }
    const relative = pathname.slice(basePath.length) || 'index.html'
    const filename = await realpath(resolve(directory, relative))
    if (!filename.startsWith(directory + sep)) {
      response.writeHead(403)
      response.end('Forbidden')
      return
    }
    const content = await readFile(filename)
    response.writeHead(200, { 'content-type': contentTypes[extname(filename)] || 'application/octet-stream', 'cache-control': 'no-store' })
    response.end(request.method === 'HEAD' ? undefined : content)
  } catch (error) {
    response.writeHead(error.code === 'ENOENT' || error.code === 'EISDIR' ? 404 : 400)
    response.end('Unable to serve file')
  }
})

let browser
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  const url = `${origin}${basePath}`
  browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), headless: true, ...(process.platform === 'darwin' ? { args: ['--disable-features=MacAppCodeSignClone'] } : {}) })
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light', reducedMotion: 'reduce' })
  page.setDefaultTimeout(15_000)
  page.setDefaultNavigationTimeout(30_000)
  const errors = []
  page.on('pageerror', error => errors.push(`Page: ${error.message}`))
  page.on('console', message => { if (message.type() === 'error') errors.push(`Console: ${message.text()}`) })
  page.on('requestfailed', request => errors.push(`Request: ${request.url()} ${request.failure()?.errorText}`))
  page.on('response', response => { if (response.status() >= 400) errors.push(`HTTP ${response.status()}: ${response.url()}`) })
  page.on('request', request => { if (!request.url().startsWith(origin + '/')) errors.push(`Unexpected external request: ${request.url()}`) })

  const response = await page.goto(url, { waitUntil: 'networkidle' })
  assert.equal(response.status(), 200, 'Generated page must be served successfully at the project subpath')
  assert.match(response.headers()['content-type'], /^text\/html/)
  assert.equal(await page.title(), 'Yomitan Benchmarks — Dictionary import and first lookup')
  assert.deepEqual(await page.locator('.run-panel').evaluateAll(panels => panels.map(panel => panel.dataset.runId)), runs.map(run => run.id), 'Rendered run IDs must match the actual result collection')
  assert.equal(await page.locator('.run-panel:visible').count(), runs.length ? 1 : 0)
  const checkedRunIds = []
  const runtimeChecks = []
  const sortChecks = []
  if (runs.length) {
    assert.equal(await page.locator('.run-panel:visible').getAttribute('data-run-id'), runs[0].id)
    assert.equal(await page.locator('#sort-filter').inputValue(), 'total')
    for (const run of runs) {
      await selectRun(page, run)
      runtimeChecks.push(await assertRunRuntime(page, run))
      assert.deepEqual((await page.locator('.run-panel:visible .result-row').evaluateAll(rows => rows.map(row => row.dataset.project))).sort(), run.results.map(result => result.project).sort(), `Displayed projects must match ${run.id}`)
      for (const result of run.results) {
        for (const metric of ['durationMs', 'importAndFirstLookupMs', 'storageBytes']) {
          const cell = page.locator(`.run-panel:visible [data-project="${result.project}"] [data-metric="${metric}"]`)
          const stats = statistic(result, metric)
          if (stats) {
            const storage = metric === 'storageBytes'
            const display = storage ? (stats.median < .1 * 1024 ** 2 ? '<0.1' : (stats.median / 1024 ** 2).toFixed(1)) : (stats.median / 1000).toFixed(3)
            assert.equal(await cell.locator('.measurement-value > span').textContent(), storage ? 'MiB' : 's')
            assert.equal(await cell.locator('strong').textContent(), display, `Displayed ${run.id}/${result.project}/${metric} must match source samples`)
            assert.equal(await cell.locator('.unmeasured-label').count(), 0)
          } else {
            const missing = metric === 'storageBytes' && run.protocol.storageMetric ? 'Unavailable' : 'Not measured'
            const label = result.status === 'ok' ? missing : result.status === 'failed' ? 'Failed' : 'Not available'
            assert.equal(await cell.locator('.measurement-value').count(), 0)
            assert.equal(await cell.locator('.unmeasured-label').textContent(), label, `Displayed ${run.id}/${result.project}/${metric} must retain its measurement status`)
          }
        }
      }
      for (const sort of ['import', 'total', 'storage']) sortChecks.push(await assertRunSort(page, run, sort))
      const href = await page.locator('.run-panel:visible .raw-link').getAttribute('href')
      assert.equal(href, `data/runs/${encodeURIComponent(run.id)}.json`, 'The visible download link must identify the selected run')
      const raw = await page.request.get(new URL(href, url).href)
      assert.equal(raw.status(), 200)
      assert.deepEqual(await raw.body(), await readFile(resolve(root, 'results', `${run.id}.json`)), `Downloaded ${run.id} must preserve the exact checked-in bytes`)
      checkedRunIds.push(run.id)
    }
    await selectRun(page, runs[0])
    await page.selectOption('#sort-filter', 'total')
  } else {
    assert.equal(await page.locator('[data-empty-state]').isVisible(), true)
  }
  const all = await page.request.get(`${url}data/results.json`)
  assert.equal(all.status(), 200)
  assert.deepEqual(await all.json(), runs)
  await mkdir(screenshots, { recursive: true })
  const latestRunId = runs[0]?.id || null
  const latestDatasetKey = runs[0] ? datasetKey(runs[0].dataset) : null
  const captures = [
    { name: 'actual-results-desktop-1440.png', width: 1440, height: 1000, colorScheme: 'light' },
    { name: 'actual-results-desktop-1440-dark.png', width: 1440, height: 1000, colorScheme: 'dark' },
    { name: 'actual-results-tablet-768.png', width: 768, height: 1000, colorScheme: 'light' },
    { name: 'actual-results-tablet-600.png', width: 600, height: 1000, colorScheme: 'light' },
    { name: 'actual-results-mobile-320.png', width: 320, height: 844, colorScheme: 'light' },
    { name: 'actual-results-mobile-390.png', width: 390, height: 844, colorScheme: 'light' },
    { name: 'actual-results-mobile-390-dark.png', width: 390, height: 844, colorScheme: 'dark' }
  ].map(capture => ({ ...capture, runId: latestRunId, datasetKey: latestDatasetKey, sort: 'total' }))
  const newestByDataset = new Map()
  for (const run of runs) {
    const key = datasetKey(run.dataset)
    if (!newestByDataset.has(key)) newestByDataset.set(key, run)
  }
  const datasetCaptures = []
  for (const [key, run] of newestByDataset) {
    const name = key === latestDatasetKey ? captures[0].name : `actual-dataset-${run.dataset.id}-${run.dataset.sha256.slice(0, 12)}-desktop-1440.png`
    if (key !== latestDatasetKey) captures.push({ name, width: 1440, height: 1000, colorScheme: 'light', runId: run.id, datasetKey: key, sort: 'total' })
    datasetCaptures.push({ datasetKey: key, name: run.dataset.name, revision: run.dataset.revision, runId: run.id, capture: name, sort: 'total' })
  }
  if (runs.length) captures.push({ name: 'actual-results-import-desktop-1440.png', width: 1440, height: 1000, colorScheme: 'light', runId: latestRunId, datasetKey: latestDatasetKey, sort: 'import' })
  const storageRun = runs.find(run => run.results.some(result => statistic(result, 'storageBytes')))
  if (storageRun) captures.push({ name: 'actual-results-storage-desktop-1440.png', width: 1440, height: 1000, colorScheme: 'light', runId: storageRun.id, datasetKey: datasetKey(storageRun.dataset), sort: 'storage' })
  const measurementChecks = []
  for (const capture of captures) {
    if (capture.runId) {
      const run = runs.find(run => run.id === capture.runId)
      await selectRun(page, run)
      await assertRunSort(page, run, capture.sort)
    }
    await page.setViewportSize({ width: capture.width, height: capture.height })
    await page.emulateMedia({ colorScheme: capture.colorScheme, reducedMotion: 'reduce' })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Actual results overflow at ${capture.width}px in ${capture.colorScheme} mode`)
    const escapedSummaries = await page.locator('.run-panel:visible .result-details > summary').evaluateAll(summaries => summaries.flatMap(summary => {
      const parent = summary.getBoundingClientRect()
      const runtime = summary.querySelector('.runtime-summary').getBoundingClientRect()
      return runtime.bottom > parent.bottom + 1 || runtime.right > parent.right + 1 || runtime.left < parent.left - 1 ? [summary.textContent] : []
    }))
    assert.deepEqual(escapedSummaries, [], `Runtime text must stay inside its result summary at ${capture.width}px`)
    const measurements = await page.locator('.run-panel:visible .measurement:has(.measurement-value)').evaluateAll(cells => cells.map(cell => {
      const box = element => {
        const { left, right, top, bottom, width } = element.getBoundingClientRect()
        return { left, right, top, bottom, width }
      }
      return {
        label: `${cell.closest('[data-project]').dataset.project}/${cell.dataset.metric}`,
        cell: box(cell), value: box(cell.querySelector('.measurement-value')),
        track: box(cell.querySelector('.bar-track')), text: [...cell.querySelectorAll('.measurement-value > *')].map(box),
      }
    }))
    const inside = (child, parent) => child.left >= parent.left - .25 && child.right <= parent.right + .25
      && child.top >= parent.top - .25 && child.bottom <= parent.bottom + .25
    const gaps = []
    for (const measurement of measurements) {
      assert.ok(measurement.track.width > 0 && inside(measurement.track, measurement.cell), `Actual bar must fit its cell: ${measurement.label} at ${capture.width}px`)
      for (const text of measurement.text) {
        assert.ok(inside(text, measurement.value) && inside(text, measurement.cell), `Actual timing text must fit its cell: ${measurement.label} at ${capture.width}px`)
        const gap = Math.max(text.left - measurement.track.right, measurement.track.left - text.right, text.top - measurement.track.bottom, measurement.track.top - text.bottom)
        gaps.push(gap)
        assert.ok(gap >= 3.75, `Actual timing text needs at least 4px clear of its bar: ${measurement.label} at ${capture.width}px (gap ${gap}px)`)
      }
    }
    const trackWidths = measurements.map(measurement => measurement.track.width)
    const trackWidthDifference = trackWidths.length ? Math.max(...trackWidths) - Math.min(...trackWidths) : 0
    assert.ok(trackWidthDifference <= 1, `Actual bar tracks must have equal lengths across projects and metrics at ${capture.width}px`)
    measurementChecks.push({ runId: capture.runId, datasetKey: capture.datasetKey, sort: capture.sort, width: capture.width, colorScheme: capture.colorScheme, cells: measurements.length, minimumGap: gaps.length ? Math.min(...gaps) : null, trackWidthDifference })
    await page.screenshot({ path: resolve(screenshots, capture.name), fullPage: true })
  }
  if (runs.length) {
    await selectRun(page, runs[0])
    await assertRunSort(page, runs[0], 'import')
  }
  assert.deepEqual(errors, [], 'The actual site must not produce console, page or network errors')
  await writeFile(resolve(screenshots, 'capture.json'), JSON.stringify({
    sourceCommit: process.env.GITHUB_SHA || null,
    browserVersion: browser.version(),
    basePath,
    resultSource: 'validated checked-in results/',
    runIds: runs.map(run => run.id),
    checkedRunIds,
    runtimeChecks,
    visibleRunId: runs.length ? await page.locator('.run-panel:visible').getAttribute('data-run-id') : null,
    visibleSort: runs.length ? await page.locator('#sort-filter').inputValue() : null,
    captures,
    datasetCaptures,
    sortChecks,
    measurementChecks,
    errors
  }, null, 2) + '\n')
  process.stdout.write(`Captured the actual site with ${runs.length} validated published runs in ${screenshots}\n`)
} finally {
  if (browser) {
    try { await Promise.allSettled(browser.contexts().map(context => context.close())) }
    finally { await browser.close() }
  }
  await new Promise(resolve => server.close(resolve))
}
