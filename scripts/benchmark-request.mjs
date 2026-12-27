// Resolve an explicit Actions request before dictionary downloads or engine builds.
// SPDX-License-Identifier: GPL-3.0-or-later
import { maintenanceReceiptRevisions } from '../lib/manabitan-maintenance.mjs'
import { appendFile, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const datasets = JSON.parse(await readFile(new URL('../bench/datasets.json', import.meta.url), 'utf8'))
const projects = JSON.parse(await readFile(new URL('../bench/projects.json', import.meta.url), 'utf8'))
const approved = new Set([projects.find(project => project.id === 'manabitan').revision, ...maintenanceReceiptRevisions])
function checkRevision(sha) {
  if (sha && !approved.has(sha)) throw new Error('Hosted runs require a reviewed public Manabitan revision')
}
const projectSelections = new Map([['all', 'all'], ...projects.map(({ id }) => [id, id])])
for (const comparisonProjects of [['hoshidicts', 'manabitan'], ['hachidori', 'manabitan']]) {
  if (comparisonProjects.every(id => projectSelections.has(id))) {
    projectSelections.set(comparisonProjects.join('-'), comparisonProjects.join(','))
  }
}

export function resolveBenchmarkRequest({ eventName, event }) {
  let dataset = datasets[0].id
  let project = 'all'
  let iterations = 5
  let browser = 'chromium'
  let smoke = false
  let manabitanRevision = ''
  let baselineRevision = ''
  let candidateRevision = ''
  let revisionPairs = 4

  if (eventName === 'workflow_dispatch') {
    const inputs = event.inputs ?? {}
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error('Invalid benchmark inputs')
    dataset = inputs.dataset ?? dataset
    project = inputs.projects ?? project
    browser = inputs.browser === undefined ? browser : inputs.browser
    if (inputs.smoke !== undefined && ![true, false, 'true', 'false'].includes(inputs.smoke)) throw new Error('Smoke must be a boolean')
    smoke = inputs.smoke === true || inputs.smoke === 'true'
    manabitanRevision = inputs.manabitan_revision ?? ''
    if (typeof manabitanRevision !== 'string' || (manabitanRevision !== '' && !/^[a-f0-9]{40}$/.test(manabitanRevision))) {
      throw new Error('Manabitan revision must be empty or a full lowercase commit SHA')
    }
    baselineRevision = inputs.baseline_revision ?? ''
    candidateRevision = inputs.candidate_revision ?? ''
    const pairValue = inputs.revision_pairs ?? revisionPairs
    if (!['number', 'string'].includes(typeof pairValue) || !/^[1-9][0-9]*$/.test(String(pairValue))) {
      throw new Error('Revision pairs must be an integer from 2 to 6')
    }
    revisionPairs = Number(pairValue)
    if (baselineRevision || candidateRevision) {
      if (!/^[a-f0-9]{40}$/.test(baselineRevision) || !/^[a-f0-9]{40}$/.test(candidateRevision)) {
        throw new Error('Revision pair mode needs full lowercase baseline and candidate commit SHAs')
      }
      if (baselineRevision === candidateRevision) throw new Error('Revision pair baseline and candidate must differ')
      if (manabitanRevision) throw new Error('Revision pair mode cannot be combined with a single Manabitan revision')
      if (!datasets.some(lock => lock.id === dataset && lock.singleKanjiProbe)) throw new Error('Revision pairs require a locked dictionary with a lookup probe')
      if (browser !== 'chromium' || (inputs.projects !== undefined && !['all', 'manabitan'].includes(inputs.projects))) {
        throw new Error('Revision pair mode requires Chromium and the Manabitan project')
      }
      if (inputs.smoke === true || inputs.smoke === 'true') throw new Error('Revision pair mode controls its own smoke measurements')
      if (!Number.isSafeInteger(revisionPairs) || revisionPairs < 2 || revisionPairs > 6) {
        throw new Error('Revision pairs must be an integer from 2 to 6')
      }
      checkRevision(baselineRevision)
      checkRevision(candidateRevision)
      return { dataset, projects: 'manabitan', iterations: 1, browser: 'chromium', smoke: true,
        baselineRevision, candidateRevision, revisionPairs }
    }
    const value = inputs.iterations ?? iterations
    if (!['number', 'string'].includes(typeof value) || !/^[1-9][0-9]*$/.test(String(value))) {
      throw new Error('Measured iterations must be an integer from 3 to 30')
    }
    iterations = Number(value)
  } else {
    throw new Error('Imports require manual dispatch')
  }

  checkRevision(manabitanRevision)
  if (!datasets.some(item => item.id === dataset)) throw new Error(`Choose a locked dataset: ${datasets.map(item => item.id).join(', ')}`)
  const selectedProjects = projectSelections.get(project)
  if (selectedProjects === undefined) throw new Error(`Choose a project selection: ${[...projectSelections.keys()].join(', ')}`)
  if (!['chromium', 'firefox'].includes(browser)) throw new Error('Choose a browser: chromium or firefox')
  if (!Number.isSafeInteger(iterations) || iterations < 3 || iterations > 30) throw new Error('Measured iterations must be an integer from 3 to 30')
  return { dataset, projects: selectedProjects, iterations, browser, smoke,
    ...(manabitanRevision ? { manabitanRevision } : {}) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (!process.env.GITHUB_EVENT_PATH || !process.env.GITHUB_OUTPUT) throw new Error('This command requires the Actions event and output files')
    if (process.env.GITHUB_REF !== 'refs/heads/main') throw new Error('Imports require main')
    const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'))
    const request = resolveBenchmarkRequest({ eventName: process.env.GITHUB_EVENT_NAME, event })
    await appendFile(process.env.GITHUB_OUTPUT, Object.entries(request).map(([key, value]) => `${key}=${value}\n`).join(''))
    console.log(`Dataset: ${request.dataset}\nProjects: ${request.projects}\nBrowser: ${request.browser}\nMeasured pairs per project: ${request.smoke ? '1 (unpublishable smoke check)' : request.iterations}${request.revisionPairs ? `\nAlternating revision pairs: ${request.revisionPairs}` : ''}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
