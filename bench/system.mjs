// SPDX-License-Identifier: GPL-3.0-or-later
import os from 'node:os'
import { access } from 'node:fs/promises'
import { readCgroupLimits } from './cgroup.mjs'

export async function describeSystem({ label, storage, virtualization } = {}, {
  env = process.env,
  cgroupLimits = readCgroupLimits,
  exists = file => access(file).then(() => true, () => false),
} = {}) {
  const cpus = os.cpus()
  const affinityCores = os.availableParallelism()
  const logicalCores = cpus.length || affinityCores
  const memoryBytes = os.totalmem()
  const platform = os.platform()
  let availableCores = Math.min(logicalCores, affinityCores)
  let memoryLimitBytes
  let container = false
  if (platform === 'linux') {
    const [limits, docker, podman] = await Promise.all([cgroupLimits(), exists('/.dockerenv'), exists('/run/.containerenv')])
    if (Number.isSafeInteger(limits.memoryLimitBytes) && limits.memoryLimitBytes > 0 && limits.memoryLimitBytes < memoryBytes) memoryLimitBytes = limits.memoryLimitBytes
    if (Number.isFinite(limits.cpuQuotaCores) && limits.cpuQuotaCores > 0) availableCores = Math.min(availableCores, limits.cpuQuotaCores)
    container = limits.container || docker || podman
  }
  const github = env.GITHUB_ACTIONS === 'true'
  const hosted = github && env.RUNNER_ENVIRONMENT === 'github-hosted'
  const runner = hosted ? 'GitHub-hosted' : github && env.RUNNER_ENVIRONMENT === 'self-hosted' ? 'Self-hosted GitHub Actions' : 'GitHub Actions'
  // Runner ownership does not prove its topology. The hosted benchmark
  // workflow explicitly declares its VM; local/custom runners can do likewise.
  const detectedVirtualization = container ? 'container' : 'unknown'
  const hardware = {
    label: label || (github ? `${runner} · ${os.type()}` : `${cpus[0]?.model || 'Unknown CPU'} · ${platform}`),
    cpu: cpus[0]?.model || 'Unknown CPU',
    logicalCores,
    availableCores,
    memoryBytes,
    ...(memoryLimitBytes ? { memoryLimitBytes } : {}),
    architecture: os.arch(),
    virtualization: virtualization || detectedVirtualization,
    ...(storage ? { storage } : {}),
  }
  return { hardware, os: { name: os.type(), release: os.release() } }
}

/** Seeded shuffle followed by a rotation each round balances execution positions. */
export function executionOrder(ids, seed, round = 0) {
  if (!Number.isSafeInteger(seed) || seed < 1 || seed > 0xffffffff) throw new Error('Invalid order seed')
  let state = seed >>> 0
  const random = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x1_0000_0000
  }
  const order = [...ids]
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const value = order[i]
    order[i] = order[j]
    order[j] = value
  }
  if (!order.length) return []
  const offset = round % order.length
  return [...order.slice(offset), ...order.slice(0, offset)]
}
