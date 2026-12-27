import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { summarize, validateRun, validatePublicationFormat } from '../lib/results.mjs'
import { readJsonFile } from '../lib/json-file.mjs'
import { verifyEvidence } from './verify-evidence.mjs'

const names = await readdir('artifacts').catch(error => {
  if (error.code === 'ENOENT') return []
  throw error
})
const resultNames = names.filter(name => name.endsWith('.json') && !name.endsWith('.evidence.json')).sort()
for (const name of names.filter(name => name.endsWith('.evidence.json'))) {
  if (!resultNames.includes(name.replace(/\.evidence\.json$/, '.json'))) {
    process.exitCode = 1
    console.error('Found evidence without its result file.')
  }
}
const clean = value => String(value).replaceAll('|', '\\|').replace(/[\r\n]/g, ' ')
const seconds = milliseconds => `${(milliseconds / 1000).toFixed(3)} s`
const range = stats => `${(stats.min / 1000).toFixed(3)}–${(stats.max / 1000).toFixed(3)} s`
console.log('# Dictionary import results\n')
let count = 0
for (const name of resultNames) {
  let run
  try {
    run = validateRun((await readJsonFile(join('artifacts', name))).value, { publication: false })
    if (name !== `${run.id}.json`) throw new Error('Result filename must match the run ID')
  } catch (error) {
    console.error(`Result check failed: ${error.message}`)
    process.exitCode = 1
    continue
  }
  count++
  console.log(`## ${clean(run.dataset.name)}\n\n${clean(run.hardware.cpu)} · ${clean(run.os.name)}\n`)
  const smoke = run.protocol.iterations < 3 || (run.schemaVersion < 3 && run.protocol.warmups < 1)
  let evidenceSummary
  if (run.schemaVersion >= 2) {
    try {
      const path = join('artifacts', `${run.id}.evidence.json`)
      const { value } = await readJsonFile(path, { limit: 16 * 1024 * 1024, label: 'Evidence' })
      evidenceSummary = verifyEvidence(run, value)
      console.log(`Evidence check passed for ${run.id}.`)
    } catch (error) {
      process.exitCode = 1
      console.error(`Evidence check failed for ${run.id}: ${error.message}`)
      console.log('**The evidence is missing or inconsistent.**\n')
    }
  }
  let publishable = evidenceSummary?.publishable === true
  if (publishable) {
    try { validatePublicationFormat(run) } catch { publishable = false }
  }
  const runtime = run.results.every(result => result.project === 'hoshidicts') ? 'Native C++ only.' : `Browser: ${run.protocol.browser === 'firefox' ? 'Firefox' : 'Chromium'}.`
  console.log(`${runtime} ${smoke ? '**Smoke check only; these timings cannot be submitted or published.**' : ''}\n`)
  console.log(run.schemaVersion >= 2
    ? `First data lookup: ${clean(run.protocol.lookupTerm)}. Both measurements use the same import; rendering is excluded.\n`
    : 'Import-only run. First data lookup was not timed.\n')
  const current = run.schemaVersion >= 3
  if (current) console.log(`Each sample used a fresh profile or database, with at least ${run.protocol.settleMs / 1000} seconds to settle before timing. No warm-up imports.\n`)
  const importHeaders = ['Import median', 'Import range']
  const combinedHeaders = ['Import + first lookup median', 'Combined range']
  const headers = current ? [...combinedHeaders, ...importHeaders] : [...importHeaders, ...combinedHeaders]
  const storageProtocol = run.schemaVersion === 4
  if (storageProtocol) headers.push('First lookup median', 'Settled storage median')
  console.log(`| Project | ${headers.join(' | ')} | Samples | Status |\n|---|${'---:|'.repeat(headers.length + 1)}---|`)
  for (const result of run.results) {
    const stats = result.status === 'ok' ? summarize(result.samples) : null
    const combined = result.status === 'ok' ? summarize(result.samples, 'importAndFirstLookupMs') : null
    const missing = result.status === 'ok' ? 'Not measured' : '—'
    const importValues = [stats ? seconds(stats.median) : '—', stats ? range(stats) : '—']
    const combinedValues = [combined ? seconds(combined.median) : missing, combined ? range(combined) : '—']
    const values = current ? [...combinedValues, ...importValues] : [...importValues, ...combinedValues]
    if (storageProtocol) {
      const lookup = stats && summarize(result.samples, 'firstLookupMs')
      const storage = stats && result.samples.every(sample => sample.storageStatus === 'measured')
        ? summarize(result.samples, 'storageBytes') : null
      values.push(lookup ? `${lookup.median.toFixed(2)} ms` : '—',
        storage ? `${(storage.median / (1024 ** 2)).toFixed(2)} MiB` : stats ? 'Unavailable' : '—')
    }
    console.log(`| ${clean(result.project)} | ${values.join(' | ')} | ${result.samples.length} | ${result.status} |`)
  }
  if (storageProtocol && publishable && run.results.length === 2 && run.results.every(result => result.status === 'ok')) {
    // verifyEvidence matched each result to its measured round and checked the execution order.
    const [left, right] = run.results
    console.log(`\n### Faster rounds out of ${run.protocol.iterations}\n`)
    console.log(`| Measurement | ${clean(left.project)} | ${clean(right.project)} | Ties |\n|---|---:|---:|---:|`)
    for (const [label, metric] of [
      ['Import + first lookup', 'importAndFirstLookupMs'],
      ['Import', 'durationMs'],
      ['First lookup', 'firstLookupMs'],
    ]) {
      let leftWins = 0, rightWins = 0
      for (const [i, sample] of left.samples.entries()) {
        const other = right.samples[i]
        if (sample[metric] < other[metric]) leftWins++
        if (sample[metric] > other[metric]) rightWins++
      }
      console.log(`| ${label} | ${leftWins} | ${rightWins} | ${left.samples.length - leftWins - rightWins} |`)
    }
  }
  if (run.schemaVersion >= 2) {
    console.log(`\nAfter extracting both files into \`artifacts/\`, check their consistency:\n\n\`\`\`sh\nnpm run verify:evidence -- artifacts/${run.id}.json artifacts/${run.id}.evidence.json\n\`\`\`\n`)
  }
  console.log(smoke && evidenceSummary
    ? '\nReview the artifact to qualify adapter correctness. Request a full benchmark run before submitting results.\n'
    : publishable
      ? `\nDownload the artifact, review \`${run.id}.json\`, then use \`npm run bench -- submit <file>\`. Deployment is separate.\n`
      : '\nThis artifact is not publishable. Review its failure evidence and complete a new run before submission.\n')
}
if (!count) console.log('No complete run file was produced. Inspect the failed setup or validation step; no timings have been published.')
