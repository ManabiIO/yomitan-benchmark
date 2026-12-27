#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
import { parseArgs, promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, mkdir, mkdtemp, rename, rm, writeFile, link, lstat } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareProject } from './prepare.mjs'
import { runBrowserImport } from './adapters/browser.mjs'
import { prepareHoshi, runHoshiImport } from './adapters/hoshi.mjs'
import { currentProtocol, prepareDataset, publicDataset, pairedImportOptions } from './dataset.mjs'
import { describeSystem, executionOrder } from './system.mjs'
import { validatePublicationFormat, validateRun, validatePairedTimings } from '../lib/results.mjs'
import { readJsonFile } from '../lib/json-file.mjs'
import { validateSampleRuntime } from '../lib/sample-runtime.mjs'
import { acquireSuiteLock, assertSuiteActive } from './lock.mjs'
import { runDoctor, formatDoctor } from './doctor.mjs'
import { selectProjects } from './project-revision.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const exec = promisify(execFile)
const projects = JSON.parse(await readFile(new URL('./projects.json', import.meta.url), 'utf8'))
const datasets = JSON.parse(await readFile(new URL('./datasets.json', import.meta.url), 'utf8'))

function help() {
  console.log(`Yomitan Benchmarks — import and first data lookup

  npm run bench -- doctor [--projects yomitan,manabitan,...]
  npm run bench -- setup [--projects yomitan,manabitan,...]
  npm run bench -- run --label "My computer" --contributor "Display name"
  npm run bench -- submit artifacts/<run-id>.json
  npm run bench -- sources

Options:
  --projects <ids>      Comma-separated projects; default: all five
  --manabitan-revision <sha>  Optional exact Manabitan source revision for this run
  --browser <target>    Extension browser: chromium (default) or firefox
  --dataset <id>        Default: ${datasets[0].id}
  --iterations <n>      Measured imports per project; default: 5 (minimum 3)
  --warmups <n>         v3 requires zero discarded imports
  --seed <n>            Reproducible project order; default: 20261119
  --headed              Run the browser with a visible window (otherwise headless)
  --smoke               One measured import, no warm-up; cannot be submitted
  --cache-dir <path>    Download/build/profile cache; default: .cache
  --output-dir <path>   Local evidence directory; default: artifacts
  --label <text>        Public machine label (no serial numbers)
  --contributor <text>  Public contributor name; default: Local contributor
  --github <username>   Optional GitHub attribution
  --storage <text>      Optional drive model/type; never inferred from mount paths
  --virtualization <physical|virtual-machine|container|unknown>

Each sample records import time and import through the first data lookup.
Setup, downloads, rendering and subsequent verification are outside timers.
Results are written locally.
No upload, commit, push or pull request happens automatically.`)
}

async function suiteSource() {
  const actualCommit = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()
  const suiteCommit = process.env.GITHUB_ACTIONS === 'true' ? process.env.GITHUB_SHA
    : actualCommit
  if (!/^[a-f0-9]{40}$/.test(suiteCommit || '')) throw new Error('Commit the benchmark source before recording a run')
  if (suiteCommit !== actualCommit) throw new Error('Checked-out source differs from the workflow source commit')
  const dirty = (await exec('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root })).stdout.trim()
  if (dirty) throw new Error('Benchmark source has uncommitted changes; commit them before recording a run')
  const source = { suiteCommit, evidenceVersion: 5 }
  if (process.env.GITHUB_ACTIONS === 'true') {
    source.workflowUrl = `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
  }
  return source
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: Object.fromEntries([
      ...['projects', 'browser', 'dataset', 'iterations', 'warmups', 'seed', 'cache-dir', 'output-dir', 'label', 'contributor', 'github', 'storage', 'virtualization', 'manabitan-revision'].map(name => [name, { type: 'string' }]),
      ...['headed', 'smoke', 'help'].map(name => [name, { type: 'boolean' }]),
    ]),
  })
  const [command, input] = positionals
  if (!command || values.help) return help()
  if (command === 'sources') {
    for (const project of projects) console.log(`${project.id.padEnd(12)} ${project.repository}/commit/${project.revision}`)
    return
  }
  if (command === 'submit') {
    if (!input || positionals.length !== 2) throw new Error('Use: npm run bench -- submit artifacts/<run-id>.json')
    const inputPath = resolve(input)
    const { value, bytes } = await readJsonFile(inputPath)
    const run = validateRun(value)
    validatePublicationFormat(run)
    if (!inputPath.endsWith('.json')) throw new Error('Choose the result JSON and keep its evidence beside it')
    const evidencePath = inputPath.slice(0, -5) + '.evidence.json'
    const evidenceOptions = { limit: 16 * 1024 * 1024, label: 'Evidence' }
    const evidence = await readJsonFile(evidencePath, evidenceOptions)
    const { evidenceForPublication, verifyEvidence } = await import('../scripts/verify-evidence.mjs')
    if (!verifyEvidence(run, evidence.value).publishable) throw new Error('Evidence does not qualify this run for submission')
    const publishedEvidence = JSON.stringify(evidenceForPublication(evidence.value)) + '\n'
    if (Buffer.byteLength(publishedEvidence) > evidenceOptions.limit) throw new Error('Published evidence exceeds its size limit')
    verifyEvidence(run, JSON.parse(publishedEvidence))
    const resultsDirectory = join(root, 'results')
    const destination = join(resultsDirectory, `${run.id}.json`)
    const evidenceDestination = join(resultsDirectory, `${run.id}.evidence.json`)
    await mkdir(resultsDirectory, { recursive: true })
    const staging = await mkdtemp(join(resultsDirectory, '.submit-'))
    try {
      const snapshot = join(staging, 'result.json')
      await writeFile(snapshot, bytes, { flag: 'wx', mode: 0o600 })
      if (!(await readJsonFile(inputPath)).bytes.equals(bytes)) throw new Error('Result file changed during validation; retry submission')
      const retained = join(staging, 'evidence.json')
      await writeFile(retained, publishedEvidence, { flag: 'wx', mode: 0o600 })
      if (!(await readJsonFile(evidencePath, evidenceOptions)).bytes.equals(evidence.bytes)) {
        throw new Error('Evidence file changed during validation; retry submission')
      }
      // Publish complete staged files without replacing any existing record.
      if (await lstat(destination).catch(error => { if (error.code !== 'ENOENT') throw error })) throw new Error('A result for this run already exists')
      const original = await lstat(retained)
      await link(retained, evidenceDestination)
      try {
        await link(snapshot, destination)
      } catch (error) {
        const linked = await lstat(evidenceDestination).catch(error => { if (error.code !== 'ENOENT') throw error })
        if (linked?.dev === original.dev && linked.ino === original.ino) {
          await rename(evidenceDestination, join(staging, 'rolled-back-evidence.json'))
        }
        throw error
      }
    } finally { await rm(staging, { recursive: true, force: true }) }
    console.log(`Prepared results/${run.id}.json and results/${run.id}.evidence.json. Review before including in your pull request.`)
    return
  }
  if (!['doctor', 'setup', 'run'].includes(command)) throw new Error(`Unknown command: ${command}`)
  if (positionals.length !== 1) throw new Error('Unexpected positional arguments')
  const browser = values.browser ?? 'chromium'
  if (!['chromium', 'firefox'].includes(browser)) throw new Error('Choose a browser: chromium or firefox')
  const requested = values.projects ? values.projects.split(',') : projects.map(project => project.id)
  if (!requested.length || new Set(requested).size !== requested.length || requested.some(id => !projects.some(project => project.id === id))) {
    throw new Error(`Choose unique project IDs: ${projects.map(project => project.id).join(', ')}`)
  }
  const selected = selectProjects(projects, requested, values['manabitan-revision'])
  if (command === 'doctor') {
    const report = await runDoctor({ projectIds: requested, browser })
    console.log(formatDoctor(report))
    if (!report.ok) process.exitCode = 1
    return
  }
  const datasetLock = datasets.find(dataset => dataset.id === (values.dataset || datasets[0].id))
  if (!datasetLock) throw new Error('Unknown dataset; choose a locked entry in bench/datasets.json')
  const cacheRoot = resolve(values['cache-dir'] || join(root, '.cache'))
  await acquireSuiteLock(root, cacheRoot)
  const outputRoot = resolve(values['output-dir'] || join(root, 'artifacts'))
  const source = command === 'run' ? await suiteSource() : null
  const iterations = values.smoke ? 1 : Number(values.iterations || 5)
  const warmups = 0
  if (!Number.isInteger(iterations) || iterations < (values.smoke ? 1 : 3) || iterations > 30) throw new Error('Measured iterations must be between 3 and 30 (or use --smoke)')
  if (values.warmups !== undefined && Number(values.warmups) !== 0) throw new Error('The import-first-definition-v3 protocol requires zero warm-ups')
  const orderSeed = Number(values.seed || 20261119)
  executionOrder(requested, orderSeed)
  console.log(`Verifying ${datasetLock.name} archive…`)
  const dataset = await prepareDataset(datasetLock, cacheRoot)
  const importOptions = pairedImportOptions(dataset)
  const prepared = new Map()
  const failures = new Map()
  for (const project of selected) {
    assertSuiteActive()
    console.log(`Preparing ${project.name} at ${project.revision.slice(0, 12)}…`)
    try {
      prepared.set(project.id, project.kind === 'native' ? await prepareHoshi(project, cacheRoot) : await prepareProject(project, cacheRoot, { browser }))
    } catch (error) {
      assertSuiteActive()
      if (error.fatal) throw error
      failures.set(project.id, error)
      console.error(`${project.name}: preparation failed\n${error.message}`)
    }
  }
  if (command === 'setup') {
    if (failures.size) throw new Error(`${failures.size} project preparation(s) failed`)
    console.log('All selected projects and the archive are ready')
    return
  }
  await mkdir(outputRoot, { recursive: true })
  const createdAt = new Date().toISOString()
  const id = `${createdAt.slice(0, 19).toLowerCase().replaceAll(':', '-')}-${randomBytes(4).toString('hex')}`
  const system = await describeSystem({ label: values.label, storage: values.storage, virtualization: values.virtualization })
  const run = {
    schemaVersion: 4,
    id,
    createdAt,
    contributor: {
      name: values.contributor || (process.env.GITHUB_ACTIONS === 'true' ? 'GitHub Actions' : 'Local contributor'),
      kind: process.env.GITHUB_ACTIONS === 'true' ? 'github-actions' : values.github ? 'community' : 'local',
      ...(values.github ? { github: values.github } : {}),
    },
    ...system,
    source,
    dataset: publicDataset(dataset),
    protocol: { id: currentProtocol, browser, lookupTerm: importOptions.dataset.probe.term, expectedExpression: importOptions.dataset.probe.expression, settleMs: importOptions.settleMs, storageMetric: 'targeted-persistent-bytes-v1', iterations, warmups, orderSeed, headless: !values.headed, cachePolicy: 'fresh-database-warm-os-cache' },
    results: selected.map(project => ({
      project: project.id,
      revision: project.revision,
      version: prepared.get(project.id)?.version || 'source build unavailable',
      ...(prepared.get(project.id)?.packageSha256 ? { artifactSha256: prepared.get(project.id).packageSha256 } : {}),
      runtime: { name: project.kind === 'native' ? 'Native C++' : browser === 'firefox' ? 'Firefox' : 'Chromium', version: 'not run' },
      status: failures.has(project.id) ? 'unavailable' : 'failed',
      samples: [],
      notes: [],
      error: failures.has(project.id) ? 'Source preparation failed. See the run evidence for the build error.' : 'Import has not completed.',
    })),
  }
  validateRun(run, { publication: false })
  const evidence = { id, evidenceVersion: source.evidenceVersion, suiteCommit: source.suiteCommit, protocolId: run.protocol.id, preparations: Object.fromEntries(prepared), errors: Object.fromEntries([...failures].map(([id, error]) => [id, error.message])), samples: [] }
  const byId = new Map(run.results.map(result => [result.project, result]))
  const disabled = new Set(failures.keys())
  const profileRoot = join(cacheRoot, 'profiles')
  await mkdir(profileRoot, { recursive: true })
  // Keep one authoritative result/evidence pair while the suite is still running.
  // Rename within the output filesystem so an interruption preserves the previous pair.
  const checkpointDir = join(outputRoot, 'checkpoints')
  await mkdir(checkpointDir, { recursive: true })
  const checkpointPath = join(checkpointDir, `${id}.json`)
  const checkpoint = async () => {
    const temporary = checkpointPath + '.next'
    await writeFile(temporary, JSON.stringify({ run, evidence }))
    await rename(temporary, checkpointPath)
  }
  await checkpoint()
  for (let round = 0; round < iterations; round++) {
    for (const projectId of executionOrder(requested, orderSeed, round)) {
      assertSuiteActive()
      if (disabled.has(projectId)) continue
      const project = selected.find(project => project.id === projectId)
      const result = byId.get(projectId)
      const profile = await mkdtemp(join(profileRoot, `${projectId}-`))
      const warmup = false
      console.log(`${project.name}: sample ${round + 1}/${iterations}…`)
      try {
        const sample = project.kind === 'native'
          ? await runHoshiImport({ project, prepared: prepared.get(projectId), databaseDir: profile, ...importOptions })
          : await runBrowserImport({ project, prepared: prepared.get(projectId), profileDir: profile, headless: !values.headed, browser, ...importOptions })
        const termCount = sample.termCount ?? sample.observedRows
        const verified = sample.verified === true || sample.validation?.verified === true
        validatePairedTimings(sample)
        if (!verified || termCount !== dataset.termCount) {
          throw new Error('Adapter returned an unverified, incomplete or invalid measurement')
        }
        const runtime = validateSampleRuntime(sample.runtime, {
          project, browser, previous: result.runtime, runtimes: run.results.map(result => result.runtime),
        })
        evidence.samples.push({ project: projectId, round, warmup, ...sample })
        result.runtime = runtime
        result.notes = [...new Set([...(sample.notes || []), ...(sample.timingBoundary ? [`Timing: ${sample.timingBoundary}.`] : [])])]
        if (!warmup) result.samples.push({
          iteration: round + 1,
          durationMs: sample.durationMs,
          firstLookupMs: sample.firstLookupMs,
          importAndFirstLookupMs: sample.importAndFirstLookupMs,
          settleDurationMs: sample.settleDurationMs,
          storageStatus: sample.storageStatus,
          ...(sample.storageBytes === undefined ? {} : { storageBytes: sample.storageBytes }),
          ...(sample.storageUnavailableReason ? { storageUnavailableReason: sample.storageUnavailableReason } : {}),
          ...(Number.isSafeInteger(sample.storageBaselineBytes) ? { storageBaselineBytes: sample.storageBaselineBytes } : {}),
          ...(Number.isSafeInteger(sample.storageFinalBytes) ? { storageFinalBytes: sample.storageFinalBytes } : {}),
          verified: true,
          termCount,
        })
        if (result.samples.length === iterations) {
          result.status = 'ok'
          delete result.error
        }
        console.log(`  import ${sample.durationMs.toFixed(2)} ms · import + first lookup ${sample.importAndFirstLookupMs.toFixed(2)} ms · ${termCount.toLocaleString('en')} verified rows${warmup ? ' · discarded' : ''}`)
      } catch (error) {
        assertSuiteActive()
        if (error.fatal) throw error
        disabled.add(projectId)
        result.status = 'failed'
        result.error = `Import, first lookup or persistence verification failed during ${warmup ? 'warm-up' : `sample ${round + 1}`}. No comparison is reported for this project.`
        evidence.errors[projectId] = error.message
        console.error(`${project.name}: ${error.message}`)
      } finally { await rm(profile, { recursive: true, force: true }) }
      await checkpoint()
    }
  }
  validateRun(run, { publication: false })
  await checkpoint()
  // Publish the result last. Its presence means its completed companion is available.
  for (const [suffix, value] of [['.evidence.json', evidence], ['.json', run]]) {
    const finalPath = join(outputRoot, id + suffix)
    await writeFile(finalPath + '.next', JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
    await rename(finalPath + '.next', finalPath)
  }
  await rm(checkpointPath)
  console.log(`Saved ${join(outputRoot, `${id}.json`)}`)
  if (values.smoke) console.log('Smoke result only. This file cannot be submitted or published.')
  if (run.results.some(result => result.status !== 'ok')) process.exitCode = 1
}

try { await main() } catch (error) {
  console.error(error.message)
  if (!process.exitCode) process.exitCode = 1
}
