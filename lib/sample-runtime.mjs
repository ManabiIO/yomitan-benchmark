// SPDX-License-Identifier: GPL-3.0-or-later
import { isDeepStrictEqual } from 'node:util'

/** Reject identity drift before a sample can overwrite the public runtime. */
export function validateSampleRuntime(runtime, { project, browser, previous, runtimes = [] }) {
  const expected = project.kind === 'native' ? 'Native C++' : browser === 'firefox' ? 'Firefox' : 'Chromium'
  if (!runtime || runtime.name !== expected || typeof runtime.version !== 'string'
    || !runtime.version.trim() || runtime.version.trim() === 'not run') {
    throw new Error(`${project.id}: sample is missing its actual ${expected} runtime`)
  }
  if (previous?.version !== 'not run' && previous && !isDeepStrictEqual(runtime, previous)) {
    throw new Error(`${project.id}: runtime changed between samples`)
  }
  if (expected === 'Firefox') {
    if (!runtime.automation || typeof runtime.automation !== 'object' || Array.isArray(runtime.automation)) {
      throw new Error(`${project.id}: Firefox sample is missing automation provenance`)
    }
  }
  if (project.kind !== 'native' && runtimes.some(other => other.name === expected && other.version !== 'not run' && !isDeepStrictEqual(other, runtime))) {
    throw new Error(`${project.id}: ${expected} runtime differs from the other projects in this run`)
  }
  return runtime
}
