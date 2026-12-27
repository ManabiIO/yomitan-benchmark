// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, readdir, writeFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { publicationFixture } from './evidence-fixtures.mjs'
import { publicPair, stage } from '../scripts/stage-artifacts.mjs'

const identity = { sha: 'a'.repeat(40), runId: '42' }
function sample() {
  const { run, evidence } = publicationFixture()
  run.source.workflowUrl = 'https://github.com/ManabiIO/yomitan-benchmark/actions/runs/42'
  run.contributor = { kind: 'github-actions', name: 'GitHub Actions' }
  return { run, evidence }
}
test('projected artifacts exclude runner paths and reject wrong provenance or retained paths', () => {
  const { run, evidence } = sample()
  const [, projected] = publicPair(run, evidence, identity)
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_BUILD_PATH/)
  assert.throws(() => publicPair(run, evidence, { ...identity, runId: '11' }), /hosted run/)
  assert.throws(() => publicPair(run, evidence, { ...identity, sha: 'b'.repeat(40) }), /hosted run/)
  run.hardware.label = 'Machine /home/example/work'
  assert.throws(() => publicPair(run, evidence, identity), /Unexpected path/)
})
test('unexpected content, linked files and an existing destination cannot become artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'output-test-'))
  const input = join(root, 'in'), output = join(root, 'out')
  await mkdir(input)
  const { run, evidence } = sample()
  await writeFile(join(input, run.id + '.json'), JSON.stringify(run))
  await assert.rejects(stage(input, output, identity), /pairs/)
  const companion = run.id + '.evidence.json'
  await writeFile(join(input, companion), JSON.stringify(evidence))
  await stage(input, output, identity)
  assert.equal((await readdir(join(output, 'artifacts'))).length, 2)
  assert.doesNotMatch(await readFile(join(output, 'artifacts', companion), 'utf8'), /PRIVATE_BUILD_PATH/)
  await assert.rejects(stage(input, output, identity), /EEXIST/)
  await writeFile(join(input, 'trace.log'), 'diagnostic')
  await assert.rejects(stage(input, join(root, 'other'), identity), /pairs/)
  await symlink(input, join(root, 'linked'))
  await assert.rejects(stage(join(root, 'linked'), join(root, 'other'), identity), /directory/)
})
