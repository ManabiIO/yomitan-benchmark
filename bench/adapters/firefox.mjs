// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, randomUUID } from 'node:crypto'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { closeBrowserContext } from './browser-lifecycle.mjs'
import { firefoxVersionAtLeast } from '../../lib/results.mjs'

export const FIREFOX_PREFERENCES = Object.freeze({
  'extensions.webextensions.keepStorageOnUninstall': true,
  'extensions.webextensions.keepUuidOnUninstall': true,
})

/** Explicit binaries and a local DriverService prevent Selenium Manager/Grid fallback. */
export function firefoxConfiguration({ profileDir, headless = true, env = process.env, marionettePort }) {
  for (const name of ['BENCHMARK_FIREFOX_EXECUTABLE', 'BENCHMARK_GECKODRIVER_EXECUTABLE']) {
    if (!env[name] || !isAbsolute(env[name])) throw new Error(`Firefox requires an absolute ${name} path`)
  }
  if (!Number.isSafeInteger(marionettePort) || marionettePort < 1 || marionettePort > 65535) {
    throw new Error('Firefox requires an explicit Marionette port for its in-place profile')
  }
  return {
    executablePath: env.BENCHMARK_FIREFOX_EXECUTABLE,
    driverPath: env.BENCHMARK_GECKODRIVER_EXECUTABLE,
    args: ['--profile', resolve(profileDir), '--width=1280', '--height=900', ...(headless ? ['--headless'] : [])],
    serviceArgs: ['--host', '127.0.0.1', '--marionette-port', String(marionettePort), '--allow-system-access'],
    preferences: { ...FIREFOX_PREFERENCES },
  }
}

async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

export async function waitForFirefoxProcessExit(pid, { timeoutMs = 10_000, polling = 25 } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Firefox did not provide a process ID for shutdown verification')
  const started = performance.now()
  do {
    try { process.kill(pid, 0) } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
    if (performance.now() - started >= timeoutMs) break
    await delay(polling)
  } while (true)
  throw new Error('Firefox process remained alive after shutdown')
}

function scriptResult(response) {
  if (response?.resultType === 'exception') throw new Error(response.exceptionDetails?.text || 'Firefox page script failed')
  if (response?.resultType !== 'success') throw new Error('Firefox returned an invalid script response')
  return response.result
}

/** Keep the browser event's origin and time, separately from receipt-time lifecycle labels. */
export function formatFirefoxException(entry, settingsContext) {
  const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : null
  const frames = Array.isArray(entry.stackTrace?.callFrames) ? entry.stackTrace.callFrames : []
  const details = {
    timestamp: Number.isFinite(entry.timeStamp) ? entry.timeStamp : null,
    context: entry.source?.browsingContextId ?? null,
    realm: entry.source?.realmId ?? null,
    settingsContext,
    stackTrace: frames.slice(0, 8).map(frame => ({
      url: text(frame.url, 1000), functionName: text(frame.functionName, 200),
      lineNumber: frame.lineNumber ?? null, columnNumber: frame.columnNumber ?? null,
    })),
    omittedFrames: Math.max(0, frames.length - 8),
  }
  return `${text(entry.text, 4000) || 'Firefox page exception'}; Firefox event: ${JSON.stringify(details)}`
}

/**
 * Classic WebDriver has a separate script global in Gecko. Only read the promise
 * installed on the actual page window; never install observers or call extension
 * APIs in this sandbox. JSON is produced in the page before crossing realms.
 */
export function awaitFirefoxPagePromise(key, callback) {
  const pageWindow = window.wrappedJSObject ?? window
  const promise = pageWindow[key]
  if (!promise || typeof promise.then !== 'function') {
    callback(JSON.stringify({ error: `Firefox page promise is missing: ${key}` }))
    return
  }
  promise.then(value => {
    delete pageWindow[key]
    callback(value)
  }, error => {
    delete pageWindow[key]
    callback(JSON.stringify({ error: error?.message || String(error) }))
  })
}

export function awaitFirefoxImportResult(callback) {
  const pageWindow = window.wrappedJSObject ?? window
  const promise = pageWindow.__yomitanBenchmark?.promise
  if (!promise || typeof promise.then !== 'function') {
    callback(JSON.stringify({ error: 'Import observer promise is missing' }))
    return
  }
  promise.then(value => callback(JSON.stringify({ value })),
    error => callback(JSON.stringify({ error: error?.message || String(error) })))
}

function decodeResult(value) {
  if (typeof value !== 'string') throw new Error('Firefox page result was not serialized')
  const result = JSON.parse(value)
  if (result.error) throw new Error(result.error)
  return result.value
}

/** The small page interface shared with the qualified Chromium adapter. */
export function createFirefoxPage({ driver, scripts, handle, startupTimeout = 90_000 }) {
  const page = {
    handle,
    async evaluate(fn, argument) {
      if (typeof fn !== 'function') throw new Error('Firefox evaluation requires a function')
      const key = `__yomitanBenchmarkEvaluation_${randomUUID().replaceAll('-', '')}`
      const source = `function () {
        window[${JSON.stringify(key)}] = Promise.resolve().then(() => (${fn.toString()})(${argument === undefined ? 'undefined' : JSON.stringify(argument)}))
          .then(value => JSON.stringify({ value }), error => JSON.stringify({ error: error?.message || String(error) }))
      }`
      // No sandbox: the function and its asynchronous continuation use the
      // settings page's own window, extension APIs and EventTarget prototype.
      scriptResult(await scripts.callFunctionInBrowsingContext(handle, source, false))
      return decodeResult(await driver.executeAsyncScript(awaitFirefoxPagePromise, key))
    },
    async evaluateSync(fn, argument) {
      const source = `function () {
        const value = (${fn.toString()})(${argument === undefined ? 'undefined' : JSON.stringify(argument)})
        if (value && typeof value.then === 'function') throw new Error('Startup diagnostic must be synchronous')
        return JSON.stringify({ value })
      }`
      const result = scriptResult(await scripts.callFunctionInBrowsingContext(handle, source, false))
      if (result?.type !== 'string') throw new Error('Firefox startup diagnostic did not return serialized data')
      return decodeResult(result.value)
    },
    async goto(url) { await driver.get(url) },
    async waitForFunction(fn, argument, { timeout = startupTimeout, polling = 100 } = {}) {
      const started = performance.now()
      do {
        if (await page.evaluate(fn, argument)) return
        if (performance.now() - started >= timeout) break
        await delay(polling)
      } while (true)
      throw new Error(`Firefox page readiness exceeded ${timeout / 1000}s`)
    },
    locator(selector) {
      return {
        async waitFor({ state }) {
          if (state !== 'attached') throw new Error(`Unsupported Firefox locator state: ${state}`)
          await driver.wait(() => driver.findElements({ css: selector }).then(elements => elements.length > 0), startupTimeout)
        },
        async click() { await driver.findElement({ css: selector }).click() },
        async setInputFiles(file) {
          if (typeof file !== 'string' || /[\r\n]/u.test(file)) throw new Error('Firefox imports require one file-backed archive path')
          const archive = resolve(file)
          if (!(await stat(archive)).isFile()) throw new Error('Firefox import archive is not a file')
          // Classic sendKeys supplies a real File backed by this path. Do not
          // read the archive, construct a File or replace the input in script.
          await driver.findElement({ css: selector }).sendKeys(archive)
        },
      }
    },
    async waitForImportResult() {
      // Selenium's BiDi transport has a fixed 30s response timeout. Classic
      // WebDriver can await the existing page promise with the suite's longer
      // script timeout. No polling, lookup or new main-realm task is inserted.
      return decodeResult(await driver.executeAsyncScript(awaitFirefoxImportResult))
    },
    async close() {
      await driver.switchTo().window(handle)
      await driver.close()
    },
  }
  return page
}

export async function launchFirefoxContext({ prepared, profileDir, headless, startupTimeout, scriptTimeout, onDiagnostic }) {
  if (prepared.browser !== 'firefox' || !prepared.geckoAddonId) throw new Error('Firefox needs a prepared Firefox package and Gecko add-on ID')
  const marionettePort = await freePort()
  const config = firefoxConfiguration({ profileDir, headless, marionettePort })
  await Promise.all([config.executablePath, config.driverPath].map(file => access(file, constants.X_OK)))
  const [firefox, { default: getScriptManager }, { default: getLogInspector }, packageJson, executable, driverBinary] = await Promise.all([
    import('selenium-webdriver/firefox.js'),
    import('selenium-webdriver/bidi/scriptManager.js'),
    import('selenium-webdriver/bidi/logInspector.js'),
    readFile(new URL('../../node_modules/selenium-webdriver/package.json', import.meta.url), 'utf8'),
    readFile(config.executablePath),
    readFile(config.driverPath),
  ])
  const options = new firefox.Options().setBinary(config.executablePath).addArguments(...config.args).enableBidi()
  for (const [name, value] of Object.entries(config.preferences)) options.setPreference(name, value)
  options.set('pageLoadStrategy', 'eager')
  options.set('strictFileInteractability', false)
  const service = new firefox.ServiceBuilder(config.driverPath).addArguments(...config.serviceArgs).build()
  let driver
  let driverCommand
  let closing
  let bidi
  let bidiClosing
  let firefoxPid
  const closeBidi = () => bidiClosing ??= bidi ? bidi.close() : Promise.resolve()
  const context = {
    close() {
      // Explicitly close BiDi: Firefox Driver's onQuit service hook returns
      // before Selenium's generic websocket cleanup in the pinned library.
      closing ??= Promise.resolve().then(async () => {
        const socketClosed = closeBidi()
        if (driver) await driver.quit()
        else await service.kill()
        await Promise.all([
          socketClosed,
          driverCommand?.result(),
          ...(firefoxPid ? [waitForFirefoxProcessExit(firefoxPid)] : []),
        ])
      })
      return closing
    },
    async forceClose() {
      const socketClosed = closeBidi()
      try {
        if (Number.isSafeInteger(firefoxPid) && firefoxPid > 0) process.kill(firefoxPid, 'SIGKILL')
      } catch (error) { if (error.code !== 'ESRCH') throw error }
      await service.kill()
      await Promise.all([socketClosed, driverCommand?.result(), ...(firefoxPid ? [waitForFirefoxProcessExit(firefoxPid)] : [])])
    },
  }
  const start = async () => {
    // Deliberately avoid Builder: SELENIUM_REMOTE_URL/SELENIUM_BROWSER must not
    // redirect a hardware benchmark or change its selected browser.
    driver = firefox.Driver.createSession(options, service)
    // Selenium 4.53's public kill() only sends SIGTERM and clears this field.
    // Retain the command's actual exit promise before that happens. Guard this
    // pinned transport contract so a library change cannot weaken cleanup.
    if (!service.command_ || typeof service.command_.then !== 'function') {
      throw new Error('Selenium did not expose its launched driver command for shutdown verification')
    }
    driverCommand = await service.command_
    if (typeof driverCommand?.result !== 'function') throw new Error('Selenium driver exit cannot be observed')
    await driver.getSession()
    await driver.manage().setTimeouts({ pageLoad: startupTimeout, script: scriptTimeout, implicit: 0 })
    const capabilities = await driver.getCapabilities()
    firefoxPid = capabilities.get('moz:processID')
    const version = capabilities.get('browserVersion')
    const driverVersion = capabilities.get('moz:geckodriverVersion')
    const buildId = capabilities.get('moz:buildID')
    if (capabilities.get('browserName') !== 'firefox' || !version || !driverVersion || !buildId
      || !Number.isSafeInteger(firefoxPid) || firefoxPid < 1) {
      throw new Error('Firefox did not report its browser, build and driver identity')
    }
    if (await realpath(capabilities.get('moz:profile')) !== await realpath(profileDir)) {
      throw new Error('Firefox did not use the requested profile in place')
    }
    if (!firefoxVersionAtLeast(version, prepared.minimumBrowserVersion)) {
      throw new Error(`Firefox ${version} does not meet the extension minimum ${prepared.minimumBrowserVersion}`)
    }
    context.runtime = {
      name: 'Firefox', version,
      automation: {
        library: 'selenium-webdriver', libraryVersion: JSON.parse(packageJson).version,
        driver: 'geckodriver', driverVersion,
        driverSha256: createHash('sha256').update(driverBinary).digest('hex'),
        executableSha256: createHash('sha256').update(executable).digest('hex'),
        browserBuildId: buildId,
        profileStrategy: 'in-place-temporary-addon-reinstall',
        preferences: config.preferences,
      },
    }
    bidi = await driver.getBidi()
    const addon = await driver.installWebExtension(prepared.installPath ?? prepared.extensionPath, { permanent: false })
    if (addon.id !== prepared.geckoAddonId) throw new Error(`Firefox installed a different add-on: ${addon.id}`)
    // The manifest ID is not the random moz-extension host. Query the live
    // installed policy in privileged automation context, then leave it before
    // loading settings or running any benchmark scripts.
    let host
    await driver.setContext(firefox.Context.CHROME)
    try {
      host = await driver.executeScript(id => window.WebExtensionPolicy.getByID(id)?.mozExtensionHostname, addon.id)
    } finally { await driver.setContext(firefox.Context.CONTENT) }
    if (typeof host !== 'string' || !/^[0-9a-f-]{36}$/iu.test(host)) throw new Error('Firefox did not expose the installed extension UUID')
    context.extensionOrigin = `moz-extension://${host}`
    context.browser = () => ({ version: () => version })
    context.newPage = async () => {
      await driver.switchTo().newWindow('tab')
      const handle = await driver.getWindowHandle()
      const scripts = await getScriptManager(handle, driver)
      const inspector = await getLogInspector(driver, [handle])
      await inspector.onJavascriptException(entry => onDiagnostic(formatFirefoxException(entry, handle)))
      return createFirefoxPage({ driver, scripts, handle, startupTimeout })
    }
    context.closeOtherPages = async page => {
      for (const handle of await driver.getAllWindowHandles()) {
        if (handle === page.handle) continue
        await driver.switchTo().window(handle)
        await driver.close()
      }
      await driver.switchTo().window(page.handle)
    }
    return context
  }
  let startupTimer
  try {
    return await Promise.race([
      start(),
      new Promise((_, reject) => {
        startupTimer = setTimeout(() => reject(new Error(`Firefox startup exceeded ${startupTimeout / 1000}s`)), startupTimeout)
      }),
    ])
  } catch (error) {
    await closeBrowserContext(context, { projectId: prepared.id ?? 'Firefox' })
    if (!Number.isSafeInteger(firefoxPid) || firefoxPid < 1) {
      throw Object.assign(new Error('Firefox startup failed before browser process cleanup could be verified', { cause: error }), { fatal: true })
    }
    throw error
  } finally { clearTimeout(startupTimer) }
}
