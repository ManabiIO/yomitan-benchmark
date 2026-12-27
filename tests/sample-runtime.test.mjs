// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateSampleRuntime } from '../lib/sample-runtime.mjs'

const project = { id: 'yomitan', kind: 'extension' }
const chromium = { name: 'Chromium', version: '159.0.8154.6' }
const firefox = { name: 'Firefox', version: '160.0.1', automation: { driverVersion: '0.37.1', executableSha256: 'a'.repeat(64) } }

test('a sample needs its actual adapter runtime before it can enter public results', () => {
  const options = { project, browser: 'chromium', previous: { name: 'Chromium', version: 'not run' } }
  assert.equal(validateSampleRuntime(chromium, options), chromium)
  for (const runtime of [undefined, null, firefox, { ...chromium, version: 'not run' }, { ...chromium, version: '  ' }]) {
    assert.throws(() => validateSampleRuntime(runtime, options), /actual Chromium runtime/)
  }
  const native = { name: 'Native C++', version: 'Pinned compiler Release' }
  assert.equal(validateSampleRuntime(native, { project: { id: 'hoshidicts', kind: 'native' }, browser: 'firefox' }), native)
})

test('runtime drift is rejected without replacing the previous verified identity', () => {
  const previous = structuredClone(chromium)
  assert.throws(() => validateSampleRuntime({ ...chromium, version: '160.0.0.0' }, {
    project, browser: 'chromium', previous,
  }), /changed between samples/)
  assert.deepEqual(previous, chromium)
  assert.deepEqual(validateSampleRuntime(structuredClone(chromium), { project, browser: 'chromium', previous }), chromium)
})

test('Firefox projects share browser and automation identity while native identity remains independent', () => {
  const runtimes = [structuredClone(firefox), { name: 'Native C++', version: 'Compiler' }, { name: 'Firefox', version: 'not run' }]
  const options = { project, browser: 'firefox', previous: { name: 'Firefox', version: 'not run' }, runtimes }
  assert.equal(validateSampleRuntime(firefox, options), firefox)
  assert.throws(() => validateSampleRuntime({ ...firefox, automation: undefined }, options), /automation provenance/)
  assert.throws(() => validateSampleRuntime({ ...firefox, automation: { ...firefox.automation, executableSha256: 'b'.repeat(64) } }, options), /other projects/)
  assert.throws(() => validateSampleRuntime({ ...firefox, version: '160.0.2' }, options), /other projects/)
  assert.deepEqual(runtimes[0], firefox)
})
