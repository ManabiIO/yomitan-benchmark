import assert from 'node:assert/strict'
import os from 'node:os'
import test from 'node:test'
import { describeSystem, executionOrder } from '../bench/system.mjs'

const projects = ['hoshidicts', 'yomitan', 'manabitan', 'owotan', 'hachidori']

test('execution order is reproducible, covers every project once and leaves caller input untouched', () => {
  const input = [...projects]
  const first = executionOrder(input, 20261119, 2)
  assert.deepEqual(first, executionOrder(input, 20261119, 2))
  assert.deepEqual([...first].sort(), [...projects].sort())
  assert.equal(new Set(first).size, projects.length)
  assert.deepEqual(input, projects)
  assert.notEqual(first, input)
})

test('a complete rotation gives every project every execution position exactly once', () => {
  const rounds = projects.map((_, round) => executionOrder(projects, 7331, round))
  for (let position = 0; position < projects.length; position++) {
    assert.deepEqual(rounds.map(round => round[position]).sort(), [...projects].sort())
  }
  for (let round = 0; round < projects.length; round++) {
    assert.deepEqual(executionOrder(projects, 7331, round + projects.length), rounds[round])
  }
})

test('order seeds change ordering but cannot be malformed or silently coerced', () => {
  const distinct = new Set(Array.from({ length: 16 }, (_, index) => executionOrder(projects, index + 1).join(',')))
  assert.ok(distinct.size > 1)
  for (const seed of [0, -1, 1.5, NaN, Infinity, 0x1_0000_0000, '42', undefined]) {
    assert.throws(() => executionOrder(projects, seed), /seed/i)
  }
  assert.deepEqual(executionOrder([], 1), [])
  assert.deepEqual(executionOrder(['yomitan'], 0xffffffff, 7), ['yomitan'])
})

test('hardware detection exposes useful CPU limits without collecting user or network identity', async t => {
  for (const method of ['hostname', 'userInfo', 'networkInterfaces', 'homedir']) {
    t.mock.method(os, method, () => { throw new Error(`Privacy-sensitive OS probe: ${method}`) })
  }
  t.mock.method(os, 'cpus', () => Array.from({ length: 8 }, () => ({
    model: 'Benchmark CPU', speed: 3200,
    times: { user: 123456789, nice: 0, sys: 2, idle: 999, irq: 0 }
  })))
  t.mock.method(os, 'availableParallelism', () => 4)
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3)
  t.mock.method(os, 'arch', () => 'arm64')
  t.mock.method(os, 'type', () => 'Test OS')
  t.mock.method(os, 'release', () => '1.0')

  const system = await describeSystem({ label: 'Public laptop label', storage: 'NVMe SSD', virtualization: 'physical' })
  assert.deepEqual(Object.keys(system).sort(), ['hardware', 'os'])
  assert.deepEqual(system.os, { name: 'Test OS', release: '1.0' })
  assert.equal(system.hardware.cpu, 'Benchmark CPU')
  assert.equal(system.hardware.logicalCores, 8)
  assert.ok(Number.isFinite(system.hardware.availableCores) && system.hardware.availableCores > 0 && system.hardware.availableCores <= 4)
  assert.equal(system.hardware.memoryBytes, 16 * 1024 ** 3)
  if (system.hardware.memoryLimitBytes !== undefined) {
    assert.ok(system.hardware.memoryLimitBytes > 0 && system.hardware.memoryLimitBytes < system.hardware.memoryBytes)
  }
  assert.equal(system.hardware.label, 'Public laptop label')
  assert.equal(system.hardware.storage, 'NVMe SSD')
  assert.equal(system.hardware.virtualization, 'physical')
  assert.equal(system.hardware.architecture, 'arm64')
  const allowed = new Set(['label', 'cpu', 'logicalCores', 'availableCores', 'memoryBytes', 'memoryLimitBytes', 'architecture', 'virtualization', 'storage'])
  assert.ok(Object.keys(system.hardware).every(key => allowed.has(key)))
  assert.doesNotMatch(JSON.stringify(system), /hostname|username|networkInterfaces|home(?:dir)?|serial|123456789|"times"|"speed"/i)
})

test('automatic machine labels use CPU and platform rather than hostname', async t => {
  t.mock.method(os, 'hostname', () => { throw new Error('Hostname must stay private') })
  t.mock.method(os, 'cpus', () => [{ model: 'Benchmark CPU' }])
  t.mock.method(os, 'platform', () => 'test-platform')
  const previous = process.env.GITHUB_ACTIONS
  delete process.env.GITHUB_ACTIONS
  t.after(() => {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS
    else process.env.GITHUB_ACTIONS = previous
  })
  const system = await describeSystem()
  assert.equal(system.hardware.label, 'Benchmark CPU · test-platform')
  assert.equal(system.hardware.storage, undefined)
})

test('effective hardware combines affinity, fractional quota and memory limits', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  t.mock.method(os, 'cpus', () => Array.from({ length: 8 }, () => ({ model: 'Benchmark CPU' })))
  t.mock.method(os, 'availableParallelism', () => 4)
  t.mock.method(os, 'totalmem', () => 16 * 1024 ** 3)
  const system = await describeSystem({}, {
    env: {}, exists: async () => false,
    cgroupLimits: async () => ({ cpuQuotaCores: 0.75, memoryLimitBytes: 2 * 1024 ** 3, container: true }),
  })
  assert.equal(system.hardware.logicalCores, 8)
  assert.equal(system.hardware.availableCores, 0.75)
  assert.equal(system.hardware.memoryBytes, 16 * 1024 ** 3)
  assert.equal(system.hardware.memoryLimitBytes, 2 * 1024 ** 3)
  assert.equal(system.hardware.virtualization, 'container')
  const unconstrained = await describeSystem({}, {
    env: {}, exists: async () => false,
    cgroupLimits: async () => ({ cpuQuotaCores: 64, memoryLimitBytes: 32 * 1024 ** 3, container: false }),
  })
  assert.equal(unconstrained.hardware.availableCores, 4)
  assert.equal(unconstrained.hardware.memoryLimitBytes, undefined)
  assert.equal(unconstrained.hardware.virtualization, 'unknown')
})

test('Actions ownership, container markers and explicit labels remain distinct', async t => {
  t.mock.method(os, 'platform', () => 'linux')
  t.mock.method(os, 'type', () => 'Linux')
  const dependencies = { cgroupLimits: async () => ({}), exists: async () => false }
  for (const [environment, expected] of [
    ['github-hosted', 'GitHub-hosted · Linux'],
    ['self-hosted', 'Self-hosted GitHub Actions · Linux'],
    [undefined, 'GitHub Actions · Linux'],
  ]) {
    const env = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: environment }
    const detected = await describeSystem({}, { ...dependencies, env })
    assert.equal(detected.hardware.label, expected)
    assert.equal(detected.hardware.virtualization, 'unknown')
    for (const marker of ['/.dockerenv', '/run/.containerenv']) {
      const container = await describeSystem({}, { ...dependencies, env, exists: async file => file === marker })
      assert.equal(container.hardware.virtualization, 'container')
    }
    const explicit = await describeSystem({ label: 'Public test machine', virtualization: 'virtual-machine' }, { ...dependencies, env })
    assert.equal(explicit.hardware.label, 'Public test machine')
    assert.equal(explicit.hardware.virtualization, 'virtual-machine')
  }
})

test('non-Linux detection avoids Linux paths and empty CPU lists use affinity', async t => {
  t.mock.method(os, 'platform', () => 'darwin')
  t.mock.method(os, 'cpus', () => [])
  t.mock.method(os, 'availableParallelism', () => 4)
  const forbidden = async () => { throw new Error('Must not probe Linux paths') }
  const system = await describeSystem({}, { env: {}, cgroupLimits: forbidden, exists: forbidden })
  assert.equal(system.hardware.cpu, 'Unknown CPU')
  assert.equal(system.hardware.logicalCores, 4)
  assert.equal(system.hardware.availableCores, 4)
  assert.equal(system.hardware.memoryLimitBytes, undefined)
  assert.equal(system.hardware.virtualization, 'unknown')
})
