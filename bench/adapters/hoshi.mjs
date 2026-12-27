// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { installDefinitionValidator } from '../definition-fingerprint.mjs'
import { getDatasetProbe } from '../dataset.mjs'
import { directoryBytes, storageMeasurement, unavailableStorageMeasurement, waitForStorageQuiescence } from './storage.mjs'

const exec = promisify(execFile)
const nativeDirectory = fileURLToPath(new URL('../../native/', import.meta.url))
const sourceRepository = 'https://github.com/Manhhao/hoshidicts'
const markerName = 'benchmark-build.json'
const executableName = process.platform === 'win32' ? 'yomitan-benchmark-hoshi.exe' : 'yomitan-benchmark-hoshi'

async function command(file, args, options = {}) {
  const timeout = options.timeout ?? 20 * 60 * 1000
  const pending = exec(file, args, { maxBuffer: 8 * 1024 * 1024, ...options, timeout, detached: process.platform !== 'win32' })
  let timedOut = false
  let interrupted = false
  const killGroup = () => {
    try {
      if (process.platform !== 'win32' && pending.child?.pid) process.kill(-pending.child.pid, 'SIGKILL')
      else pending.child?.kill('SIGKILL')
    } catch (error) { if (error.code !== 'ESRCH') pending.child?.kill('SIGKILL') }
  }
  const interrupt = () => { interrupted = true; killGroup() }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  // execFile terminates its direct child on timeout. Also stop compiler/build
  // descendants, which can otherwise keep pipes open or contaminate later runs.
  const timer = setTimeout(() => { timedOut = true; killGroup() }, timeout + 100)
  try {
    return await pending
  } catch (error) {
    const fatal = interrupted || timedOut || error.killed === true || Boolean(error.signal)
    if (fatal) killGroup()
    const detail = String(error.stderr || error.stdout || error.message).trim().slice(-6000)
    throw Object.assign(new Error(`${path.basename(file)} failed: ${detail}`, { cause: error }), { fatal })
  } finally {
    clearTimeout(timer)
    process.removeListener('SIGINT', interrupt)
    process.removeListener('SIGTERM', interrupt)
  }
}

async function binaryHash(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

async function verifyDefinitions(entries, expression, dictionary, expected, phase) {
  const records = []
  try {
    for (const entry of entries) {
      if (entry.expression !== expression) continue
      if (typeof entry.reading !== 'string') throw new Error('Missing term reading')
      for (const item of entry.glossaries) {
        if (item.dictionary === dictionary) records.push({ reading: entry.reading, glossary: JSON.parse(item.glossary) })
      }
    }
    const fingerprints = await installDefinitionValidator({ [expression]: records })
    const observed = fingerprints[expression].raw
    if (observed.definitionCount !== expected.definitionCount || observed.definitionSha256 !== expected.definitionSha256) {
      throw new Error('Returned readings or glossaries differ from the locked archive')
    }
    return observed
  } catch (error) {
    throw new Error(`HoshiDicts ${phase} lookup did not return the locked archive definitions for ${expression}: ${error.message}`, { cause: error })
  }
}

async function exists(file) {
  try {
    await access(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function checkedProject(project) {
  if (!/^[a-f0-9]{40}$/.test(project.revision || '')) {
    throw new Error('HoshiDicts requires a full lowercase Git commit revision')
  }
  if (String(project.repository).replace(/\.git$/, '') !== sourceRepository) {
    throw new Error(`HoshiDicts source must be ${sourceRepository}`)
  }
}

async function verifyCheckout(directory, revision) {
  const head = (await command('git', ['rev-parse', 'HEAD'], { cwd: directory })).stdout.trim()
  const status = (await command('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: directory })).stdout.trim()
  const submodules = (await command('git', ['submodule', 'status', '--recursive'], { cwd: directory })).stdout
  if (head !== revision || status || submodules.split('\n').filter(Boolean).some(line => line[0] !== ' ')) {
    throw new Error('Cached HoshiDicts source or its submodules changed; remove that cache entry and prepare again')
  }
  return submodules.trim().split('\n').filter(Boolean).map(line => {
    const [revision, name] = line.trim().split(/\s+/)
    return { path: name, revision }
  })
}

export async function prepareHoshi(project, cacheRoot) {
  checkedProject(project)
  const flags = Object.fromEntries(['CFLAGS', 'CXXFLAGS', 'LDFLAGS'].map(name => [name, (process.env[name] || '').trim()]))
  if (Object.values(flags).some(Boolean) || process.env.CMAKE_TOOLCHAIN_FILE) {
    throw new Error('Qualified HoshiDicts builds require default compiler flags; unset CFLAGS, CXXFLAGS, LDFLAGS and CMAKE_TOOLCHAIN_FILE')
  }
  const revision = project.revision
  const root = path.resolve(cacheRoot)
  const source = path.join(root, 'sources', `hoshidicts-${revision}`)
  await mkdir(path.dirname(source), { recursive: true })
  if (!(await exists(source))) {
    const temporary = await mkdtemp(`${source}.prepare-`)
    try {
      await command('git', ['init', '--quiet', temporary])
      await command('git', ['remote', 'add', 'origin', sourceRepository], { cwd: temporary })
      await command('git', ['fetch', '--quiet', '--depth=1', 'origin', revision], { cwd: temporary })
      await command('git', ['checkout', '--quiet', '--detach', 'FETCH_HEAD'], { cwd: temporary })
      await command('git', ['submodule', 'update', '--init', '--recursive', '--depth=1'], { cwd: temporary })
      await verifyCheckout(temporary, revision)
      await rename(temporary, source)
    } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
  const dependencies = await verifyCheckout(source, revision)
  const compiler = process.env.CXX || 'c++'
  const compilerIdentity = (await command(compiler, ['--version'])).stdout.trim()
  const compilerVersion = compilerIdentity.split('\n')[0]
  const cCompiler = process.env.CC || 'cc'
  const cCompilerIdentity = (await command(cCompiler, ['--version'])).stdout.trim()
  const cmake = process.env.CMAKE || 'cmake'
  const cmakeVersion = (await command(cmake, ['--version'])).stdout.trim().split('\n')[0]
  const wrapper = await Promise.all(['CMakeLists.txt', 'hoshi-import.cpp'].map(name => readFile(path.join(nativeDirectory, name))))
  const buildKey = createHash('sha256')
    .update(JSON.stringify({ revision, compiler, compilerIdentity, cCompiler, cCompilerIdentity, flags, cmakeVersion, platform: process.platform, arch: process.arch }))
    .update(Buffer.concat(wrapper))
    .digest('hex').slice(0, 20)
  const build = path.join(root, 'native-builds', `hoshidicts-${buildKey}`)
  const binary = path.join(build, executableName)
  const releaseBinary = path.join(build, 'Release', executableName)
  const marker = path.join(build, markerName)
  let buildMatches = false
  let recorded
  if (await exists(marker)) {
    try {
      recorded = JSON.parse(await readFile(marker, 'utf8'))
      buildMatches = recorded.buildKey === buildKey && /^[a-f0-9]{64}$/.test(recorded.packageSha256 || '')
    } catch {
      buildMatches = false
    }
  }
  if (!buildMatches || !(await exists(binary) || await exists(releaseBinary))) {
    await mkdir(build, { recursive: true })
    await command(cmake, ['-S', nativeDirectory, '-B', build, '-DCMAKE_BUILD_TYPE=Release', `-DHOSHIDICTS_SOURCE_DIR=${source}`, `-DCMAKE_CXX_COMPILER=${compiler}`, `-DCMAKE_C_COMPILER=${cCompiler}`])
    const parallelism = String(Math.max(1, Math.min(os.availableParallelism(), 4)))
    await command(cmake, ['--build', build, '--config', 'Release', '--parallel', parallelism, '--target', 'yomitan-benchmark-hoshi'])
    recorded = { buildKey, revision, compilerVersion, compilerIdentity, cCompiler, cCompilerIdentity, flags, cmakeVersion, dependencies, packageSha256: await binaryHash(await exists(binary) ? binary : releaseBinary) }
    await writeFile(marker, JSON.stringify(recorded, null, 2) + '\n')
  }
  const executable = await exists(binary) ? binary : releaseBinary
  if (await binaryHash(executable) !== recorded.packageSha256) throw new Error('Cached HoshiDicts executable changed; remove that build cache entry and prepare again')
  return {
    path: executable,
    packageSha256: recorded.packageSha256,
    version: `${revision.slice(0, 12)} · ${compilerVersion} · Release`,
    build: { type: 'Release', compiler: compilerVersion, compilerIdentity, cCompiler, cCompilerIdentity, flags, cmake: cmakeVersion, revision, dependencies }
  }
}

export async function runHoshiImport({ project, prepared, dataset, databaseDir, settleMs = 0 }) {
  checkedProject(project)
  const { term: probe, expression: expectedExpression } = getDatasetProbe(dataset)
  const archiveFingerprint = dataset.definitionFingerprints?.[expectedExpression]?.raw
  if (!archiveFingerprint) throw new Error(`Missing locked archive fingerprint for ${expectedExpression}`)
  if (prepared.build?.revision !== project.revision) {
    throw new Error('Prepared HoshiDicts binary does not match the requested source revision')
  }
  if (!/^[a-f0-9]{64}$/.test(prepared.packageSha256 || '') || await binaryHash(prepared.path) !== prepared.packageSha256) {
    throw new Error('Prepared HoshiDicts binary hash does not match its recorded build')
  }
  if (!Number.isSafeInteger(dataset.termCount) || dataset.termCount <= 0) {
    throw new Error('HoshiDicts requires the verified source term count')
  }
  const archive = path.resolve(dataset.path)
  if (!(await stat(archive)).isFile()) throw new Error('Dictionary archive is not a regular file')
  const output = path.resolve(databaseDir)
  await mkdir(output, { recursive: true })
  if ((await readdir(output)).length) throw new Error('HoshiDicts sample database directory must be empty')
  const storageDirectory = path.join(output, dataset.expectedTitle)
  let storageBaseline
  let storageUnavailableReason
  try { storageBaseline = { dictionaryFilesBytes: await directoryBytes(storageDirectory) } }
  catch { storageUnavailableReason = 'native-dictionary-bytes-unavailable' }
  const { stdout } = await command(prepared.path, [archive, output, String(dataset.termCount), probe, expectedExpression, String(settleMs)], { timeout: 10 * 60 * 1000 })
  let result
  try {
    result = JSON.parse(stdout)
  } catch {
    throw new Error('HoshiDicts runner did not return a valid result')
  }
  const validDurations = [result.durationMs, result.firstLookupMs, result.importAndFirstLookupMs].every(value => Number.isFinite(value) && value > 0)
  if (settleMs && (!Number.isFinite(result.settleDurationMs) || result.settleDurationMs < settleMs || result.settleDurationMs > 60_000)) throw new Error('HoshiDicts returned an invalid pre-import settle duration')
  const timingTolerance = Number.EPSILON * 16 * Math.max(1, result.importAndFirstLookupMs)
  if (result.verified !== true || !validDurations || result.importAndFirstLookupMs <= result.durationMs || Math.abs(result.durationMs + result.firstLookupMs - result.importAndFirstLookupMs) > timingTolerance || result.termCount !== dataset.termCount || !Number.isSafeInteger(result.queryMatches) || result.queryMatches <= 0) {
    throw new Error('HoshiDicts import failed timing, row count or first-lookup validation')
  }
  if (result.title !== dataset.expectedTitle || !result.title || path.basename(result.title) !== result.title) {
    throw new Error('HoshiDicts imported title differs from the locked dictionary')
  }
  // Inspect the data already returned by the first timed query; never issue a
  // replacement lookup whose warm result could mask an incomplete first one.
  const first = await verifyDefinitions(result.lookupEntries, expectedExpression, dataset.expectedTitle, archiveFingerprint, 'first')
  const dictionaryPath = path.join(output, result.title)
  const persisted = JSON.parse(await readFile(path.join(dictionaryPath, 'index.json'), 'utf8'))
  if (persisted.title !== dataset.expectedTitle || persisted.revision !== dataset.revision || persisted.importSuccess !== true || persisted.counts?.terms?.total !== dataset.termCount) {
    throw new Error('HoshiDicts persisted summary failed title, revision, success or row count validation')
  }
  for (const name of ['blobs.bin', 'phf.table']) {
    const file = await stat(path.join(dictionaryPath, name))
    if (!file.isFile() || file.size <= 0) throw new Error('HoshiDicts persisted data or lookup index is empty')
  }
  // The import process has exited. Reopen its files in a new process, outside the timer.
  const reopened = await command(prepared.path, ['--verify-lookup', dictionaryPath, probe, expectedExpression])
  const restart = await verifyDefinitions(JSON.parse(reopened.stdout), expectedExpression, dataset.expectedTitle, archiveFingerprint, 'restart')
  let storage
  if (!storageUnavailableReason) {
    try {
      const settledStorage = await waitForStorageQuiescence(async () => ({
        dictionaryFilesBytes: await directoryBytes(storageDirectory),
      }))
      storage = storageMeasurement({ adapter: 'native-dictionary-files', baseline: storageBaseline,
        final: settledStorage.value, quiescenceMs: settledStorage.quiescenceMs, stablePolls: settledStorage.stablePolls })
    } catch { storageUnavailableReason = 'storage-quiescence-unavailable' }
  }
  storage ??= unavailableStorageMeasurement('native-dictionary-files', storageUnavailableReason)
  return {
    durationMs: result.durationMs,
    ...(settleMs ? { settleDurationMs: result.settleDurationMs } : {}),
    firstLookupMs: result.firstLookupMs,
    importAndFirstLookupMs: result.importAndFirstLookupMs,
    ...(storage.status === 'measured' ? { storageBytes: storage.deltaBytes } : {}),
    storageMeasurement: storage,
    storageStatus: storage.status,
    ...(storage.reason ? { storageUnavailableReason: storage.reason } : {}),
    termCount: result.termCount,
    verified: true,
    runtime: { name: 'Native C++', version: prepared.version },
    validation: {
      verified: true, firstLookup: true, probe, expectedExpression, queryMatches: result.queryMatches,
      importedTermCount: result.termCount, persistedTermCount: persisted.counts.terms.total, title: persisted.title, revision: persisted.revision,
      archiveFingerprint, firstLookupFingerprint: first, restartFingerprint: restart,
    },
    notes: [
      'Import ends when the production importer returns after output close.',
      'Import + first lookup includes opening the fresh dictionary and returning materialized definitions. No rendering; verification and process startup are excluded.'
    ]
  }
}
