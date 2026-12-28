// SPDX-License-Identifier: GPL-3.0-or-later
import { isDeepStrictEqual } from 'node:util'
import { evidenceForPublication, verifyEvidence } from './verify-evidence.mjs'

function checkStrings(value) {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      checkStrings(key)
      checkStrings(child)
    }
  } else if (typeof value === 'string' && /(?:^|[\s"'=:(])(?:\/(?!\/)|~\/|\.\.?\/|[a-z]:[\\/])|\\\\|[\r\n]|(?:github_pat_|gh[pousr]_|-----BEGIN .*PRIVATE KEY|bearer\s|https?:\/\/[^/\s]*@)/i.test(value)) {
    throw new Error('Unexpected path, credential or multiline value in public output')
  }
}

// Hosted smoke checks can be complete without qualifying for the website.
// Local submissions may contain diagnostics, but only reduced evidence may ship.
export function preparePublicEvidence(run, evidence, { hosted = false, requireProjected = false } = {}) {
  const summary = verifyEvidence(run, evidence)
  if (hosted && !summary.complete) throw new Error('Incomplete runs remain local')
  if (!hosted && !summary.publishable) throw new Error('Evidence does not qualify this run for submission')
  const projected = evidenceForPublication(evidence)
  checkStrings([run, projected])
  if (!isDeepStrictEqual(evidence, projected)) {
    if (requireProjected) throw new Error('Evidence contains local fields. Use the submit command to prepare the public companion.')
    const checked = verifyEvidence(run, projected)
    if (hosted ? !checked.complete : !checked.publishable) throw new Error('Invalid projected evidence')
  }
  return projected
}
