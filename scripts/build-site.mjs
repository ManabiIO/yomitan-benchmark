import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { readJsonFile } from '../lib/json-file.mjs'
import { requiresPublishedEvidence, summarize } from '../lib/results.mjs'
import { maintenanceReceiptRevisions } from '../lib/manabitan-maintenance.mjs'
import { loadPublishedResults } from './validate.mjs'

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repository = 'https://github.com/ManabiIO/yomitan-benchmark'
const siteUrl = 'https://manabiio.github.io/yomitan-benchmark/'
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })
const milliseconds = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
}

function externalUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

function link(label, href, className = '') {
  const safe = externalUrl(href)
  return safe ? `<a href="${escapeHtml(safe)}"${className ? ` class="${className}"` : ''}>${label}</a>` : label
}

export function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length ? sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2 : null
}

function seconds(value) {
  return (value / 1000).toFixed(3)
}

function lookupMilliseconds(value) {
  if (value < 0.01) return '&lt;0.01'
  return (value >= 1000 ? number : milliseconds).format(value)
}

function bytes(value) {
  if (!Number.isFinite(value)) return 'Not recorded'
  if (value < 1024) return `${number.format(value)} B`
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KiB`
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MiB`
  return `${(value / 1024 ** 3).toFixed(1)} GiB`
}

function date(value) {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(value))
}

function dateTime(value) {
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'UTC', timeZoneName: 'short' }).format(new Date(value))
}

function datasetKey(dataset) {
  return `${dataset.id}:${dataset.sha256}`
}

function projectSource(project, revision) {
  return `${project.repository.replace(/\/$/, '')}/commit/${encodeURIComponent(revision)}`
}

function contributor(run) {
  const label = escapeHtml(run.contributor.name)
  return run.contributor.github ? link(label, `https://github.com/${encodeURIComponent(run.contributor.github)}`) : label
}

function runKind(run) {
  return { 'github-actions': 'GitHub Actions', community: 'Community run', local: 'Local run' }[run.contributor.kind] || 'Contributed run'
}

function runBrowser(run) {
  if (run.results.every(result => result.project === 'hoshidicts')) return 'Native only'
  return run.protocol.browser === 'firefox' ? 'Firefox' : 'Chromium'
}

function historicalProtocol(run) {
  if (run.schemaVersion === 1) return 'Historical import-only protocol'
  if (run.schemaVersion === 2 || run.schemaVersion === 3) return 'Historical timing-only protocol'
  return ''
}

function completedProjects(run) {
  return run.results.filter(result => result.status === 'ok')
}

function isManabitanDevelopmentBuild(result) {
  return result.project === 'manabitan' && maintenanceReceiptRevisions.has(result.revision)
}

function runOption(run) {
  const historical = historicalProtocol(run)
  const developmentBuild = run.results.some(isManabitanDevelopmentBuild)
  const description = [run.hardware.label, runBrowser(run), run.hardware.cpu,
    `${completedProjects(run).length}/${run.results.length} complete`, historical,
    developmentBuild ? 'Manabitan development build' : '', dateTime(run.createdAt)].filter(Boolean).join(' · ')
  return `<option value="${escapeHtml(run.id)}" data-dataset-key="${escapeHtml(datasetKey(run.dataset))}">${escapeHtml(description)}</option>`
}

function storageStats(samples) {
  if (samples.some(sample => sample.storageBytes == null)) return null
  return summarize(samples, 'storageBytes')
}

function mebibytes(value) {
  return value < 0.1 * 1024 ** 2 ? '<0.1' : (value / 1024 ** 2).toFixed(1)
}

function missingStorageDetail(samples) {
  const measured = samples.filter(sample => sample.storageBytes != null).length
  if (measured) return `Measured in ${measured} of ${samples.length} samples`
  const reasons = new Set(samples.map(sample => sample.storageUnavailableReason))
  if (reasons.size === 1) {
    switch (samples[0]?.storageUnavailableReason) {
      case 'background-optimization-completion-unobservable': return 'Optimization completion unknown'
      case 'adapter-storage-api-unavailable': return 'Browser byte counters unavailable'
      case 'native-dictionary-bytes-unavailable': return 'Dictionary files could not be measured'
      case 'storage-quiescence-unavailable': return 'Settled size could not be verified'
    }
  }
  return 'No qualified storage samples'
}

function measurementCell(result, metric, maximum, missingStorageLabel, storageLabel) {
  const storage = metric === 'storageBytes'
  const lookup = metric === 'firstLookupMs'
  const label = storage ? storageLabel : lookup ? 'First lookup' : metric === 'durationMs' ? 'Import' : 'Import + first lookup'
  const stats = result.status === 'ok' ? (storage ? storageStats(result.samples) : summarize(result.samples, metric)) : null
  const format = storage ? value => escapeHtml(mebibytes(value)) : lookup ? lookupMilliseconds : seconds
  const unit = storage ? 'MiB' : lookup ? 'ms' : 's'
  const attribute = storage ? 'data-median-bytes' : 'data-median-ms'
  const status = result.status === 'ok' ? (storage ? missingStorageLabel : 'Not measured') : result.status === 'failed' ? 'Failed' : 'Not available'
  const width = stats && maximum > 0 ? stats.median / maximum * 100 : 0
  return `<div class="measurement" data-metric="${metric}"${stats ? ` ${attribute}="${escapeHtml(stats.median)}"` : ''} role="group" aria-label="${label}">
    <span class="measurement-label">${label}</span>
    ${stats ? `<div class="measurement-value"><strong>${format(stats.median)}</strong><span>${unit}</span></div><div class="bar-track" aria-hidden="true"><div class="bar" style="width:${width.toFixed(5)}%"></div></div><span class="sample-range">${format(stats.min)}–${format(stats.max)} ${unit} · ${stats.count} samples</span>` : `<p class="unmeasured-label">${status}</p><span class="sample-range">${result.status === 'ok' ? (storage ? (missingStorageLabel === 'Unavailable' ? missingStorageDetail(result.samples) : 'Historical result') : 'Import-only protocol') : (storage ? 'No storage published' : 'No timing published')}</span>`}
  </div>`
}

function browserStorageObservations(evidence) {
  const projects = new Map()
  for (const { project, round, storageMeasurement, validation } of evidence.samples) {
    if (project === 'hoshidicts' || round < 0) continue
    const storage = storageMeasurement?.diagnostic ?? storageMeasurement
    const live = storage?.liveSettling?.components
    if (!live) continue
    if (!projects.has(project)) projects.set(project, new Map())
    projects.get(project).set(round + 1, {
      baseline: storage.baselineBytes,
      live: live.originStorageBytes + live.extensionLocalBytes,
      restarted: storage.finalBytes,
      maintenancePhase: project === 'manabitan' && storage.status === 'measured'
        ? validation?.maintenanceObservation?.afterRestart?.phase : undefined
    })
  }
  return projects
}

function browserStorageTable(result, project, observations) {
  if (project.kind === 'native') return ''
  const observed = result.samples.map(sample => ({
    iteration: sample.iteration,
    ...(observations?.get(sample.iteration) ?? { baseline: sample.storageBaselineBytes, restarted: sample.storageFinalBytes })
  }))
  if (!observed.some(sample => Number.isSafeInteger(sample.baseline) || Number.isSafeInteger(sample.restarted))) return ''
  const hasLive = observed.some(sample => Number.isSafeInteger(sample.live))
  const maintenanceLabels = { completed: 'Completed', 'no-gain': 'No storage gain' }
  const hasMaintenance = observed.some(sample => Object.hasOwn(maintenanceLabels, sample.maintenancePhase))
  const byteCount = value => Number.isSafeInteger(value) ? `${number.format(value)} B` : 'Unavailable'
  const change = (before, after, format) => {
    if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after)) return 'Unavailable'
    const delta = after - before
    return delta < 0 ? `−${format(-delta)}` : format(delta)
  }
  const caption = result.samples.some(sample => sample.storageBytes != null) ? 'Browser storage observations' : 'Diagnostic storage observations'
  return `<div class="sample-table-wrap" tabindex="0" role="region" aria-label="${escapeHtml(project.name)} storage observations"><table class="sample-table"><caption>${caption}</caption><thead><tr><th scope="col">Sample</th><th scope="col">Before import</th>${hasLive ? '<th scope="col">Live after import</th>' : ''}<th scope="col">After restart</th><th scope="col">${hasLive ? 'Growth after restart' : 'Observed change'}</th>${hasLive ? '<th scope="col">Change on restart</th>' : ''}${hasMaintenance ? '<th scope="col">Optimization confirmed after restart</th>' : ''}</tr></thead><tbody>${observed.map(({ iteration, baseline, live, restarted, maintenancePhase }) =>
    `<tr><th scope="row">${escapeHtml(iteration)}</th><td>${byteCount(baseline)}</td>${hasLive ? `<td>${byteCount(live)}</td>` : ''}<td>${byteCount(restarted)}</td><td>${change(baseline, restarted, hasLive ? byteCount : bytes)}</td>${hasLive ? `<td>${change(live, restarted, byteCount)}</td>` : ''}${hasMaintenance ? `<td>${maintenanceLabels[maintenancePhase] ?? 'Unavailable'}</td>` : ''}</tr>`).join('')}</tbody></table></div>`
}

function resultRow(result, project, maximum, lookupMaximum, storageMaximum, missingStorageLabel, observations) {
  const measured = result.status === 'ok' && result.samples.length > 0
  const developmentBuild = isManabitanDevelopmentBuild(result)
  const kind = `${project.kind === 'native' ? 'Native library · reference' : 'Browser extension'}${developmentBuild ? ' · Development build' : ''}`
  const runtimeVersion = result.runtime.version === 'not run' ? '· Version not recorded' : result.runtime.version
  const runtimePreview = project.kind === 'native' || result.runtime.version === 'not run' ? result.runtime.name : `${result.runtime.name} ${result.runtime.version}`
  const storageLabel = project.kind === 'native' ? 'Dictionary file growth' : 'Estimated growth after restart'
  const rawSamples = measured ? `<div class="sample-table-wrap" tabindex="0" role="region" aria-label="${escapeHtml(project.name)} raw samples"><table class="sample-table"><caption>Measured samples</caption><thead><tr><th scope="col">Sample</th><th scope="col">Import</th><th scope="col">First lookup</th><th scope="col">Import + first lookup</th><th scope="col">${storageLabel}</th><th scope="col">Verification</th></tr></thead><tbody>${result.samples.map(sample => `<tr><th scope="row">${escapeHtml(sample.iteration)}</th><td>${escapeHtml(sample.durationMs)} ms</td><td>${sample.firstLookupMs == null ? 'Not measured' : `${escapeHtml(sample.firstLookupMs)} ms`}</td><td>${sample.importAndFirstLookupMs == null ? 'Not measured' : `${escapeHtml(sample.importAndFirstLookupMs)} ms`}</td><td>${sample.storageBytes == null ? missingStorageLabel : `${number.format(sample.storageBytes)} B`}</td><td>Passed${Number.isInteger(sample.termCount) ? ` · ${number.format(sample.termCount)} terms` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''
  const notes = [...(result.error ? [result.error] : []), ...(result.notes || [])]
  if (measured && result.project === 'manabitan' && result.samples.some(sample =>
    sample.storageUnavailableReason === 'background-optimization-completion-unobservable')) {
    notes.push('Manabitan can keep optimizing after the first lookup. This build does not report when that work finishes.')
  }
  const diagnosticCount = !measured && result.samples.length
    ? `<p class="diagnostic-samples">${result.samples.length} completed diagnostic sample${result.samples.length === 1 ? '' : 's'}. Diagnostic timings are in the run JSON.</p>` : ''
  return `<article class="result-row${measured ? '' : ' result-row--unmeasured'}" data-project="${escapeHtml(result.project)}">
    <div class="result-overview">
      <div class="project-name"><h4>${link(escapeHtml(project.name), project.homepage || project.repository)}</h4><span class="project-kind">${kind}</span></div>
      ${measurementCell(result, 'importAndFirstLookupMs', maximum)}
      ${measurementCell(result, 'durationMs', maximum)}
      ${measurementCell(result, 'firstLookupMs', lookupMaximum)}
      ${measurementCell(result, 'storageBytes', storageMaximum, missingStorageLabel, storageLabel)}
    </div>
    <details class="result-details">
      <summary><span>Version &amp; samples</span><span class="runtime-summary">${escapeHtml(runtimePreview)}</span></summary>
      <div class="result-detail-content">
        <dl class="detail-pairs"><div><dt>Project version</dt><dd>${escapeHtml(result.version)}</dd></div><div><dt>Source</dt><dd>${link(`<code>${escapeHtml(result.revision.slice(0, 12))}</code>`, projectSource(project, result.revision))}</dd></div><div><dt>Runtime</dt><dd>${escapeHtml(result.runtime.name)} ${escapeHtml(runtimeVersion)}</dd></div>${result.artifactSha256 ? `<div class="artifact-hash"><dt>Package SHA-256</dt><dd><code>${escapeHtml(result.artifactSha256)}</code></dd></div>` : ''}</dl>
        ${rawSamples}
        ${browserStorageTable(result, project, observations)}
        ${diagnosticCount}
        ${notes.length ? `<ul class="result-notes">${notes.map(note => `<li>${escapeHtml(note)}</li>`).join('')}</ul>` : ''}
      </div>
    </details>
  </article>`
}

function runPanel(run, projects, storageObservations) {
  const catalog = new Map(projects.map(project => [project.id, project]))
  const combinedMetric = 'importAndFirstLookupMs'
  const importMetric = 'durationMs'
  const measured = completedProjects(run)
  const timing = (result, metric) => result.status === 'ok' ? summarize(result.samples, metric)?.median ?? Infinity : Infinity
  const sortNote = measured.some(result => Number.isFinite(timing(result, combinedMetric)))
    ? 'Sorted by import + first lookup time.' : 'First lookup not measured; showing import order.'
  const results = [...run.results].sort((a, b) => timing(a, combinedMetric) - timing(b, combinedMetric)
    || timing(a, importMetric) - timing(b, importMetric) || a.project.localeCompare(b.project))
  const maximum = Math.max(0, ...measured.flatMap(result => [importMetric, combinedMetric].map(metric => summarize(result.samples, metric)?.median || 0)))
  const lookupMaximum = Math.max(0, ...measured.map(result => summarize(result.samples, 'firstLookupMs')?.median ?? 0))
  const historical = historicalProtocol(run)
  const current = run.schemaVersion >= 3
  const missingStorageLabel = run.protocol.storageMetric ? 'Unavailable' : 'Not measured'
  const storageMaximum = Math.max(0, ...measured.map(result => storageStats(result.samples)?.median ?? 0))
  const completion = `${measured.length} of ${results.length} projects completed`
  const coreLimit = run.hardware.availableCores != null && run.hardware.availableCores < run.hardware.logicalCores ? ` · ${run.hardware.availableCores} available` : ''
  const memoryLimit = run.hardware.memoryLimitBytes != null && run.hardware.memoryLimitBytes < run.hardware.memoryBytes ? ` · ${bytes(run.hardware.memoryLimitBytes)} limit` : ''
  const summary = `${number.format(run.hardware.logicalCores)} logical cores${coreLimit} · ${bytes(run.hardware.memoryBytes)} RAM${memoryLimit} · ${run.hardware.architecture}`
  const missing = projects.filter(project => !results.some(result => result.project === project.id))
  return `<section class="run-panel" id="run-${escapeHtml(run.id)}" data-run-id="${escapeHtml(run.id)}" data-dataset-key="${escapeHtml(datasetKey(run.dataset))}"${run.protocol.storageMetric ? ' data-storage-protocol' : ''} aria-labelledby="heading-${escapeHtml(run.id)}">
    <div class="run-header"><div><span class="eyebrow">${escapeHtml(runKind(run))}</span><h3 id="heading-${escapeHtml(run.id)}">${escapeHtml(run.hardware.label)}</h3><p class="run-meta">${escapeHtml(run.hardware.cpu)}<span class="meta-divider" aria-hidden="true"> / </span><span>${escapeHtml(summary)}</span></p></div><a class="raw-link" href="data/runs/${encodeURIComponent(run.id)}.json" download>Download JSON <span aria-hidden="true">↗</span></a></div>
    <div class="run-context"><span>${runBrowser(run)}</span><span>${escapeHtml(run.os.name)} ${escapeHtml(run.os.release)}</span><span>${escapeHtml(run.dataset.name)} · ${escapeHtml(run.dataset.revision)}</span><span><time datetime="${escapeHtml(run.createdAt)}">${date(run.createdAt)}</time></span><span data-completion>${completion}</span>${historical ? `<span>${historical}</span>` : ''}</div>
    <div class="result-column-head" aria-hidden="true"><span>Project</span><span>Import + first lookup <span class="quiet">· seconds</span></span><span>Import <span class="quiet">· seconds</span></span><span>First lookup <span class="quiet">· ms</span></span><span>Storage growth <span class="quiet">· MiB</span></span></div>
    <div class="result-list">${results.map(result => resultRow(result, catalog.get(result.project) || { id: result.project, name: result.project, repository, kind: 'extension' }, maximum, lookupMaximum, storageMaximum, missingStorageLabel, storageObservations?.get(result.project))).join('')}</div>
    ${missing.length ? `<p class="not-run">Not included in this run: ${missing.map(project => escapeHtml(project.name)).join(', ')}.</p>` : ''}
    <p class="comparison-note">${run.protocol.lookupTerm ? `Medians of paired samples. First lookup: <span lang="ja">${escapeHtml(run.protocol.lookupTerm)}</span>, through returned definition data. No rendering.` : 'This older run measured import only. Its verification lookup was not timed.'}<br><span data-sort-note>${sortNote}</span> Compare projects within this run. Native library timings serve as a reference and exclude browser and settings UI overhead.${run.protocol.storageMetric && results.some(result => result.project !== 'hoshidicts') ? '<br>Browser storage figures estimate growth after restart.' : ''}</p>
    <details class="run-details"><summary>Hardware, dictionary &amp; method</summary><div class="run-detail-grid">
      <div><h4>Machine</h4><dl class="stacked-details"><dt>CPU</dt><dd>${escapeHtml(run.hardware.cpu)}</dd><dt>Memory</dt><dd>${bytes(run.hardware.memoryBytes)}${memoryLimit}</dd><dt>Architecture</dt><dd>${escapeHtml(run.hardware.architecture)} · ${number.format(run.hardware.logicalCores)} logical cores${coreLimit}</dd><dt>Operating system</dt><dd>${escapeHtml(run.os.name)} ${escapeHtml(run.os.release)}</dd><dt>Storage</dt><dd>${escapeHtml(run.hardware.storage || 'Not recorded')}</dd><dt>Virtualization</dt><dd>${escapeHtml(run.hardware.virtualization || 'Not recorded')}</dd></dl></div>
      <div><h4>Dictionary</h4><dl class="stacked-details"><dt>Source</dt><dd>${link(escapeHtml(run.dataset.name), run.dataset.sourceUrl)}</dd><dt>Revision</dt><dd>${escapeHtml(run.dataset.revision)}</dd><dt>Archive</dt><dd>${bytes(run.dataset.bytes)} · ${number.format(run.dataset.termCount)} terms</dd><dt>SHA-256</dt><dd class="checksum"><code>${escapeHtml(run.dataset.sha256)}</code></dd></dl></div>
      <div><h4>Run</h4><dl class="stacked-details"><dt>Run ID</dt><dd><code>${escapeHtml(run.id)}</code></dd><dt>Protocol</dt><dd>${escapeHtml(run.protocol.id)} · ${run.protocol.iterations} measured · ${current ? 'no discarded samples' : `${run.protocol.warmups} warm-up${run.protocol.warmups === 1 ? '' : 's'}`}</dd><dt>First lookup</dt><dd>${run.protocol.lookupTerm ? `<span lang="ja">${escapeHtml(run.protocol.lookupTerm)}</span> · definition data, no rendering` : 'Not measured'}</dd>${current ? '<dt>Readiness</dt><dd>Five-second wait before the import timer starts.</dd>' : ''}${run.protocol.storageMetric ? `<dt>Dictionary storage</dt><dd>Browser estimate after restart or native dictionary file growth · <code>${escapeHtml(run.protocol.storageMetric)}</code></dd>` : ''}<dt>Cache</dt><dd>Fresh database, warm OS cache</dd><dt>Browser mode</dt><dd>${run.protocol.headless ? 'Headless' : 'Visible window'}</dd><dt>Order seed</dt><dd><code>${escapeHtml(run.protocol.orderSeed)}</code></dd>${requiresPublishedEvidence(run) ? `<dt>Verification</dt><dd>${link(run.source.evidenceVersion === 5 ? 'Lookup and storage evidence' : 'Maintenance evidence', `${repository}/blob/main/results/${encodeURIComponent(run.id)}.evidence.json`)}</dd>` : ''}<dt>Suite source</dt><dd>${link(`<code>${escapeHtml(run.source.suiteCommit.slice(0, 12))}</code>`, `${repository}/commit/${encodeURIComponent(run.source.suiteCommit)}`)}</dd><dt>Submitted by</dt><dd>${contributor(run)}${run.source.workflowUrl ? ` · ${link('Workflow run', run.source.workflowUrl)}` : ''}</dd></dl></div>
    </div></details>
  </section>`
}

export function renderSite({ runs, projects, datasets, storageByRun = new Map() }) {
  const orderedRuns = [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id))
  const datasetMap = new Map()
  for (const dataset of [...orderedRuns.map(run => run.dataset), ...datasets]) {
    if (!datasetMap.has(datasetKey(dataset))) datasetMap.set(datasetKey(dataset), dataset)
  }
  const availableDatasets = [...datasetMap.values()]
  const creditedDatasets = [...new Map(datasets.map(dataset => [JSON.stringify([dataset.name, dataset.attributionUrl || dataset.sourceUrl, dataset.license || '']), dataset])).values()]
  const dictionaryCredits = creditedDatasets.map(dataset => `${link(escapeHtml(dataset.name), dataset.attributionUrl || dataset.sourceUrl)}${dataset.license ? ` (${escapeHtml(dataset.license)})` : ''}`).join('; ')
  const latest = orderedRuns[0]
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#251d2c" media="(prefers-color-scheme: dark)">
  <meta name="description" content="Dictionary import and first data lookup benchmarks. Compare Yomitan, Manabitan, and other projects on the same hardware, with exact versions and raw results.">
  <meta property="og:title" content="Yomitan Benchmarks">
  <meta property="og:description" content="Dictionary import and first data lookup times, with raw samples and hardware details.">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${siteUrl}">
  <title>Yomitan Benchmarks — Dictionary import and first lookup</title>
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="styles.css">
  <script src="app.js" defer></script>
</head>
<body>
  <a class="skip-link" href="#main">Skip to results</a>
  <header class="site-header"><div class="shell header-inner">
    <a class="wordmark" href="./"><svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true"><rect width="32" height="32" rx="9" fill="currentColor"/><path d="M8 9h16v3H8zm0 6h11v3H8zm0 6h6v3H8z" fill="white"/></svg><span>Yomitan <span class="wordmark-secondary">Benchmarks</span></span></a>
    <nav aria-label="Main"><a href="#method">Method</a><a href="${repository}" class="github-link">GitHub <span aria-hidden="true">↗</span></a></nav>
  </div></header>
  <main id="main" class="shell">
    <section class="introduction" aria-labelledby="page-title"><div><p class="eyebrow">Import &amp; data access</p><h1 id="page-title">Dictionary import and first lookup</h1><p class="lede">Elapsed time from starting the same dictionary import to the first returned definition.</p></div><a class="button button-primary" href="${repository}/blob/main/CONTRIBUTING.md">Contribute a run <span aria-hidden="true">↗</span></a></section>
    <section id="results" class="results" aria-labelledby="results-title">
      <div class="section-heading"><h2 id="results-title">Results</h2><p class="section-note">Median per project</p></div>
      ${orderedRuns.length ? `<div class="filters" data-filters hidden><div class="filter-field"><label for="dataset-filter">Dictionary</label><select id="dataset-filter">${availableDatasets.map(dataset => `<option value="${escapeHtml(datasetKey(dataset))}">${escapeHtml(dataset.name)} · ${escapeHtml(dataset.revision)}</option>`).join('')}</select></div><div class="filter-field filter-field--run"><label for="run-filter">Machine &amp; run</label><select id="run-filter">${orderedRuns.map(runOption).join('')}</select></div><div class="filter-field filter-field--sort"><label for="sort-filter">Sort by</label><select id="sort-filter"><option value="total">Import + first lookup</option><option value="import">Import</option><option value="lookup">First lookup</option><option value="storage">Dictionary storage</option></select></div></div><p class="filter-status" data-filter-status aria-live="polite" aria-atomic="true"></p><noscript><p class="noscript-note">All published runs are shown below. Runs with a timed first lookup use the combined time. Enable JavaScript to filter or change the sort.</p></noscript>` : ''}
      <div class="empty-state" data-empty-state${orderedRuns.length ? ' hidden' : ''}><span class="empty-mark" aria-hidden="true"><span></span><span></span><span></span></span><h3>${orderedRuns.length ? 'No runs for this dictionary' : 'No published runs yet'}</h3><p>${orderedRuns.length ? 'Choose another dictionary or contribute a run with this archive.' : 'Results appear here after a benchmark run is reviewed and added to the repository.'}</p><a href="${repository}/blob/main/CONTRIBUTING.md">Run the benchmark <span aria-hidden="true">↗</span></a></div>
      <div class="run-panels">${orderedRuns.map(run => runPanel(run, projects, storageByRun.get(run.id))).join('')}</div>
      ${orderedRuns.length ? `<p class="results-footnote">${number.format(orderedRuns.length)} published run${orderedRuns.length === 1 ? '' : 's'} · Latest ${date(latest.createdAt)}<a href="data/results.json" download>All results JSON <span aria-hidden="true">↗</span></a></p>` : ''}
    </section>
    <section id="method" class="method-section" aria-labelledby="method-title"><div class="section-heading"><h2 id="method-title">What is measured</h2><a href="${repository}/blob/main/docs/methodology.md">Full method <span aria-hidden="true">↗</span></a></div><div class="method-grid"><article><span class="method-number">01</span><h3>One archive</h3><p>Every project in a run receives the same dictionary ZIP. The archive revision and checksum are saved with the result.</p></article><article><span class="method-number">02</span><h3>A fresh database</h3><p>Each sample starts with an empty database. The OS file cache stays warm. The current protocol includes a five-second wait after readiness before the timer starts and records every sample. Setup and download time are outside the timer.</p></article><article><span class="method-number">03</span><h3>The first lookup</h3><p>Both timers start with the import. One stops when it finishes; the other when the first query returns definition data. Rendering is excluded.</p></article><article><span class="method-number">04</span><h3>Dictionary storage</h3><p>Browser figures estimate extension storage growth after restart. HoshiDicts counts dictionary file growth after its process exits. Storage observations follow the timed lookup. A median requires a qualified reading for every sample.</p></article></div><p class="method-caveat">Results describe a particular machine, project revision, and runtime. They are not a score for overall dictionary quality.</p></section>
    <section class="projects-section" aria-labelledby="projects-title"><div class="section-heading"><h2 id="projects-title">Projects</h2><p class="section-note">Built by their contributors</p></div><ul class="project-credits">${projects.map(project => `<li><div><h3>${link(escapeHtml(project.name), project.repository)}</h3><p>${project.kind === 'native' ? 'Native library' : 'Browser extension'}</p></div><span>${escapeHtml(project.license)}</span></li>`).join('')}</ul>${dictionaryCredits ? `<p class="dictionary-credits">Dictionary data: ${dictionaryCredits}.</p>` : ''}</section>
  </main>
  <footer class="site-footer"><div class="shell footer-inner"><p>Yomitan Benchmarks <span class="footer-separator" aria-hidden="true">/</span> ${link('GPL-3.0-or-later', `${repository}/blob/main/LICENSE`)}</p><div><a href="${repository}/blob/main/CONTRIBUTING.md">Submit a run</a><a href="${repository}">Source</a><a href="https://manabi.io/next/">Manabi <span aria-hidden="true">↗</span></a></div></div></footer>
</body>
</html>
`
}

export async function buildSite({ root = rootDirectory, output = join(root, 'dist') } = {}) {
  const storageByRun = new Map()
  const [runs, projects, datasets] = await Promise.all([
    loadPublishedResults(join(root, 'results'), {
      onEvidence: (run, evidence) => storageByRun.set(run.id, browserStorageObservations(evidence))
    }),
    readFile(join(root, 'bench/projects.json'), 'utf8').then(JSON.parse),
    readFile(join(root, 'bench/datasets.json'), 'utf8').then(JSON.parse)
  ])
  const rawRuns = await Promise.all(runs.map(async run => {
    const raw = await readJsonFile(join(root, 'results', `${run.id}.json`))
    if (!isDeepStrictEqual(raw.value, run)) throw new Error(`Result changed during site build: ${run.id}`)
    return { id: run.id, bytes: raw.bytes }
  }))
  await rm(output, { recursive: true, force: true })
  await mkdir(join(output, 'data/runs'), { recursive: true })
  await writeFile(join(output, 'index.html'), renderSite({ runs, projects, datasets, storageByRun }))
  await writeFile(join(output, 'data/results.json'), `${JSON.stringify(runs, null, 2)}\n`)
  await Promise.all([
    ...['styles.css', 'app.js', 'favicon.svg'].map(file => copyFile(join(root, 'site', file), join(output, file))),
    ...rawRuns.map(run => writeFile(join(output, 'data/runs', `${run.id}.json`), run.bytes))
  ])
  await writeFile(join(output, '.nojekyll'), '')
  return { output, runs: runs.length, projects: projects.length }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildSite()
  process.stdout.write(`Built ${result.output}: ${result.runs} runs, ${result.projects} projects\n`)
}
