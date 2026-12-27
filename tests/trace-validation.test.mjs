// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import test from 'node:test'
import { validateDiagnostic } from '../bench/trace-validation.mjs'

const dataset = { id: 'locked', expectedTitle: 'Dictionary', probeTerm: '日本' }
function verify(diagnostic, trace, overrides = {}) {
  const sample = {
    verified: true, settleDurationMs: 5001,
    validation: { restart: true, firstLookup: { probe: '日本', trace } },
    importProfile: { status: 'available', title: 'Dictionary' }, ...overrides,
  }
  validateDiagnostic({ diagnostic, traceId: 'requested', sample, dataset, settleMs: 5000 })
}

test('lookup diagnostics require the requested trace even with a valid import profile', () => {
  verify('lookup', { id: 'requested' }, { importProfile: null })
  assert.throws(() => verify('lookup', null), /trace metadata/)
  assert.throws(() => verify('lookup', { id: 'other' }), /trace metadata/)
})

test('production import diagnostics require verified phases and reject stale lookup data', () => {
  verify('import', null)
  assert.throws(() => verify('import', { id: 'other' }), /trace metadata/)
  for (const importProfile of [null, { status: 'unavailable' }, { status: 'available', title: 'Other' }]) {
    assert.throws(() => verify('import', null, { importProfile }), /missing import phases/)
  }
  for (const overrides of [{ verified: false }, { settleDurationMs: 4999 }, { validation: { restart: false } }]) {
    assert.throws(() => verify('import', null, overrides), /verification/)
  }
})
