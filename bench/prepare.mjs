// SPDX-License-Identifier: GPL-3.0-or-later
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'

const PREPARE_VERSION = 2
const EMSCRIPTEN_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/

export function parseEmscriptenVersion(output) {
  // stderr may put sanity-check notices before stdout's actual compiler banner.
  const version = String(output).match(/^\s*emcc \(Emscripten[^)\r\n]*\)\s+(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?=\s|$)/m)?.[1]
  if (!version) throw new Error('Unable to identify Emscripten version in emcc --version output')
  return version
}

function npmBuildEnvironment() {
  const env = { ...process.env, HUSKY: '0', GIT_TERMINAL_PROMPT: '0' }
  let count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Invalid inherited GIT_CONFIG_COUNT')
  // The pinned upstream lock resolves a public GitHub dependency over SSH.
  // Use public HTTPS transport without requiring contributors' SSH identities.
  for (const prefix of ['ssh://git@github.com/', 'git@github.com:']) {
    env[`GIT_CONFIG_KEY_${count}`] = 'url.https://github.com/.insteadOf'
    env[`GIT_CONFIG_VALUE_${count}`] = prefix
    count++
  }
  env.GIT_CONFIG_COUNT = String(count)
  return env
}

export async function runCommand(command, args, options = {}) {
  const { cwd, timeoutMs = 20 * 60_000, env = process.env, quiet = true } = options
  return new Promise((resolve, reject) => {
    const processGroup = process.platform !== 'win32'
    const child = spawn(command, args, { cwd, env, detached: processGroup, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let timedOut = false
    let interrupted = false
    let killTimer
    const stopTree = signal => {
      try {
        if (processGroup && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch (error) {
        if (error.code !== 'ESRCH') child.kill(signal)
      }
    }
    const collect = chunk => {
      const text = chunk.toString()
      output = `${output}${text}`.slice(-100_000)
      if (!quiet) process.stderr.write(text)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const onInterrupt = () => interrupt('SIGINT')
    const onTerminate = () => interrupt('SIGTERM')
    const removeSignalHandlers = () => {
      process.removeListener('SIGINT', onInterrupt)
      process.removeListener('SIGTERM', onTerminate)
    }
    const interrupt = signal => {
      interrupted = true
      // Detached compiler groups do not receive the CLI's terminal signals.
      // Stop them synchronously before a caller's deferred exit can run.
      stopTree('SIGKILL')
      clearTimeout(timer)
      clearTimeout(killTimer)
      removeSignalHandlers()
      reject(Object.assign(new Error(`${command} interrupted by ${signal}; aborting the suite`), { fatal: true }))
    }
    const timer = setTimeout(() => {
      timedOut = true
      stopTree('SIGTERM')
      if (!processGroup && child.pid) {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        killer.on('error', () => child.kill('SIGKILL'))
      }
      // npm can exit while its compiler children remain. Kill the whole group
      // before returning; the caller must also abort the suite on this error.
      killTimer = setTimeout(() => {
        stopTree('SIGKILL')
        removeSignalHandlers()
        const error = new Error(`${command} exceeded ${timeoutMs / 1000}s; aborting the suite to avoid overlapping work`)
        error.fatal = true
        reject(error)
      }, 1000)
    }, timeoutMs)
    process.once('SIGINT', onInterrupt)
    process.once('SIGTERM', onTerminate)
    child.once('error', error => {
      clearTimeout(timer)
      if (timedOut || interrupted) return
      removeSignalHandlers()
      reject(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (timedOut || interrupted) return
      removeSignalHandlers()
      if (code === 0) resolve(output.trim())
      else {
        if (signal) stopTree('SIGKILL')
        const error = new Error(`${command} failed (${signal || code}): ${output.slice(-8000)}`)
        if (signal) error.fatal = true
        reject(error)
      }
    })
  })
}

/** Fail during preparation if a pinned project's actual import UI contract moves. */
export async function verifyBrowserImportContract(project, extensionPath) {
  if (project.id === 'hachidori') {
    const [html, imports, controls] = await Promise.all([
      readFile(path.join(extensionPath, 'settings.html'), 'utf8'),
      readFile(path.join(extensionPath, 'import-settings.js'), 'utf8'),
      readFile(path.join(extensionPath, 'library-settings.js'), 'utf8'),
    ])
    if (!/<input\b[^>]*\bid="import-file"[^>]*>/u.test(html)
      || !/file\.addEventListener\("change"/u.test(imports)
      || !/element\("import-file"\)\.disabled\s*=/u.test(controls)) {
      throw new Error('Hachidori import input/handler/disabled-control contract changed')
    }
    return { fileSelector: '#import-file', controlSelector: '#import-file' }
  }
  const [html, controller, dictionarySettings] = await Promise.all([
    readFile(path.join(extensionPath, 'templates-modals.html'), 'utf8'),
    readFile(path.join(extensionPath, 'js/pages/settings/dictionary-import-controller.js'), 'utf8'),
    readFile(path.join(extensionPath, 'js/pages/settings/dictionary-controller.js'), 'utf8'),
  ])
  const button = html.match(/<button\b[^>]*\bid="dictionary-import-button"[^>]*>/u)?.[0] ?? ''
  if (!/<input\b[^>]*\bid="dictionary-import-file-input"[^>]*>/u.test(html)
    || !button.includes('dictionary-database-mutating-input')
    || !/this\._importFileInput\.addEventListener\('change'/u.test(controller)
    || !/querySelectorAll\('\.dictionary-database-mutating-input'\)/u.test(controller)
    || !/node\.disabled\s*=\s*value/u.test(controller)) {
    throw new Error(`${project.id}: import file/handler/button-disabled contract changed`)
  }
  if (project.id === 'manabitan') {
    const backend = await readFile(path.join(extensionPath, 'js/background/backend.js'), 'utf8')
    if (!/\.application\.api\.getDictionaryCounts\(/u.test(dictionarySettings)
      || !/\['getDictionaryCounts',\s+this\._onApiGetDictionaryCounts\.bind\(this\)\]/u.test(backend)) {
      throw new Error('manabitan: settings background row count contract changed')
    }
  } else {
    const worker = await readFile(path.join(extensionPath, 'js/dictionary/dictionary-worker.js'), 'utf8')
    if (!/new DictionaryWorker\(\)\.getDictionaryCounts\(/u.test(dictionarySettings)
      || !/export class DictionaryWorker\b/u.test(worker)
      || !/getDictionaryCounts\(dictionaryNames, getTotal\)/u.test(worker)) {
      throw new Error(`${project.id}: settings dictionary-worker row count contract changed`)
    }
  }
  return { fileSelector: '#dictionary-import-file-input', controlSelector: '#dictionary-import-button' }
}

async function exists(file) {
  try {
    await access(file)
    return true
  } catch { return false }
}

/** Restore one build-generated tracked file without accepting edited source. */
export async function withGeneratedFileRestored(file, operation) {
  let original
  try {
    original = await readFile(file)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  try {
    return await operation()
  } finally {
    if (original === undefined) await rm(file, { force: true })
    else await writeFile(file, original)
  }
}

export function normalizeSource(project) {
  const revision = project.revision ?? project.commit
  if (!/^[a-z0-9][a-z0-9-]*$/.test(project.id)) throw new Error('Invalid project id')
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error(`${project.id}: source revision must be a full commit SHA`)
  const repository = project.repository.replace(/\.git$/, '').replace(/\/$/, '')
  if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error(`${project.id}: repository must be an HTTPS GitHub repository URL`)
  }
  return { revision, repository }
}

export function browserBuildTarget(browser = 'chromium') {
  if (!['chromium', 'firefox'].includes(browser)) throw new Error('Browser must be chromium or firefox')
  return browser === 'firefox' ? 'firefox' : 'chrome'
}

/** Source is shared; packages and their provenance are isolated by browser. */
export function preparationPaths(project, cacheRoot, { browser = 'chromium' } = {}) {
  const target = browserBuildTarget(browser)
  const { revision, repository } = normalizeSource(project)
  return {
    browser, target, revision, repository,
    source: path.resolve(cacheRoot, 'sources', `${project.id}-${revision}`),
    extensionPath: path.resolve(cacheRoot, 'extensions', `${project.id}-${revision}-${browser}`),
    marker: path.resolve(cacheRoot, 'prepared', `${project.id}-${revision}-${browser}.json`),
  }
}

/** Read the production manifest and assets instead of inferring the loaded target. */
export async function inspectPreparedExtension(project, extensionPath, { browser = 'chromium' } = {}) {
  browserBuildTarget(browser)
  const manifest = JSON.parse(await readFile(path.join(extensionPath, 'manifest.json'), 'utf8'))
  if (manifest.manifest_version !== 3 || typeof manifest.version !== 'string' || !manifest.version) {
    throw new Error(`${project.id}: expected an MV3 production extension with a version`)
  }
  const metadata = { version: manifest.version }
  if (browser === 'firefox') {
    const gecko = manifest.browser_specific_settings?.gecko ?? manifest.applications?.gecko
    if (typeof gecko?.id !== 'string' || !gecko.id.trim() || gecko.id !== gecko.id.trim()
      || /[\s\u0000-\u001f]/u.test(gecko.id) || gecko.id.length > 255) {
      throw new Error(`${project.id}: Firefox production manifest is missing a valid Gecko add-on ID`)
    }
    if (typeof gecko.strict_min_version !== 'string' || !/^\d+(?:\.\d+){1,3}$/u.test(gecko.strict_min_version)) {
      throw new Error(`${project.id}: Firefox production manifest is missing its minimum browser version`)
    }
    if (manifest.background?.page !== 'background.html' || manifest.background.service_worker
      || manifest.permissions?.includes('offscreen') || !await exists(path.join(extensionPath, 'background.html'))) {
      throw new Error(`${project.id}: expected the upstream Firefox background-page package`)
    }
    metadata.geckoAddonId = gecko.id
    metadata.minimumBrowserVersion = gecko.strict_min_version
  } else if (typeof manifest.background?.service_worker !== 'string' || !manifest.background.service_worker
    || manifest.background.page) {
    throw new Error(`${project.id}: expected the upstream Chromium service-worker package`)
  }
  if (project.id === 'hachidori') {
    const wasm = browser === 'firefox' ? 'hoshidicts.wasm' : 'hoshidicts-threaded.wasm'
    if (!await exists(path.join(extensionPath, 'vendor', wasm))) throw new Error(`Hachidori committed ${wasm} is missing`)
  }
  if (project.id === 'owotan') {
    const wasm = browser === 'firefox' ? 'hoshidicts.wasm' : 'hoshidicts-threads.wasm'
    if (!await exists(path.join(extensionPath, 'lib', wasm))) throw new Error(`OwOtan ${wasm} build is missing`)
    if (browser === 'firefox' && await exists(path.join(extensionPath, 'lib/hoshidicts-threads.wasm'))) {
      throw new Error('OwOtan Firefox production package must exclude threaded WASM')
    }
  }
  return { ...metadata, importControls: await verifyBrowserImportContract(project, extensionPath) }
}

/** A cache hit must match the selected target, source, exact tree and manifest. */
export async function readPreparedCache(project, cacheRoot, { browser = 'chromium' } = {}) {
  const { source, extensionPath, marker, revision, repository, target } = preparationPaths(project, cacheRoot, { browser })
  if (!await exists(marker)) return null
  let cached
  try {
    cached = JSON.parse(await readFile(marker, 'utf8'))
  } catch (error) {
    if (error instanceof SyntaxError || error.code === 'ENOENT') return null
    throw error
  }
  if (cached?.prepareVersion !== PREPARE_VERSION || cached.browser !== browser || cached.revision !== revision
    || cached.repository !== repository || cached.path !== source || cached.extensionPath !== extensionPath
    || cached.installPath !== extensionPath
    || (project.id === 'hachidori'
      ? cached.build?.kind !== 'upstream-vendored' || (browser === 'firefox' ? cached.build.target !== target : cached.build.command !== null)
      : cached.build?.kind !== 'upstream-source' || cached.build.target !== target)
    || (project.id === 'owotan' && !EMSCRIPTEN_VERSION.test(cached.build?.emscripten || ''))
    || !await exists(path.join(extensionPath, 'manifest.json'))
    || cached.packageSha256 !== await hashDirectory(extensionPath)) return null
  const metadata = await inspectPreparedExtension(project, extensionPath, { browser })
  if (cached.version !== metadata.version || cached.geckoAddonId !== metadata.geckoAddonId
    || cached.minimumBrowserVersion !== metadata.minimumBrowserVersion) return null
  return { ...cached, ...metadata }
}

/** Hash the exact extension tree loaded by the browser, including generated WASM. */
export async function hashDirectory(directory) {
  const hash = createHash('sha256')
  async function visit(current, relative = '') {
    const entries = await readdir(current, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))
    for (const entry of entries) {
      const name = relative ? `${relative}/${entry.name}` : entry.name
      const absolute = path.join(current, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink in build: ${name}`)
      if (entry.isDirectory()) await visit(absolute, name)
      else if (entry.isFile()) {
        hash.update(name)
        hash.update('\0')
        hash.update(String((await stat(absolute)).size))
        hash.update('\0')
        hash.update(await readFile(absolute))
      }
    }
  }
  await visit(directory)
  return hash.digest('hex')
}

/**
 * Fetch one immutable upstream commit and build its selected production package.
 * All work is confined to cacheRoot; no user's checkout is changed.
 */
export async function prepareProject(project, cacheRoot, { browser = 'chromium' } = {}) {
  const { revision, repository, source, extensionPath, marker, target } = preparationPaths(project, cacheRoot, { browser })
  process.stderr.write(`[prepare] ${project.id} ${revision.slice(0, 12)} ${browser}\n`)
  await mkdir(path.dirname(source), { recursive: true })
  await mkdir(path.dirname(marker), { recursive: true })

  if (!await exists(path.join(source, '.git'))) {
    await mkdir(source, { recursive: true })
    await runCommand('git', ['init', '--quiet', source])
    await runCommand('git', ['remote', 'add', 'origin', `${repository}.git`], { cwd: source })
  }
  const origin = await runCommand('git', ['remote', 'get-url', 'origin'], { cwd: source, quiet: true })
  if (origin !== `${repository}.git`) throw new Error(`${project.id}: cached source has the wrong origin`)
  let head = ''
  try {
    head = await runCommand('git', ['rev-parse', 'HEAD'], { cwd: source, quiet: true })
  } catch (error) {
    if (error.fatal) throw error
  }
  if (head !== revision) {
    if (head) throw new Error(`${project.id}: cached source has an unexpected revision; remove ${source} and retry`)
    await runCommand('git', ['fetch', '--quiet', '--depth=1', 'origin', revision], { cwd: source })
    await runCommand('git', ['checkout', '--quiet', '--detach', revision], { cwd: source })
  }
  // Every tracked file must match, including tracked HTML and build scripts.
  try {
    await runCommand('git', ['diff', '--quiet', 'HEAD', '--'], { cwd: source, quiet: true })
  } catch (error) {
    if (error.fatal) throw error
    throw new Error(`${project.id}: cached source differs from its pinned revision; remove ${source} and retry`)
  }

  if (project.kind === 'native') {
    return { path: source, revision, version: revision.slice(0, 12), repository }
  }

  const cached = await readPreparedCache(project, cacheRoot, { browser })
  if (cached) return cached

  let build
  if (project.id === 'hachidori') {
    await rm(extensionPath, { recursive: true, force: true })
    await mkdir(path.dirname(extensionPath), { recursive: true })
    if (browser === 'firefox') {
      await runCommand(process.env.PYTHON || 'python3', ['scripts/build-firefox.py', '--output-dir', extensionPath], { cwd: source })
      build = { kind: 'upstream-vendored', target, command: 'python3 scripts/build-firefox.py --output-dir <prepared-extension>' }
    } else {
      await cp(path.join(source, 'extension'), extensionPath, { recursive: true, verbatimSymlinks: true })
      build = { kind: 'upstream-vendored', command: null }
    }
  } else {
    const buildEnv = npmBuildEnvironment()
    await runCommand('npm', ['ci', '--no-audit', '--no-fund'], {
      cwd: source,
      env: buildEnv,
    })
    let emscriptenVersion
    if (project.id === 'owotan') {
      let emscriptenOutput
      try {
        emscriptenOutput = await runCommand('emcc', ['--version'], { quiet: true, timeoutMs: 30_000 })
      } catch (error) {
        if (error.fatal) throw error
        throw new Error('OwOtan source builds require an activated Emscripten SDK, CMake and Ninja. Install them before running the benchmark (see README).')
      }
      emscriptenVersion = parseEmscriptenVersion(emscriptenOutput)
      await runCommand('npm', ['run', 'build:hoshidicts'], { cwd: source, env: buildEnv })
    }
    await withGeneratedFileRestored(path.join(source, 'ext/legal-npm.html'), async () => {
      await runCommand('npm', ['run', 'license-report:html'], { cwd: source, env: buildEnv })
      await runCommand('npm', ['run', 'build', '--', '--target', target, '--version', '0.0.0'], { cwd: source, env: buildEnv })
    })
    const variants = JSON.parse(await readFile(path.join(source, 'dev/data/manifest-variants.json'), 'utf8'))
    const variant = variants.variants.find(item => item.name === target)
    if (!variant?.fileName?.endsWith('.zip') || path.basename(variant.fileName) !== variant.fileName) {
      throw new Error(`${project.id}: upstream ${target} build path changed`)
    }
    await rm(extensionPath, { recursive: true, force: true })
    await mkdir(extensionPath, { recursive: true })
    await runCommand('unzip', ['-q', path.join(source, 'builds', variant.fileName), '-d', extensionPath])
    build = {
      kind: 'upstream-source',
      target,
      command: `npm ci && npm run license-report:html && npm run build -- --target ${target} --version 0.0.0`,
      node: process.version,
    }
    if (project.id === 'owotan') {
      build.engineCommand = 'npm run build:hoshidicts'
      build.emscripten = emscriptenVersion
    }
  }

  const metadata = await inspectPreparedExtension(project, extensionPath, { browser })
  const prepared = {
    prepareVersion: PREPARE_VERSION,
    browser,
    path: source,
    extensionPath,
    installPath: extensionPath,
    revision,
    repository,
    ...metadata,
    packageSha256: await hashDirectory(extensionPath),
    build,
  }
  await writeFile(marker, `${JSON.stringify(prepared, null, 2)}\n`)
  return prepared
}
