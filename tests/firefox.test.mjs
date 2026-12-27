// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createFirefoxPage, FIREFOX_PREFERENCES, firefoxConfiguration, formatFirefoxException, waitForFirefoxProcessExit } from '../bench/adapters/firefox.mjs'
import { installDefinitionValidator } from '../bench/adapters/browser.mjs'

function transportFixture() {
  const main = createContext({ setTimeout, clearTimeout, performance })
  runInContext(`
    window = globalThis
    chrome = { runtime: { id: 'test@example.invalid' } }
    class Target {
      addEventListener(type, callback) { this.handlers ??= {}; this.handlers[type] = callback }
    }
    class Input extends Target {
      constructor(id) { super(); this.id = id }
    }
    EventTarget = Target
    HTMLInputElement = Input
  `, main)
  const sandbox = createContext({ window: { wrappedJSObject: main }, setTimeout, clearTimeout })
  const calls = []
  const scripts = {
    async callFunctionInBrowsingContext(handle, source, awaitPromise, ...rest) {
      calls.push({ command: 'bidi', handle, awaitPromise, rest })
      assert.equal(awaitPromise, false, 'Long promises must use the classic script timeout, not BiDi\'s fixed 30s limit')
      assert.deepEqual(rest, [], 'No isolated sandbox may be selected')
      try {
        const value = runInContext(`(${source})()`, main)
        return { resultType: 'success', result: typeof value === 'string' ? { type: 'string', value } : { type: 'undefined' } }
      } catch (error) { return { resultType: 'exception', exceptionDetails: { text: error.message } } }
    },
  }
  const driver = {
    executeAsyncScript(fn, ...args) {
      calls.push({ command: 'classic', functionName: fn.name })
      return new Promise((resolve, reject) => {
        try {
          const callback = runInContext(`(${fn.toString()})`, sandbox)
          callback(...args, resolve)
        } catch (error) { reject(error) }
      })
    },
    async get(url) {
      calls.push({ command: 'navigate', url })
    },
    findElement(locator) {
      calls.push({ command: 'find', locator })
      return {
        async sendKeys(path) { calls.push({ command: 'sendKeys', path }) },
        async click() { calls.push({ command: 'click' }) },
      }
    },
  }
  return { page: createFirefoxPage({ driver, scripts, handle: 'settings-tab' }), main, sandbox, calls, driver }
}

test('Firefox requires explicit binaries and an in-place profile independent of Selenium overrides', () => {
  const env = {
    BENCHMARK_FIREFOX_EXECUTABLE: '/opt/firefox/firefox',
    BENCHMARK_GECKODRIVER_EXECUTABLE: '/opt/geckodriver',
    SELENIUM_REMOTE_URL: 'https://wrong-machine.invalid', SELENIUM_BROWSER: 'chrome',
  }
  const config = firefoxConfiguration({ profileDir: '/tmp/profile with spaces', env, marionettePort: 43210 })
  assert.equal(config.executablePath, env.BENCHMARK_FIREFOX_EXECUTABLE)
  assert.equal(config.driverPath, env.BENCHMARK_GECKODRIVER_EXECUTABLE)
  assert.deepEqual(config.args.slice(0, 2), ['--profile', '/tmp/profile with spaces'])
  assert.ok(config.args.includes('--headless'))
  assert.ok(config.args.every(value => typeof value === 'string'))
  assert.deepEqual(config.serviceArgs, ['--host', '127.0.0.1', '--marionette-port', '43210', '--allow-system-access'])
  assert.deepEqual(config.preferences, {
    'extensions.webextensions.keepStorageOnUninstall': true,
    'extensions.webextensions.keepUuidOnUninstall': true,
  })
  assert.deepEqual(config.preferences, FIREFOX_PREFERENCES)
  assert.ok(!JSON.stringify(config).includes('wrong-machine'))
  assert.equal(firefoxConfiguration({ profileDir: '/tmp/p', env, headless: false, marionettePort: 1 }).args.includes('--headless'), false)
  for (const name of ['BENCHMARK_FIREFOX_EXECUTABLE', 'BENCHMARK_GECKODRIVER_EXECUTABLE']) {
    for (const value of [undefined, '', 'relative-binary']) {
      assert.throws(() => firefoxConfiguration({ profileDir: '/tmp/p', env: { ...env, [name]: value }, marionettePort: 1 }), new RegExp(name))
    }
  }
  for (const port of [undefined, 0, -1, 65536, 1.2]) {
    assert.throws(() => firefoxConfiguration({ profileDir: '/tmp/p', env, marionettePort: port }), /Marionette port/)
  }
})

test('Firefox evaluation and asynchronous extension APIs execute in the settings main realm', async () => {
  const { page, main, sandbox, calls } = transportFixture()
  const result = await page.evaluate(async value => {
    await new Promise(resolve => setTimeout(resolve, 5))
    window.example = value
    return { sameWindow: globalThis === window, extension: chrome.runtime.id, value }
  }, { term: '日本', nested: [1, false, null] })
  assert.deepEqual(result, { sameWindow: true, extension: 'test@example.invalid', value: { term: '日本', nested: [1, false, null] } })
  assert.equal(main.example.term, '日本')
  assert.equal(sandbox.example, undefined)
  assert.deepEqual(calls.map(call => call.command), ['bidi', 'classic'])
  assert.equal(Object.keys(main).some(key => key.startsWith('__yomitanBenchmarkEvaluation_')), false)
  await assert.rejects(page.evaluate(async () => { throw new Error('Actual page failure') }), /Actual page failure/)
  assert.equal(Object.keys(main).some(key => key.startsWith('__yomitanBenchmarkEvaluation_')), false)
  await page.evaluate(installDefinitionValidator)
  assert.equal(typeof main.__yomitanBenchmarkDefinitionEvidence, 'function')
})

test('Firefox awaits the already-armed import observer without BiDi polling or another page evaluation', async () => {
  const { page, main, calls } = transportFixture()
  let finish
  main.__yomitanBenchmark = { promise: new Promise(resolve => { finish = resolve }) }
  const result = page.waitForImportResult()
  assert.deepEqual(calls, [{ command: 'classic', functionName: 'awaitFirefoxImportResult' }])
  finish({ durationMs: 10, firstLookupMs: 2, importAndFirstLookupMs: 12 })
  assert.deepEqual(await result, { durationMs: 10, firstLookupMs: 2, importAndFirstLookupMs: 12 })
  assert.equal(calls.length, 1)
  delete main.__yomitanBenchmark
  await assert.rejects(page.waitForImportResult(), /Import observer promise is missing/)
})

test('Firefox imports pass the real archive path to classic sendKeys without reading it into a page File', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'firefox-upload-'))
  try {
    const file = join(directory, 'dictionary 日本.zip')
    await writeFile(file, 'test file input contract')
    const { page, calls } = transportFixture()
    await page.locator('#dictionary-import-file-input').setInputFiles(file)
    assert.deepEqual(calls, [
      { command: 'find', locator: { css: '#dictionary-import-file-input' } },
      { command: 'sendKeys', path: resolve(file) },
    ])
    await assert.rejects(page.locator('#file').setInputFiles([file]), /one file-backed archive path/)
    await assert.rejects(page.locator('#file').setInputFiles(`${file}\nanother.zip`), /one file-backed archive path/)
    await assert.rejects(page.locator('#file').setInputFiles(directory), /archive is not a file/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('Firefox startup diagnostics remain available without waiting for the classic command channel', async () => {
  const { page, calls, driver } = transportFixture()
  driver.executeAsyncScript = () => assert.fail('Startup diagnostics must not queue behind classic navigation')
  assert.deepEqual(await page.evaluateSync(() => ({ extensionId: chrome.runtime.id, sameWindow: globalThis === window })), {
    extensionId: 'test@example.invalid', sameWindow: true,
  })
  assert.deepEqual(calls.map(call => call.command), ['bidi'])
  await assert.rejects(page.evaluateSync(async () => 1), /must be synchronous/)
  assert.equal(page.addInitScript, undefined, 'Firefox extension pages do not support automatic BiDi preloads')
})

test('Firefox exception diagnostics preserve the browser event source, timestamp and bounded stack', async () => {
  const { JavascriptLogEntry } = await import('selenium-webdriver/bidi/logEntries.js')
  const frame = { url: 'moz-extension://test/js/application.js', functionName: 'prepare', lineNumber: 42, columnNumber: 7 }
  const entry = new JavascriptLogEntry('error', { context: 'source-tab', realm: 'source-realm' }, 'TypeError: module loading failed', 1795237028123, 'javascript', { callFrames: Array(10).fill(frame) })
  const message = formatFirefoxException(entry, 'settings-tab')
  assert.ok(message.startsWith('TypeError: module loading failed; Firefox event: '))
  const details = JSON.parse(message.split('; Firefox event: ')[1])
  assert.equal(details.timestamp, 1795237028123, 'Receipt time must not replace the original browser timestamp')
  assert.equal(details.context, 'source-tab')
  assert.equal(details.realm, 'source-realm')
  assert.equal(details.settingsContext, 'settings-tab')
  assert.deepEqual(details.stackTrace, Array(8).fill(frame))
  assert.equal(details.omittedFrames, 2)
  const sparse = JSON.parse(formatFirefoxException({ text: '' }, 'settings-tab').split('; Firefox event: ')[1])
  assert.equal(sparse.timestamp, null)
  assert.equal(sparse.context, null)
  assert.equal(sparse.realm, null)
  assert.deepEqual(sparse.stackTrace, [])
  assert.equal(sparse.omittedFrames, 0)
})

test('Firefox shutdown verification waits for observed process exit and rejects a still-running process', { timeout: 3000 }, async () => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await once(child, 'spawn')
  try {
    await assert.rejects(waitForFirefoxProcessExit(child.pid, { timeoutMs: 5, polling: 1 }), /remained alive/)
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    await Promise.all([exited, waitForFirefoxProcessExit(child.pid, { timeoutMs: 1000, polling: 1 })])
    await assert.rejects(waitForFirefoxProcessExit(undefined), /process ID/)
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
})
