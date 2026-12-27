import { execFileSync } from 'node:child_process'

const [base, head] = process.argv.slice(2)
if (![base, head].every(sha => /^[a-f0-9]{40}$/.test(sha || ''))) throw new Error('Provide full base and head commit SHAs')
const changes = execFileSync('git', ['diff', '--name-status', '--no-renames', `${base}...${head}`, '--', 'results/'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
for (const change of changes) {
  const [status, path] = change.split('\t')
  if (path.endsWith('.json') && status !== 'A') throw new Error(`Submissions are append-only: ${path}`)
}
console.log('Existing result files are unchanged')
