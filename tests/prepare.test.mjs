// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { browserBuildTarget, hashDirectory, inspectPreparedExtension, normalizeSource, parseEmscriptenVersion, preparationPaths, prepareProject, readPreparedCache, runCommand, verifyBrowserImportContract, withGeneratedFileRestored } from '../bench/prepare.mjs'

const project = {
  id: 'yomitan',
  repository: 'https://github.com/yomidevs/yomitan',
  revision: 'ce1b1bffa0e8819716317f3717932a7fe91e8d52',
}

test('Emscripten provenance comes from its version banner after startup notices', () => {
  const banner = 'emcc (Emscripten gcc/clang-like replacement + linker emulating GNU ld) 7.0.0 (0123456789abcdef)'
  assert.equal(parseEmscriptenVersion(banner), '7.0.0')
  assert.equal(parseEmscriptenVersion(`shared:INFO: (Emscripten: Running sanity checks)\n${banner}\nCopyright (C) 2026`), '7.0.0')
  assert.equal(parseEmscriptenVersion(`shared:INFO: (Emscripten: Running sanity checks)\r\n${banner}\r\n`), '7.0.0')
  assert.equal(parseEmscriptenVersion(banner.replace('7.0.0', '7.0.1-git')), '7.0.1-git')
  for (const output of ['', 'shared:INFO: (Emscripten: Running sanity checks)', 'clang version 23.0.0', 'Emscripten SDK 7.0.0', banner.replace('7.0.0', 'unknown')]) {
    assert.throws(() => parseEmscriptenVersion(output), /Unable to identify Emscripten version/)
  }
})

test('only immutable public GitHub source identities are accepted', () => {
  assert.deepEqual(normalizeSource(project), { repository: project.repository, revision: project.revision })
  assert.equal(normalizeSource({ ...project, repository: `${project.repository}.git` }).repository, project.repository)
  for (const revision of ['master', 'ce1b1bf', 'HEAD', `${project.revision}\n`]) {
    assert.throws(() => normalizeSource({ ...project, revision }))
  }
  for (const repository of ['http://github.com/a/b', 'https://example.com/a/b', 'https://github.com/a/b/tree/main', 'https://user:secret@github.com/a/b']) {
    assert.throws(() => normalizeSource({ ...project, repository }))
  }
  assert.throws(() => normalizeSource({ ...project, id: '../escape' }))
})

test('browser packages and markers are isolated while the immutable source remains shared', async () => {
  const chromium = preparationPaths(project, '/cache')
  const firefox = preparationPaths(project, '/cache', { browser: 'firefox' })
  assert.equal(chromium.browser, 'chromium')
  assert.equal(chromium.target, 'chrome')
  assert.equal(firefox.target, 'firefox')
  assert.equal(chromium.source, firefox.source)
  assert.notEqual(chromium.extensionPath, firefox.extensionPath)
  assert.notEqual(chromium.marker, firefox.marker)
  assert.match(chromium.extensionPath, /-chromium$/)
  assert.match(firefox.extensionPath, /-firefox$/)
  for (const browser of ['chrome', 'safari', '../firefox', '', null]) {
    assert.throws(() => browserBuildTarget(browser), /Browser must be chromium or firefox/)
    await assert.rejects(prepareProject(project, '/not-created-by-tests', { browser }), /Browser must be chromium or firefox/)
  }
})

const geckoIds = {
  yomitan: '{6b733b82-9261-47ee-a595-2dda294a4d08}',
  manabitan: '{1e12d533-8e72-4ec5-9edc-cd50e26d7d43}',
  owotan: '{6b733b82-9261-47ee-a595-2dda294a4d08}',
  hachidori: '{b39ca224-e554-498d-8d8b-b2a5ad2f7a13}',
}

async function packageFixture(directory, { id = 'yomitan', browser = 'firefox' } = {}) {
  const manifest = {
    manifest_version: 3, version: '1.0.0',
    background: browser === 'firefox' ? { page: 'background.html' } : { service_worker: 'sw.js', type: 'module' },
    permissions: browser === 'firefox' ? ['storage'] : ['storage', 'offscreen'],
    ...(browser === 'firefox' ? { browser_specific_settings: { gecko: { id: geckoIds[id], strict_min_version: id === 'hachidori' ? '153.0' : '115.0' } } } : {}),
  }
  const files = {
    'manifest.json': JSON.stringify(manifest),
    ...(browser === 'firefox' ? { 'background.html': '<script type="module" src="background.js"></script>' } : { 'sw.js': '// Production service-worker fixture' }),
    ...(id === 'hachidori' ? {
      'settings.html': '<input type="file" id="import-file">',
      'import-settings.js': 'file.addEventListener("change", importFiles)',
      'library-settings.js': 'element("import-file").disabled = busy',
      [`vendor/${browser === 'firefox' ? 'hoshidicts.wasm' : 'hoshidicts-threaded.wasm'}`]: Buffer.from([0, 97, 115, 109]),
    } : {
      'templates-modals.html': '<input type="file" id="dictionary-import-file-input"><button class="dictionary-database-mutating-input" id="dictionary-import-button">Import</button>',
      'js/pages/settings/dictionary-import-controller.js': "this._importFileInput.addEventListener('change', importFiles)\nfor (const node of document.querySelectorAll('.dictionary-database-mutating-input')) node.disabled = value",
      'js/pages/settings/dictionary-controller.js': id === 'manabitan' ? 'this._settingsController.application.api.getDictionaryCounts(names, true)' : 'new DictionaryWorker().getDictionaryCounts(names, true)',
      'js/background/backend.js': "['getDictionaryCounts', this._onApiGetDictionaryCounts.bind(this)]",
      'js/dictionary/dictionary-worker.js': 'export class DictionaryWorker { getDictionaryCounts(dictionaryNames, getTotal) {} }',
      ...(id === 'owotan' ? { [`lib/${browser === 'firefox' ? 'hoshidicts.wasm' : 'hoshidicts-threads.wasm'}`]: Buffer.from([0, 97, 115, 109]) } : {}),
    }),
  }
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(directory, name)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  return manifest
}

test('Firefox package metadata comes from each actual manifest and verifies its production assets', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yomitan-browser-packages-'))
  try {
    for (const id of Object.keys(geckoIds)) {
      for (const browser of ['chromium', 'firefox']) {
        const directory = path.join(root, `${id}-${browser}`)
        await packageFixture(directory, { id, browser })
        const metadata = await inspectPreparedExtension({ id }, directory, { browser })
        assert.equal(metadata.version, '1.0.0')
        assert.equal(metadata.geckoAddonId, browser === 'firefox' ? geckoIds[id] : undefined)
        assert.equal(metadata.minimumBrowserVersion, browser === 'firefox' ? id === 'hachidori' ? '153.0' : '115.0' : undefined)
        assert.equal(metadata.importControls.fileSelector, id === 'hachidori' ? '#import-file' : '#dictionary-import-file-input')
      }
    }
    const chromium = path.join(root, 'yomitan-chromium')
    const firefox = path.join(root, 'yomitan-firefox')
    await assert.rejects(inspectPreparedExtension({ id: 'yomitan' }, chromium, { browser: 'firefox' }), /Gecko add-on ID/)
    await assert.rejects(inspectPreparedExtension({ id: 'yomitan' }, firefox), /Chromium service-worker package/)
    const manifest = JSON.parse(await readFile(path.join(firefox, 'manifest.json'), 'utf8'))
    const setManifest = value => writeFile(path.join(firefox, 'manifest.json'), JSON.stringify(value))
    await setManifest({ ...manifest, browser_specific_settings: { gecko: { ...manifest.browser_specific_settings.gecko, id: 'bad id' } } })
    await assert.rejects(inspectPreparedExtension({ id: 'yomitan' }, firefox, { browser: 'firefox' }), /Gecko add-on ID/)
    await setManifest({ ...manifest, browser_specific_settings: { gecko: { id: geckoIds.yomitan } } })
    await assert.rejects(inspectPreparedExtension({ id: 'yomitan' }, firefox, { browser: 'firefox' }), /minimum browser version/)
    await setManifest({ ...manifest, permissions: ['offscreen'] })
    await assert.rejects(inspectPreparedExtension({ id: 'yomitan' }, firefox, { browser: 'firefox' }), /Firefox background-page package/)
    await setManifest(manifest)
    await rm(path.join(firefox, 'background.html'))
    await assert.rejects(inspectPreparedExtension({ id: 'yomitan' }, firefox, { browser: 'firefox' }), /Firefox background-page package/)
    await writeFile(path.join(root, 'owotan-firefox/lib/hoshidicts-threads.wasm'), Buffer.from([0, 97, 115, 109]))
    await assert.rejects(inspectPreparedExtension({ id: 'owotan' }, path.join(root, 'owotan-firefox'), { browser: 'firefox' }), /exclude threaded WASM/)
    await rm(path.join(root, 'hachidori-firefox/vendor/hoshidicts.wasm'))
    await assert.rejects(inspectPreparedExtension({ id: 'hachidori' }, path.join(root, 'hachidori-firefox'), { browser: 'firefox' }), /committed hoshidicts.wasm is missing/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('prepared cache hits cannot cross browser targets, source identities or modified package trees', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yomitan-prepared-cache-'))
  try {
    const prepared = new Map()
    for (const browser of ['chromium', 'firefox']) {
      const paths = preparationPaths(project, root, { browser })
      await packageFixture(paths.extensionPath, { browser })
      const metadata = await inspectPreparedExtension(project, paths.extensionPath, { browser })
      const value = {
        prepareVersion: 2, browser, path: paths.source,
        extensionPath: paths.extensionPath, installPath: paths.extensionPath,
        revision: project.revision, repository: project.repository, ...metadata,
        packageSha256: await hashDirectory(paths.extensionPath),
        build: { kind: 'upstream-source', target: paths.target },
      }
      await mkdir(path.dirname(paths.marker), { recursive: true })
      await writeFile(paths.marker, JSON.stringify(value))
      prepared.set(browser, { paths, value })
      assert.deepEqual(await readPreparedCache(project, root, { browser }), value)
    }
    const legacy = path.join(root, 'prepared', `${project.id}-${project.revision}.json`)
    await writeFile(legacy, 'legacy Chromium provenance remains unchanged\n')
    const { paths, value } = prepared.get('firefox')
    for (const change of [
      { browser: 'chromium' }, { revision: 'f'.repeat(40) }, { repository: 'https://github.com/another/project' },
      { prepareVersion: 1 }, { extensionPath: prepared.get('chromium').paths.extensionPath },
      { installPath: prepared.get('chromium').paths.extensionPath }, { build: { kind: 'upstream-source', target: 'chrome' } },
      { geckoAddonId: geckoIds.manabitan }, { minimumBrowserVersion: '114.0' }, { version: '2.0.0' },
    ]) {
      await writeFile(paths.marker, JSON.stringify({ ...value, ...change }))
      assert.equal(await readPreparedCache(project, root, { browser: 'firefox' }), null, JSON.stringify(change))
    }
    await writeFile(paths.marker, JSON.stringify(value))
    await writeFile(path.join(paths.extensionPath, 'extra.js'), 'changed package')
    assert.equal(await readPreparedCache(project, root, { browser: 'firefox' }), null)
    assert.deepEqual(await readPreparedCache(project, root), prepared.get('chromium').value)
    assert.equal(await readFile(legacy, 'utf8'), 'legacy Chromium provenance remains unchanged\n')
    await writeFile(paths.marker, '{incomplete')
    assert.equal(await readPreparedCache(project, root, { browser: 'firefox' }), null)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the loaded-package hash detects binary and filename changes, regardless of file creation order', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yomitan-package-hash-'))
  try {
    const a = path.join(root, 'a')
    const b = path.join(root, 'b')
    await mkdir(a)
    await mkdir(b)
    const files = [['manifest.json', '{"version":"1"}'], ['engine.wasm', Buffer.from([0, 97, 115, 109, 1, 0])]]
    for (const [name, bytes] of files) await writeFile(path.join(a, name), bytes)
    for (const [name, bytes] of [...files].reverse()) await writeFile(path.join(b, name), bytes)
    const initial = await hashDirectory(a)
    assert.equal(await hashDirectory(b), initial)
    await writeFile(path.join(b, 'engine.wasm'), Buffer.from([0, 97, 115, 109, 2, 0]))
    assert.notEqual(await hashDirectory(b), initial)
    await symlink(path.join(a, 'manifest.json'), path.join(b, 'outside.json'))
    await assert.rejects(hashDirectory(b), /symlink/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('generated license reports are restored after both successful and failed builds', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yomitan-generated-report-'))
  const file = path.join(root, 'legal-npm.html')
  try {
    await writeFile(file, '<p>Committed upstream licenses</p>\n')
    const value = await withGeneratedFileRestored(file, async () => {
      await writeFile(file, '<p>Regenerated build licenses</p>\n')
      return readFile(file, 'utf8')
    })
    assert.match(value, /Regenerated/)
    assert.match(await readFile(file, 'utf8'), /Committed/)
    await assert.rejects(withGeneratedFileRestored(file, async () => {
      await writeFile(file, 'Partially written output')
      throw new Error('build failed')
    }), /build failed/)
    assert.match(await readFile(file, 'utf8'), /Committed/)
    await rm(file)
    await withGeneratedFileRestored(file, () => writeFile(file, 'New untracked generated report'))
    await assert.rejects(readFile(file), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Yomitan lineage uses the disabled import button, not its hidden file input', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yomitan-import-contract-'))
  try {
    await mkdir(path.join(root, 'js/pages/settings'), { recursive: true })
    await mkdir(path.join(root, 'js/dictionary'), { recursive: true })
    await mkdir(path.join(root, 'js/background'), { recursive: true })
    // Exact relevant markup/registration from the pinned Yomitan source.
    await writeFile(path.join(root, 'templates-modals.html'), `
      <div hidden><input type="file" id="dictionary-import-file-input" accept=".zip,application/zip" multiple></div>
      <button type="button" class="low-emphasis dictionary-database-mutating-input" id="dictionary-import-button">Import</button>
    `)
    const controller = path.join(root, 'js/pages/settings/dictionary-import-controller.js')
    await writeFile(controller, `
      this._importFileInput.addEventListener('change', this._onImportFileChange.bind(this), false)
      for (const node of document.querySelectorAll('.dictionary-database-mutating-input')) {
        node.disabled = value
      }
    `)
    const worker = path.join(root, 'js/dictionary/dictionary-worker.js')
    await writeFile(worker, `
      export class DictionaryWorker {
        getDictionaryCounts(dictionaryNames, getTotal) {
          return this._invoke('getDictionaryCounts', {dictionaryNames, getTotal}, [], null, null)
        }
      }
    `)
    const settings = path.join(root, 'js/pages/settings/dictionary-controller.js')
    const backend = path.join(root, 'js/background/backend.js')
    await writeFile(backend, "['getDictionaryCounts', this._onApiGetDictionaryCounts.bind(this)]")
    for (const id of ['yomitan', 'manabitan', 'owotan']) {
      await writeFile(settings, id === 'manabitan'
        ? 'await this._settingsController.application.api.getDictionaryCounts(dictionaryTitles, true)'
        : 'await new DictionaryWorker().getDictionaryCounts(dictionaryTitles, true)')
      assert.deepEqual(await verifyBrowserImportContract({ id }, root), {
        fileSelector: '#dictionary-import-file-input', controlSelector: '#dictionary-import-button',
      })
    }
    await writeFile(worker, 'export class DictionaryWorker {}')
    await assert.rejects(verifyBrowserImportContract({ id: 'yomitan' }, root), /row count contract changed/)
    await writeFile(settings, 'await this._settingsController.application.api.getDictionaryCounts(dictionaryTitles, true)')
    await writeFile(backend, '// Runtime count handler was removed')
    await assert.rejects(verifyBrowserImportContract({ id: 'manabitan' }, root), /background row count contract changed/)
    await writeFile(controller, '// An upstream change removed the registered import handler')
    await assert.rejects(verifyBrowserImportContract({ id: 'yomitan' }, root), /contract changed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('timed-out build kills compiler descendants and is fatal to the suite', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yomitan-timeout-'))
  const heartbeat = path.join(root, 'heartbeat')
  const pidFile = path.join(root, 'compiler-pid')
  const realSetTimeout = globalThis.setTimeout
  const sleep = milliseconds => new Promise(resolve => realSetTimeout(resolve, milliseconds))
  const waitForHeartbeat = async previous => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      let current
      try { current = await readFile(heartbeat, 'utf8') } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (current && current !== previous) return current
      await sleep(10)
    }
    throw new Error('Compiler descendant did not produce a live heartbeat')
  }
  const descendant = `
    const fs = require('node:fs')
    process.on('SIGTERM', () => {})
    setInterval(() => fs.writeFileSync(process.argv[1], String(Date.now())), 10)
  `
  const parent = `
    const { spawn } = require('node:child_process')
    require('node:fs').writeFileSync(process.argv[3], String(process.pid))
    spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: 'inherit' })
    setInterval(() => {}, 1000)
  `
  // Advance only this process's timeout timers. The real child must be alive
  // before timeout, and survive SIGTERM before the grace-period SIGKILL.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let stoppedCommand
  try {
    stoppedCommand = assert.rejects(runCommand(process.execPath, ['-e', parent, descendant, heartbeat, pidFile], { timeoutMs: 300 }),
      error => error.fatal === true && /aborting the suite/.test(error.message))
    // An unexpected startup error must not become an unhandled rejection while
    // the real-process readiness check is pending.
    stoppedCommand.catch(() => {})
    const initial = await waitForHeartbeat()
    t.mock.timers.tick(300)
    await waitForHeartbeat(initial)
    t.mock.timers.tick(1000)
    await stoppedCommand
    const stopped = await readFile(heartbeat, 'utf8')
    await sleep(80)
    assert.equal(await readFile(heartbeat, 'utf8'), stopped)
  } finally {
    t.mock.timers.tick(1300)
    t.mock.timers.reset()
    await stoppedCommand?.catch(() => {})
    try { process.kill(-Number(await readFile(pidFile, 'utf8')), 'SIGKILL') } catch {}
    await rm(root, { recursive: true, force: true })
  }
})

test('CLI signals kill detached compiler groups and remove command handlers', { skip: process.platform === 'win32' }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'yomitan-signal-'))
  const heartbeat = path.join(root, 'heartbeat')
  const pidFile = path.join(root, 'compiler-pid')
  const descendant = `
    const fs = require('node:fs')
    process.on('SIGTERM', () => {})
    fs.writeFileSync(process.argv[1], String(Date.now()))
    process.stdout.write('ready')
    setInterval(() => fs.writeFileSync(process.argv[1], String(Date.now())), 10)
  `
  const compiler = `
    const { spawn } = require('node:child_process')
    require('node:fs').writeFileSync(process.argv[3], String(process.pid))
    const child = spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { stdio: ['ignore', 'pipe', 'inherit'] })
    child.stdout.once('data', () => process.kill(process.ppid, process.argv[4]))
    setInterval(() => {}, 1000)
  `
  const worker = `
    import { runCommand } from ${JSON.stringify(new URL('../bench/prepare.mjs', import.meta.url).href)}
    const before = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal))
    try {
      await runCommand(process.execPath, ['-e', ...process.argv.slice(1)], { timeoutMs: 5000 })
      throw new Error('Signal did not abort the command')
    } catch (error) {
      if (!error.fatal) throw error
      if (['SIGINT', 'SIGTERM'].some((signal, i) => process.listenerCount(signal) !== before[i])) throw new Error('Signal handler leaked')
      process.stdout.write('fatal')
    }
  `
  try {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', worker, compiler, descendant, heartbeat, pidFile, signal], { timeout: 8000 })
      assert.equal(stdout, 'fatal')
      const stopped = await readFile(heartbeat, 'utf8')
      await new Promise(resolve => setTimeout(resolve, 80))
      assert.equal(await readFile(heartbeat, 'utf8'), stopped)
    }
    const before = ['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal))
    await runCommand(process.execPath, ['-e', ''])
    assert.deepEqual(['SIGINT', 'SIGTERM'].map(signal => process.listenerCount(signal)), before)
  } finally {
    try { process.kill(-Number(await readFile(pidFile, 'utf8')), 'SIGKILL') } catch {}
    await rm(root, { recursive: true, force: true })
  }
})
