import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readJsonFile } from '../lib/json-file.mjs'
import { loadResults, validatePublicationFormat } from '../lib/results.mjs'
import { preparePublicEvidence } from './public-evidence.mjs'

export async function loadPublishedResults(directory, { onEvidence } = {}) {
  const runs = await loadResults(directory)
  for (const run of runs) {
    try { validatePublicationFormat(run) } catch (error) {
      throw new Error(`${run.id}.json: ${error.message}`, { cause: error })
    }
  }
  const byId = new Map(runs.map(run => [run.id, run]))
  const suffix = '.evidence.json'
  let names
  try { names = await readdir(directory) } catch (error) {
    if (error.code === 'ENOENT' && !runs.length) return runs
    throw error
  }
  if (names.some(name => name !== '.gitkeep' && !name.endsWith('.json'))) {
    throw new Error('Unexpected entry in results. Keep only result and evidence JSON files.')
  }
  const verified = new Set()
  for (const name of names.filter(name => name.endsWith(suffix)).sort()) {
    const run = byId.get(name.slice(0, -suffix.length))
    if (!run) throw new Error(`${name}: missing companion result`)
    try {
      const { value } = await readJsonFile(join(directory, name), { limit: 16 * 1024 * 1024, label: 'Evidence' })
      preparePublicEvidence(run, value, { requireProjected: true })
      onEvidence?.(run, value)
      verified.add(run.id)
    } catch (error) {
      throw new Error(`${name}: ${error.message}`, { cause: error })
    }
  }
  for (const run of runs) {
    if (!verified.has(run.id)) {
      throw new Error(`${run.id}: this run requires a verified companion evidence file`)
    }
  }
  return runs
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const runs = await loadPublishedResults(resolve(process.argv[2] || 'results'))
  console.log(`Validated ${runs.length} import run${runs.length === 1 ? '' : 's'}`)
}
