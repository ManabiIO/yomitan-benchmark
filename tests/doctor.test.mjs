import assert from 'node:assert/strict'
import test from 'node:test'
import { formatDoctor, runDoctor } from '../bench/doctor.mjs'

function environment(overrides = {}) {
  const calls = []
  const versions = { git: 'git version 2.47.0', python3: 'Python 3.12.3', npm: '11.0.0', unzip: 'UnZip 6.00', cmake: 'cmake version 3.31.0', cc: 'gcc 14.2.0', 'c++': 'g++ 14.2.0', make: 'GNU Make 4.3', ninja: '1.12.1', emcc: 'emcc (Emscripten) 7.0.0' }
  return {
    calls,
    options: {
      env: {}, nodeVersion: '24.22.3', platform: 'linux',
      executableAvailable: async () => true,
      command: async (file, args, options) => {
        calls.push({ file, args, options })
        if (!(file in versions)) throw Object.assign(new Error('Missing executable'), { code: 'ENOENT' })
        return { stdout: versions[file], stderr: '' }
      },
      ...overrides,
    },
  }
}

test('selected projects require only their own prerequisites and perform no setup commands', async () => {
  const hachidori = environment()
  const browser = await runDoctor({ ...hachidori.options, projectIds: ['hachidori'] })
  assert.equal(browser.ok, true)
  assert.deepEqual(browser.checks.map(check => check.id), ['node', 'git', 'python', 'chromium'])
  assert.deepEqual(hachidori.calls.map(call => call.file), ['git', 'python3'])

  const hoshi = environment({ executableAvailable: async () => { throw new Error('Native-only run must not inspect Chromium') } })
  const native = await runDoctor({ ...hoshi.options, projectIds: ['hoshidicts'] })
  assert.equal(native.ok, true)
  for (const id of ['cmake-native', 'cc', 'cxx', 'make', 'native-flags']) assert.ok(native.checks.some(check => check.id === id))
  for (const id of ['chromium', 'npm', 'unzip', 'emcc']) assert.ok(!native.checks.some(check => check.id === id))
  assert.ok(hoshi.calls.every(call => call.args.length === 1 && call.args[0] === '--version'))

  const source = environment()
  const extension = await runDoctor({ ...source.options, projectIds: ['yomitan', 'manabitan'] })
  assert.equal(extension.ok, true)
  assert.deepEqual(source.calls.map(call => call.file), ['git', 'python3', 'npm', 'unzip'])
  assert.ok(source.calls.every(call => call.options.timeout > 0 && call.options.timeout <= 5000))
})

test('OwOtan needs its activated SDK and build tools, even with a custom native CMake', async () => {
  const target = environment({ env: { CMAKE: '/private/toolchains/cmake-native' } })
  const calls = []
  const report = await runDoctor({
    ...target.options, projectIds: ['hoshidicts', 'owotan'],
    command: async (file, args, options) => {
      calls.push(file)
      if (file === '/private/toolchains/cmake-native') return { stdout: 'cmake version 3.31.1' }
      if (file === 'emcc') throw Object.assign(new Error('SDK not activated'), { code: 'ENOENT' })
      return target.options.command(file, args, options)
    },
  })
  assert.equal(report.ok, false)
  assert.equal(report.checks.find(check => check.id === 'emcc').ok, false)
  assert.equal(report.checks.find(check => check.id === 'ninja').ok, true)
  assert.ok(calls.includes('cmake'))
  assert.ok(calls.includes('/private/toolchains/cmake-native'))
  assert.doesNotMatch(JSON.stringify(report), /\/private\//)
})

test('Node, Python and transitive native CMake requirements reject incompatible versions', async () => {
  for (const [id, options] of [
    ['node', { nodeVersion: '20.19.0' }],
    ['python', { command: async () => ({ stdout: 'Python 2.7.18' }) }],
    ['cmake-native', { command: async () => ({ stdout: 'cmake version 3.30.9' }) }],
  ]) {
    const target = environment(options)
    const report = await runDoctor({ ...target.options, projectIds: ['hoshidicts'] })
    assert.equal(report.ok, false)
    assert.equal(report.checks.find(check => check.id === id).ok, false)
  }
  const compatible = environment({ nodeVersion: '22.23.4' })
  assert.equal((await runDoctor({ ...compatible.options, projectIds: ['hachidori'] })).ok, true)
})

test('configured executables are honored without exposing paths or compiler diagnostics', async () => {
  const sensitive = '/home/private-person/toolchains/compiler'
  const env = { PYTHON: sensitive, CC: sensitive, CXX: sensitive, CMAKE: sensitive, BENCHMARK_CHROMIUM_EXECUTABLE: sensitive }
  const calls = []
  const report = await runDoctor({
    ...environment().options, projectIds: ['hoshidicts', 'hachidori'], env,
    command: async (file, args, options) => {
      calls.push(file)
      assert.equal(options.env, env)
      throw Object.assign(new Error(`${sensitive}: private launch diagnostics`), { code: 'EACCES', stderr: sensitive })
    },
    executableAvailable: async file => {
      assert.equal(file, sensitive)
      throw new Error(sensitive)
    },
  })
  assert.equal(report.ok, false)
  assert.equal(calls.filter(file => file === sensitive).length, 4)
  assert.equal(report.checks.find(check => check.id === 'chromium').ok, false)
  assert.doesNotMatch(JSON.stringify(report), /private-person|toolchains|private launch/)
  assert.doesNotMatch(formatDoctor(report), /private-person|toolchains|private launch/)
})

test('failures are collected without hiding later checks and timeouts remain actionable', async () => {
  const target = environment()
  const report = await runDoctor({
    ...target.options, projectIds: ['yomitan'],
    command: async (file, args, options) => {
      if (file === 'git') throw Object.assign(new Error('timed out with private details'), { killed: true })
      if (file === 'npm') throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return target.options.command(file, args, options)
    },
  })
  assert.equal(report.ok, false)
  assert.match(report.checks.find(check => check.id === 'git').detail, /timed out/)
  assert.equal(report.checks.find(check => check.id === 'unzip').ok, true)
  assert.ok(report.checks.filter(check => !check.ok).every(check => check.action))
})

test('native flags fail preflight while an unqualified OS is a notice', async () => {
  const target = environment({ env: { CXXFLAGS: '-O3', CMAKE_TOOLCHAIN_FILE: '/private/toolchain.cmake' } })
  const report = await runDoctor({ ...target.options, projectIds: ['hoshidicts'] })
  assert.equal(report.checks.find(check => check.id === 'native-flags').ok, false)
  assert.match(formatDoctor(report), /CXXFLAGS, CMAKE_TOOLCHAIN_FILE/)
  assert.doesNotMatch(JSON.stringify(report), /-O3|private\/toolchain/)
  const otherOS = environment({ platform: 'darwin' })
  const available = await runDoctor({ ...otherOS.options, projectIds: ['hachidori'] })
  assert.equal(available.ok, true)
  assert.match(available.notes.join(' '), /not qualified/)
  assert.match(available.notes.join(' '), /not by executable presence/)
})

test('unknown or duplicate project selections fail before probing any tool', async () => {
  for (const projectIds of [[], ['unknown'], ['yomitan', 'yomitan'], 'yomitan']) {
    const target = environment()
    await assert.rejects(runDoctor({ ...target.options, projectIds }), /Choose unique project IDs/)
    assert.deepEqual(target.calls, [])
  }
})

test('the real subprocess path reports a missing configured Python executable', async () => {
  const report = await runDoctor({
    projectIds: ['hachidori'],
    env: { ...process.env, PYTHON: '/definitely-missing-benchmark-python' },
    executableAvailable: async () => true,
  })
  assert.equal(report.ok, false)
  assert.equal(report.checks.find(check => check.id === 'python').ok, false)
  assert.match(report.checks.find(check => check.id === 'python').detail, /Not found/)
  assert.doesNotMatch(formatDoctor(report), /definitely-missing/)
})

test('the Selenium Node engine range is enforced at each supported boundary', async () => {
  for (const [nodeVersion, expected] of [
    ['22.23.3', false], ['22.23.4', true], ['22.24.0', true], ['23.99.0', false],
    ['24.22.0', false], ['24.22.1', true], ['24.22.3', true], ['25.99.0', false],
    ['26.12.0', false], ['26.12.1', true], ['27.0.0', true], ['24.22.3-rc.1', false],
  ]) {
    const target = environment({ nodeVersion })
    const report = await runDoctor({ ...target.options, projectIds: ['hachidori'] })
    assert.equal(report.checks.find(check => check.id === 'node').ok, expected, nodeVersion)
  }
})

test('Firefox prerequisites require explicit absolute executables without fallback downloads or PATH discovery', async () => {
  for (const env of [{}, { BENCHMARK_FIREFOX_EXECUTABLE: 'firefox', BENCHMARK_GECKODRIVER_EXECUTABLE: 'geckodriver' }]) {
    const target = environment({ env, executableAvailable: async () => { throw new Error('Unselected binaries must not be inspected') } })
    const report = await runDoctor({ ...target.options, browser: 'firefox', projectIds: ['hachidori'] })
    assert.equal(report.ok, false)
    assert.deepEqual(report.checks.filter(check => !check.ok).map(check => check.id), ['firefox', 'geckodriver'])
    assert.deepEqual(target.calls.map(call => call.file), ['git', 'python3'])
    assert.ok(!report.checks.some(check => check.id === 'chromium'))
    assert.match(formatDoctor(report), /BENCHMARK_FIREFOX_EXECUTABLE/)
    assert.match(formatDoctor(report), /BENCHMARK_GECKODRIVER_EXECUTABLE/)
  }
  const native = environment({ executableAvailable: async () => { throw new Error('Native-only run must not inspect any browser') } })
  const report = await runDoctor({ ...native.options, browser: 'firefox', projectIds: ['hoshidicts'] })
  assert.equal(report.ok, true)
  assert.ok(!report.checks.some(check => ['firefox', 'geckodriver', 'chromium'].includes(check.id)))
})

test('Firefox version checks honor project minimums and report no executable paths or diagnostics', async () => {
  const env = { BENCHMARK_FIREFOX_EXECUTABLE: '/private/firefox', BENCHMARK_GECKODRIVER_EXECUTABLE: '/private/geckodriver' }
  for (const [projectIds, version, expected] of [
    [['hachidori'], '152.0', false], [['hachidori'], '153.0', true],
    [['yomitan'], '114.0', false], [['yomitan'], '115.0.2esr', true],
  ]) {
    const target = environment({ env })
    const executableCalls = []
    const report = await runDoctor({
      ...target.options, browser: 'firefox', projectIds,
      executableAvailable: async file => { executableCalls.push(file); return true },
      command: async (file, args, options) => {
        if (file === env.BENCHMARK_FIREFOX_EXECUTABLE) {
          assert.deepEqual(args, ['--version'])
          return { stdout: `Mozilla Firefox ${version}\n`, stderr: '/private/profile diagnostics' }
        }
        if (file === env.BENCHMARK_GECKODRIVER_EXECUTABLE) return { stdout: 'geckodriver 0.37.1 (abcdef 2026-10-08)\n' }
        return target.options.command(file, args, options)
      },
    })
    assert.equal(report.checks.find(check => check.id === 'firefox').ok, expected)
    assert.equal(report.checks.find(check => check.id === 'geckodriver').ok, true)
    assert.deepEqual(executableCalls, [env.BENCHMARK_FIREFOX_EXECUTABLE, env.BENCHMARK_GECKODRIVER_EXECUTABLE])
    assert.doesNotMatch(JSON.stringify(report), /\/private\/|diagnostics|abcdef/)
  }
  const target = environment({ env })
  const failed = await runDoctor({
    ...target.options, browser: 'firefox', projectIds: ['hachidori'],
    command: async (file, args, options) => {
      if (file === env.BENCHMARK_FIREFOX_EXECUTABLE) throw Object.assign(new Error('/private/firefox diagnostic'), { killed: true })
      if (file === env.BENCHMARK_GECKODRIVER_EXECUTABLE) return { stdout: 'An unrelated tool 99.0.0' }
      if (file === 'python3') return { stdout: 'Python 3.8.20' }
      return target.options.command(file, args, options)
    },
  })
  assert.equal(failed.checks.find(check => check.id === 'python').ok, false)
  assert.match(failed.checks.find(check => check.id === 'firefox').detail, /timed out/)
  assert.equal(failed.checks.find(check => check.id === 'geckodriver').ok, false)
  assert.doesNotMatch(formatDoctor(failed), /\/private\//)
})

test('unsupported browsers fail before any prerequisite probe', async () => {
  for (const browser of ['chrome', 'safari', '', null]) {
    const target = environment()
    await assert.rejects(runDoctor({ ...target.options, browser }), /Browser must be chromium or firefox/)
    assert.deepEqual(target.calls, [])
  }
})
