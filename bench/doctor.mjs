// SPDX-License-Identifier: GPL-3.0-or-later
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { browserBuildTarget } from './prepare.mjs'

const exec = promisify(execFile)
const projects = JSON.parse(await readFile(new URL('./projects.json', import.meta.url), 'utf8'))
const TIMEOUT_MS = 5000

async function command(file, args, options) {
  return exec(file, args, { ...options, timeout: TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true })
}

async function executableAvailable(file) {
  try {
    if (!(await stat(file)).isFile()) return false
    await access(file, constants.X_OK)
    return true
  } catch { return false }
}

function versionAtLeast(value, required) {
  const parts = value.split('.').map(Number)
  for (let index = 0; index < required.length; index++) {
    if ((parts[index] || 0) !== required[index]) return (parts[index] || 0) > required[index]
  }
  return true
}

/** Read prerequisites only. No installs, downloads, builds or browser launches. */
export async function runDoctor({
  projectIds = projects.map(project => project.id),
  browser = 'chromium',
  env = process.env,
  chromiumExecutable = env.BENCHMARK_CHROMIUM_EXECUTABLE || chromium.executablePath(),
  firefoxExecutable = env.BENCHMARK_FIREFOX_EXECUTABLE,
  geckodriverExecutable = env.BENCHMARK_GECKODRIVER_EXECUTABLE,
  nodeVersion = process.versions.node,
  platform = process.platform,
  command: run = command,
  executableAvailable: canExecute = executableAvailable,
} = {}) {
  browserBuildTarget(browser)
  if (!Array.isArray(projectIds) || !projectIds.length || new Set(projectIds).size !== projectIds.length
    || projectIds.some(id => !projects.some(project => project.id === id))) {
    throw new Error(`Choose unique project IDs: ${projects.map(project => project.id).join(', ')}`)
  }
  const selected = new Set(projectIds)
  const native = selected.has('hoshidicts')
  const wasm = selected.has('owotan')
  const sourceExtensions = ['yomitan', 'manabitan', 'owotan'].some(id => selected.has(id))
  const extensions = projects.some(project => selected.has(project.id) && project.kind === 'extension')
  const nodeMajor = Number(nodeVersion.split('.')[0])
  const validNode = /^\d+\.\d+\.\d+$/.test(nodeVersion) && (
    nodeMajor === 22 && versionAtLeast(nodeVersion, [22, 23, 4])
    || nodeMajor === 24 && versionAtLeast(nodeVersion, [24, 22, 1])
    || versionAtLeast(nodeVersion, [26, 12, 1])
  )
  const checks = [{ id: 'node', label: 'Node.js', ok: validNode, detail: validNode ? `Version ${nodeVersion}` : 'Supported Node versions: 22.23.4+ within 22.x, 24.22.1+ within 24.x, or 26.12.1+.', ...(!validNode ? { action: 'Use the pinned Node 24.22.3 release, then run npm ci --ignore-scripts.' } : {}) }]
  const specs = [
    { id: 'git', label: 'Git', file: 'git', args: ['--version'], action: 'Install Git and make git available on PATH.' },
    { id: 'python', label: 'Python 3', file: env.PYTHON || 'python3', args: ['--version'], minimum: browser === 'firefox' && selected.has('hachidori') ? [3, 9] : [3], action: browser === 'firefox' && selected.has('hachidori') ? 'Install Python 3.9 or newer for the pinned Hachidori Firefox build; set PYTHON if needed.' : 'Install Python 3; set PYTHON if its executable has another name.' },
  ]
  if (sourceExtensions) specs.push(
    { id: 'npm', label: 'npm', file: 'npm', args: ['--version'], action: 'Install npm with Node.js and make npm available on PATH.' },
    { id: 'unzip', label: 'unzip', file: 'unzip', args: ['-v'], action: 'Install unzip to extract production extension packages.' },
  )
  if (native) {
    specs.push(
      // The pinned Hoshi Glaze submodule requires 3.31, above Hoshi's own minimum.
      { id: 'cmake-native', label: 'CMake for HoshiDicts', file: env.CMAKE || 'cmake', args: ['--version'], minimum: [3, 31], action: 'Install CMake 3.31 or newer; CMAKE can select the native build executable.' },
      { id: 'cc', label: 'C compiler', file: env.CC || 'cc', args: ['--version'], action: 'Install a C compiler; set CC to its executable. Hosted runs use gcc-14.' },
      { id: 'cxx', label: 'C++ compiler', file: env.CXX || 'c++', args: ['--version'], action: 'Install a C++23 toolchain; set CXX to its executable. Hosted runs use g++-14.' },
    )
    const flags = ['CFLAGS', 'CXXFLAGS', 'LDFLAGS', 'CMAKE_TOOLCHAIN_FILE'].filter(name => name === 'CMAKE_TOOLCHAIN_FILE' ? Boolean(env[name]) : String(env[name] || '').trim())
    checks.push({ id: 'native-flags', label: 'Native build flags', ok: !flags.length, detail: flags.length ? 'Custom build flags are set.' : 'Default flags', ...(flags.length ? { action: `Unset ${flags.join(', ')} before preparing HoshiDicts.` } : {}) })
    const generator = env.CMAKE_GENERATOR || (['linux', 'darwin'].includes(platform) ? 'Unix Makefiles' : '')
    if (generator === 'Unix Makefiles') specs.push({ id: 'make', label: 'Make', file: 'make', args: ['--version'], action: 'Install make for the native CMake build.' })
    if (generator.startsWith('Ninja') && !wasm) specs.push({ id: 'ninja', label: 'Ninja', file: 'ninja', args: ['--version'], action: 'Install Ninja for the selected CMake generator.' })
  }
  if (wasm) {
    if (!native || env.CMAKE) specs.push({ id: 'cmake-wasm', label: 'CMake for OwOtan', file: 'cmake', args: ['--version'], action: 'Install CMake and make cmake available on PATH for OwOtan.' })
    specs.push(
      { id: 'ninja', label: 'Ninja', file: 'ninja', args: ['--version'], action: 'Install Ninja for the OwOtan engine build.' },
      { id: 'emcc', label: 'Emscripten', file: 'emcc', args: ['--version'], action: 'Install and activate the Emscripten SDK before including OwOtan; hosted runs use 7.0.0.' },
    )
  }
  checks.push(...await Promise.all(specs.map(async spec => {
    try {
      const output = await run(spec.file, spec.args, { env, timeout: TIMEOUT_MS })
      const text = typeof output === 'string' ? output : `${output.stdout || ''}\n${output.stderr || ''}`
      // Never print tool output: compiler banners and errors can contain local paths.
      const version = /\b\d+\.\d+(?:\.\d+)?\b/.exec(text)?.[0]
      const ok = !spec.minimum || Boolean(version && versionAtLeast(version, spec.minimum))
      return { id: spec.id, label: spec.label, ok, detail: ok ? version ? `Version ${version}` : 'Available' : `${version ? `Found ${version};` : 'Version not detected;'} ${spec.minimum.join('.')} or newer is required.`, ...(!ok ? { action: spec.action } : {}) }
    } catch (error) {
      const detail = error.code === 'ENOENT' ? 'Not found.' : error.killed || error.code === 'ETIMEDOUT' ? 'Version check timed out.' : 'Could not run the version check.'
      return { id: spec.id, label: spec.label, ok: false, detail, action: spec.action }
    }
  })))
  if (extensions && browser === 'chromium') {
    let available = false
    try { available = await canExecute(chromiumExecutable) } catch { /* No local paths in diagnostics. */ }
    const customExecutable = env.BENCHMARK_CHROMIUM_EXECUTABLE || chromiumExecutable !== chromium.executablePath()
    checks.push({ id: 'chromium', label: 'Chromium', ok: available === true, detail: available === true ? 'Executable available; startup not tested.' : 'Executable unavailable.', ...(available === true ? {} : { action: customExecutable ? 'Check the selected Chromium executable and its execute permissions.' : 'Run npx playwright install --with-deps chromium, or set BENCHMARK_CHROMIUM_EXECUTABLE.' }) })
  }
  if (extensions && browser === 'firefox') {
    for (const spec of [
      { id: 'firefox', label: 'Firefox', file: firefoxExecutable, variable: 'BENCHMARK_FIREFOX_EXECUTABLE', minimum: [selected.has('hachidori') ? 153 : 115], pattern: /(?:Mozilla\s+)?Firefox\s+(\d+\.\d+(?:\.\d+)?)/u },
      { id: 'geckodriver', label: 'geckodriver', file: geckodriverExecutable, variable: 'BENCHMARK_GECKODRIVER_EXECUTABLE', pattern: /^geckodriver\s+(\d+\.\d+\.\d+)/mu },
    ]) {
      const action = `Set ${spec.variable} to the selected ${spec.label} executable${spec.minimum ? ` (version ${spec.minimum.join('.')} or newer)` : ''}; browser and driver downloads are explicit.`
      if (typeof spec.file !== 'string' || !spec.file.trim()) {
        checks.push({ id: spec.id, label: spec.label, ok: false, detail: 'No executable selected.', action })
        continue
      }
      if (!path.isAbsolute(spec.file)) {
        checks.push({ id: spec.id, label: spec.label, ok: false, detail: 'Select an absolute executable path.', action })
        continue
      }
      try {
        if (!await canExecute(spec.file)) {
          checks.push({ id: spec.id, label: spec.label, ok: false, detail: 'Executable unavailable.', action })
          continue
        }
        const output = await run(spec.file, ['--version'], { env, timeout: TIMEOUT_MS })
        const text = typeof output === 'string' ? output : `${output.stdout || ''}\n${output.stderr || ''}`
        const version = spec.pattern.exec(text)?.[1]
        const ok = Boolean(version && (!spec.minimum || versionAtLeast(version, spec.minimum)))
        checks.push({ id: spec.id, label: spec.label, ok, detail: ok ? `Version ${version}; startup not tested.` : version ? `Found ${version}; ${spec.minimum.join('.')} or newer is required.` : 'Version not identified.', ...(!ok ? { action } : {}) })
      } catch (error) {
        const detail = error.killed || error.code === 'ETIMEDOUT' ? 'Version check timed out.' : 'Could not run the version check.'
        checks.push({ id: spec.id, label: spec.label, ok: false, detail, action })
      }
    }
  }
  const notes = ['Prerequisites only; this does not run builds or qualify benchmark results. Node 24.22.3 is the pinned runtime.']
  if (native) notes.push('Compiler presence does not establish C++23 standard-library compatibility; setup checks the actual pinned source build.')
  if (extensions) notes.push('Browser startup, extension support and shared libraries are checked during a real run, not by executable presence.')
  if (platform !== 'linux') notes.push('This operating system is not qualified. Record its actual environment when contributing a run; see roadmap.md.')
  return { ok: checks.every(check => check.ok), checks, notes }
}

export function formatDoctor(report) {
  return [
    ...report.checks.map(check => `${check.ok ? 'OK' : 'FAIL'}  ${check.label}: ${check.detail}${check.action ? ` ${check.action}` : ''}`),
    '',
    report.ok ? 'Checked prerequisites are available.' : 'Resolve the listed prerequisites before setup.',
    ...report.notes,
  ].join('\n')
}
