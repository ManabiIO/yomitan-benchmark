#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Diagnostic-only hosted trace. Its samples are not benchmark result records.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { describeSystem } from './system.mjs'
import { validateDiagnostic } from './trace-validation.mjs'
import { acquireSuiteLock } from './lock.mjs'
import { prepareDataset, pairedImportOptions } from './dataset.mjs'
import { prepareProject } from './prepare.mjs'
import { runBrowserImport } from './adapters/browser.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const diagnostic = process.env.BENCHMARK_DIAGNOSTIC || 'lookup'
if (!['import', 'lookup'].includes(diagnostic)) throw new Error('Unknown diagnostic')
const revision = process.env.MANABITAN_TRACE_REVISION ?? ''
if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('MANABITAN_TRACE_REVISION must be a full lowercase commit SHA')
const cacheRoot = resolve(root, '.cache')
const outputRoot = resolve(root, 'artifacts/first-lookup-trace')
await mkdir(outputRoot, { recursive: true })
const release = await acquireSuiteLock(root, cacheRoot)
try {
  const [projects, locks] = await Promise.all([
    readFile(new URL('./projects.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('./datasets.json', import.meta.url), 'utf8').then(JSON.parse),
  ])
  const project = { ...projects.find(item => item.id === 'manabitan'), revision }
  const selection = process.env.BENCHMARK_TRACE_DATASET || 'standard'
  const ids = selection === 'all' ? locks.map(lock => lock.id)
    : selection === 'standard' ? ['vndb-characters-1-0-0', 'jmdict-en-2026-02-16', 'jitendex-2026-10-03'] : [selection]
  const selected = ids.map(id => {
    const locked = locks.find(item => item.id === id)
    if (!locked) throw new Error(`Missing dataset lock: ${id}`)
    return locked
  })
  const prepared = await prepareProject(project, cacheRoot, { browser: 'chromium' })
  const results = []
  for (const locked of selected) {
    const { id } = locked
    const { dataset, settleMs } = pairedImportOptions(await prepareDataset(locked, cacheRoot))
    const profileDir = await mkdtemp(join(cacheRoot, 'first-lookup-trace-profile-'))
    const traceId = randomUUID()
    process.stderr.write(`[trace] Importing ${id} with Manabitan ${revision.slice(0, 12)}\n`)
    const sample = await runBrowserImport({
      project, prepared, dataset, profileDir, browser: 'chromium', headless: true,
      settleMs, diagnosticTraceId: traceId,
    })
    const firstLookup = sample.validation?.firstLookup ?? null
    validateDiagnostic({ diagnostic, traceId, sample, dataset, settleMs })
    results.push({
      clientWarmupMs: settleMs,
      observedWarmupMs: sample.settleDurationMs,
      observedRows: sample.observedRows,
      importProfile: sample.importProfile,
      dataset: { id, revision: dataset.revision, sha256: dataset.sha256, bytes: dataset.bytes, termCount: dataset.termCount },
      manabitanRevision: revision,
      traceId,
      timing: {
        importMs: sample.durationMs,
        firstLookupMs: sample.firstLookupMs,
        importAndFirstLookupMs: sample.importAndFirstLookupMs,
        timingBoundary: sample.firstLookupTimingBoundary,
      },
      firstLookup,
      postImportDefinitionSha256: sample.validation.postImportDefinitionSha256,
      restartDefinitionSha256: sample.validation.restartDefinitionSha256,
      verified: sample.verified,
      runtime: sample.runtime,
    })
  }
  const result = {
    diagnosticOnly: true,
    system: await describeSystem({ virtualization: 'virtual-machine' }),
    protocol: diagnostic === 'import' ? `sequential-single-import-default-termsFind-${results[0].firstLookup.probe}-import-phases-v1`
      : `sequential-single-import-default-termsFind-${results[0].firstLookup.probe}-first-lookup-trace-v2`,
    benchmarkSuiteCommit: process.env.BENCHMARK_SUITE_SHA ?? null,
    manabitanRevision: revision,
    packageSha256: prepared.packageSha256,
    browser: 'Chromium headless; GitHub-hosted Ubuntu 24.04',
    results,
  }
  await writeFile(join(outputRoot, 'trace.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'w' })
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
} finally {
  release()
}
