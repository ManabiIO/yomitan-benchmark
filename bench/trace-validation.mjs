// SPDX-License-Identifier: GPL-3.0-or-later

// Production builds can report import phases without instrumenting termsFind.
// Never accept a missing trace in lookup mode or a mismatched trace in either.
export function validateDiagnostic({ diagnostic, traceId, sample, dataset, settleMs }) {
  const { id, expectedTitle, probeTerm } = dataset
  const first = sample.validation?.firstLookup
  if (!sample.verified || !sample.validation?.restart || !(sample.settleDurationMs >= settleMs) || first?.probe !== probeTerm) {
    throw new Error(`${id}: verification, client warm-up or first query differs from the benchmark protocol`)
  }
  if ((diagnostic === 'lookup' || first.trace != null) && first.trace?.id !== traceId) {
    throw new Error(`${id}: trace metadata did not return with the default first lookup`)
  }
  if (diagnostic === 'import' && (sample.importProfile?.status !== 'available' || sample.importProfile.title !== expectedTitle)) {
    throw new Error(`${id}: missing import phases for the selected dictionary`)
  }
}
