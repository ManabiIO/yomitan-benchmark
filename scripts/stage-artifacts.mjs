// SPDX-License-Identifier: GPL-3.0-or-later
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJsonFile } from '../lib/json-file.mjs'
import { validatePublicationFormat } from '../lib/results.mjs'
import { preparePublicEvidence } from './public-evidence.mjs'

export function publicPair(run, evidence, { sha, runId }) {
  validatePublicationFormat(run)
  const url = 'https://github.com/ManabiIO/yomitan-benchmark/actions/runs/' + runId
  if (run.source.suiteCommit !== sha || run.source.workflowUrl !== url || run.contributor.kind !== 'github-actions') {
    throw new Error('Result does not belong to this hosted run')
  }
  return [run, preparePublicEvidence(run, evidence, { hosted: true })]
}

export async function stage(input, destination, identity) {
  if (!(await lstat(input)).isDirectory()) throw new Error('Expected an artifact directory')
  // The CLI retires each completed checkpoint but keeps the directory for
  // subsequent runs. An interrupted checkpoint must still block staging.
  const entries = await readdir(input, { withFileTypes: true })
  const checkpoints = entries.find(entry => entry.name === 'checkpoints')
  if (checkpoints && (!checkpoints.isDirectory() || (await readdir(join(input, checkpoints.name))).length)) {
    throw new Error('Expected an empty checkpoint directory')
  }
  const names = entries.filter(entry => entry !== checkpoints).map(entry => entry.name)
  const files = names.filter(name => name.endsWith('.json') && !name.endsWith('.evidence.json'))
  if (!files.length || names.length !== 2 * files.length) throw new Error('Expected only result and evidence pairs')
  const pairs = []
  for (const name of files) {
    const run = (await readJsonFile(join(input, name))).value
    if (name !== run.id + '.json') throw new Error('Result filename mismatch')
    const companion = run.id + '.evidence.json'
    const evidence = (await readJsonFile(join(input, companion), { limit: 16 * 1024 * 1024, label: 'Evidence' })).value
    const [, projected] = publicPair(run, evidence, identity)
    pairs.push([name, run], [companion, projected])
  }
  await mkdir(destination)
  const output = join(destination, 'artifacts')
  await mkdir(output)
  for (const [name, data] of pairs) await writeFile(join(output, name), JSON.stringify(data) + '\n', { flag: 'wx' })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await stage('artifacts', join(process.env.RUNNER_TEMP, 'public-benchmark'),
      { sha: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID })
  } catch {
    console.error('Unable to produce verified public benchmark artifacts.')
    process.exitCode = 1
  }
}
