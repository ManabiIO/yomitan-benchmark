#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Explicit Linux qualification setup. Never invoked by ordinary site checks.
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'
import { runCommand } from '../bench/prepare.mjs'

const lock = JSON.parse(await readFile(new URL('../bench/firefox-runtime.json', import.meta.url), 'utf8'))

/** Verify the complete archive before any extraction or executable use. */
export async function downloadLockedArchive(artifact, destination, { fetch: get = fetch, maxBytes = 512 * 1024 ** 2 } = {}) {
  if (!/^[a-f0-9]{64}$/.test(artifact.sha256) || !artifact.url.startsWith('https://')) throw new Error('Invalid runtime archive lock')
  const response = await get(artifact.url, { signal: AbortSignal.timeout(5 * 60_000) })
  if (!response.ok || !response.body) throw new Error(`Runtime download returned HTTP ${response.status}`)
  const hash = createHash('sha256')
  let bytes = 0
  const verify = new Transform({ transform(chunk, encoding, done) {
    bytes += chunk.length
    if (bytes > maxBytes) return done(new Error('Runtime archive exceeds its download limit'))
    hash.update(chunk)
    done(null, chunk)
  } })
  let created = false
  const output = createWriteStream(destination, { flags: 'wx', mode: 0o600 })
  output.once('open', () => { created = true })
  try {
    await pipeline(Readable.fromWeb(response.body), verify, output)
    if (hash.digest('hex') !== artifact.sha256) throw new Error('Runtime archive SHA-256 differs from its lock')
    return bytes
  } catch (error) {
    if (created) await rm(destination, { force: true })
    throw error
  }
}

export async function installFirefox(directory) {
  if (process.platform !== lock.platform || process.arch !== lock.architecture) {
    throw new Error('This installer pins Linux x64 only; select explicit Firefox/geckodriver executables on other systems')
  }
  const root = resolve(directory)
  if (/[\r\n]/.test(root)) throw new Error('Runtime directory cannot contain newlines')
  await mkdir(root, { recursive: true })
  const installation = await mkdtemp(join(root, 'firefox-'))
  try {
    const firefoxArchive = join(installation, 'firefox.tar.xz')
    const driverArchive = join(installation, 'geckodriver.tar.gz')
    // Sequential setup keeps errors simple and never leaves a download running
    // after cleanup. Both archives have immutable, checked-in SHA-256 pins.
    await downloadLockedArchive(lock.firefox, firefoxArchive)
    await downloadLockedArchive(lock.geckodriver, driverArchive, { maxBytes: 32 * 1024 ** 2 })
    await runCommand('tar', ['-xf', firefoxArchive, '-C', installation])
    await runCommand('tar', ['-xf', driverArchive, '-C', installation])
    const firefoxExecutable = join(installation, 'firefox', 'firefox')
    const geckodriverExecutable = join(installation, 'geckodriver')
    const browserVersion = await runCommand(firefoxExecutable, ['--version'], { timeoutMs: 10_000 })
    const driverVersion = await runCommand(geckodriverExecutable, ['--version'], { timeoutMs: 10_000 })
    if (!browserVersion.includes(`Firefox ${lock.firefox.version}`) || !driverVersion.startsWith(`geckodriver ${lock.geckodriver.version} `)) {
      throw new Error('Extracted runtime versions differ from the archive pins')
    }
    await writeFile(join(installation, 'runtime-lock.json'), `${JSON.stringify(lock, null, 2)}\n`, { flag: 'wx' })
    await rm(firefoxArchive)
    await rm(driverArchive)
    return { firefoxExecutable, geckodriverExecutable }
  } catch (error) {
    await rm(installation, { recursive: true, force: true })
    throw error
  }
}

async function main(args) {
  if (args.length !== 1) throw new Error('Usage: node scripts/install-firefox.mjs <runtime-directory>')
  const runtime = await installFirefox(args[0])
  const entries = {
    BENCHMARK_FIREFOX_EXECUTABLE: runtime.firefoxExecutable,
    BENCHMARK_GECKODRIVER_EXECUTABLE: runtime.geckodriverExecutable,
  }
  if (process.env.GITHUB_ENV) await appendFile(process.env.GITHUB_ENV, Object.entries(entries).map(([key, value]) => `${key}=${value}\n`).join(''))
  console.log(`Prepared Firefox ${lock.firefox.version} and geckodriver ${lock.geckodriver.version} from verified archive pins.`)
  if (!process.env.GITHUB_ENV) console.log(JSON.stringify(entries, null, 2))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
