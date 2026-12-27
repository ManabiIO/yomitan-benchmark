// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installDefinitionValidator } from './definition-fingerprint.mjs'

const exec = promisify(execFile)
export const currentProtocol = 'import-first-definition-storage-v5'

export function getDatasetProbe(dataset, protocol = 'legacy') {
  if (protocol === currentProtocol) {
    const probe = dataset?.singleKanjiProbe
    if (typeof probe?.term !== 'string' || !/^\p{Unified_Ideograph}$/u.test(probe.term) || probe.term !== probe.expression) {
      throw new Error('A single kanji and identical expected expression are required')
    }
    return { term: probe.term, expression: probe.expression }
  }
  const selected = ['import-first-definition-v3', 'import-first-definition-storage-v4'].includes(protocol) ? dataset?.pairedProbe : dataset?.probe
  const canonical = selected !== undefined || dataset?.probe !== undefined
  const probe = selected ?? dataset?.probe
  const term = canonical ? probe?.term : dataset?.probeTerm
  const expression = canonical ? probe?.expression : term
  if ([term, expression].some(value => typeof value !== 'string' || !value.trim() || [...value].length > 240 || value.includes('\0'))) {
    throw new Error('Dictionary probe requires a nonempty query term and expected expression')
  }
  if (!['import-first-definition-v3', 'import-first-definition-storage-v4'].includes(protocol) && dataset.probeTerm !== undefined && dataset.probeTerm !== term) {
    throw new Error('Dictionary probeTerm conflicts with the locked query term')
  }
  return { term, expression }
}

/** Settings shared by production benchmarks and first-response traces. */
export function pairedImportOptions(dataset) {
  const probe = getDatasetProbe(dataset, currentProtocol)
  return { dataset: { ...dataset, probe, probeTerm: probe.term }, settleMs: 5000 }
}

export async function verifyArchive(path, dataset) {
  const metadata = await stat(path)
  if (!metadata.isFile() || metadata.size !== dataset.bytes) throw new Error('Dictionary archive size does not match its lock')
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  if (hash.digest('hex') !== dataset.sha256) throw new Error('Dictionary SHA-256 does not match its lock')
}

export async function prepareDataset(dataset, cacheRoot) {
  if (!/^[a-z0-9][a-z0-9-]+$/.test(dataset.id) || !/^[a-f0-9]{64}$/.test(dataset.sha256)) throw new Error('Invalid dataset lock')
  const probe = getDatasetProbe(dataset)
  const pairedProbe = getDatasetProbe(dataset, 'import-first-definition-v3')
  const expressions = new Set([probe.expression, pairedProbe.expression])
  if (dataset.singleKanjiProbe !== undefined) expressions.add(getDatasetProbe(dataset, currentProtocol).expression)
  const directory = resolve(cacheRoot, 'datasets')
  const path = resolve(directory, `${dataset.id}-${dataset.sha256.slice(0, 12)}.zip`)
  await mkdir(directory, { recursive: true })
  let exists = false
  try {
    await stat(path)
    exists = true
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!exists) {
    const temporary = `${path}.${process.pid}.download`
    try {
      const response = await fetch(dataset.sourceUrl, { signal: AbortSignal.timeout(10 * 60_000) })
      if (!response.ok || !response.body) throw new Error(`Dictionary download returned HTTP ${response.status}`)
      let bytes = 0
      const limit = new Transform({ transform(chunk, encoding, done) {
        bytes += chunk.length
        done(bytes > dataset.bytes ? new Error('Dictionary download exceeds its locked size') : null, chunk)
      } })
      await pipeline(Readable.fromWeb(response.body), limit, createWriteStream(temporary, { flags: 'wx' }))
      await verifyArchive(temporary, dataset)
      await rename(temporary, path)
    } finally { await rm(temporary, { force: true }) }
  }
  await verifyArchive(path, dataset)
  const { stdout } = await exec(process.env.PYTHON || 'python3', [fileURLToPath(new URL('./inspect-dictionary.py', import.meta.url)), path, ...expressions], { timeout: 120_000 })
  const actual = JSON.parse(stdout)
  if (actual.title !== dataset.expectedTitle || actual.revision !== dataset.revision || actual.termCount !== dataset.termCount || !actual.probeFound) {
    throw new Error('Dictionary contents do not match the locked title, revision, term count or required probe expressions')
  }
  const definitionFingerprints = await installDefinitionValidator(actual.definitionRecords, actual.imageDimensions)
  for (const expression of expressions) {
    for (const variant of ['raw', 'noMetadata', 'resolved']) {
      const fingerprint = definitionFingerprints?.[expression]?.[variant]
      if (!Number.isSafeInteger(fingerprint?.definitionCount) || fingerprint.definitionCount < 1
        || !/^[a-f0-9]{64}$/.test(fingerprint.definitionSha256 ?? '')) {
        throw new Error(`Dictionary archive has no valid ${variant} definition fingerprint for ${expression}`)
      }
    }
  }
  return {
    ...dataset, path, probe, pairedProbe, probeTerm: probe.term,
    definitionFingerprints,
  }
}

export function publicDataset(dataset) {
  return Object.fromEntries(['id', 'name', 'revision', 'sha256', 'bytes', 'termCount', 'sourceUrl'].map(key => [key, dataset[key]]))
}
