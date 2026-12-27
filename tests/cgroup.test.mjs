import assert from 'node:assert/strict'
import test from 'node:test'
import { readCgroupLimits } from '../bench/cgroup.mjs'

const GiB = 1024 ** 3
const v2Mount = '36 25 0:32 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup rw\n'

function files(entries) {
  const reads = []
  return {
    reads,
    read: async file => {
      reads.push(file)
      if (!Object.hasOwn(entries, file)) throw Object.assign(new Error('Unavailable'), { code: 'ENOENT' })
      if (entries[file] instanceof Error) throw entries[file]
      return String(entries[file])
    },
  }
}

test('nested v2 limits include stricter parents without reading sibling groups', async () => {
  const fixture = files({
    '/proc/self/cgroup': '0::/user.slice/benchmark.scope\n',
    '/proc/self/mountinfo': v2Mount,
    '/sys/fs/cgroup/cpu.max': 'max 100000\n',
    '/sys/fs/cgroup/memory.max': 'max\n',
    '/sys/fs/cgroup/user.slice/cpu.max': '150000 100000\n',
    '/sys/fs/cgroup/user.slice/memory.max': 2 * GiB,
    '/sys/fs/cgroup/user.slice/benchmark.scope/cpu.max': '200000 100000\n',
    '/sys/fs/cgroup/user.slice/benchmark.scope/memory.max': 4 * GiB,
    '/sys/fs/cgroup/other.scope/cpu.max': '10000 100000',
    '/sys/fs/cgroup/other.scope/memory.max': GiB,
  })
  assert.deepEqual(await readCgroupLimits(fixture), { cpuQuotaCores: 1.5, memoryLimitBytes: 2 * GiB, container: false })
  assert.ok(fixture.reads.every(file => !file.includes('other.scope')))
  assert.equal(new Set(fixture.reads).size, fixture.reads.length)
})

test('bind-mounted subtrees resolve escaped mount paths and stop at their root', async () => {
  const fixture = files({
    '/proc/self/cgroup': '0::/docker/private-id/worker\n',
    '/proc/self/mountinfo': '36 25 0:32 /docker/private-id /run/cgroup\\040view rw shared:2 - cgroup2 cgroup rw\n',
    '/run/cgroup view/worker/cpu.max': 'max 100000',
    '/run/cgroup view/worker/memory.max': 'max',
    '/run/cgroup view/cpu.max': '50000 100000',
    '/run/cgroup view/memory.max': GiB,
    '/run/cpu.max': '10000 100000',
    '/run/memory.max': 1024,
  })
  const result = await readCgroupLimits(fixture)
  assert.deepEqual(result, { cpuQuotaCores: 0.5, memoryLimitBytes: GiB, container: true })
  assert.ok(fixture.reads.every(file => file.startsWith('/proc/') || file.startsWith('/run/cgroup view/')))
  assert.doesNotMatch(JSON.stringify(result), /private-id|\/run\//)
})

test('v1 CPU and memory use their own mounts and preserve inherited memory limits', async () => {
  const fixture = files({
    '/proc/self/cgroup': '2:cpu,cpuacct:/batch/worker\n5:memory:/memory-jobs/worker\n',
    '/proc/self/mountinfo': [
      '30 20 0:30 / /sys/fs/cgroup/cpu,cpuacct rw - cgroup cgroup rw,cpu,cpuacct',
      '31 20 0:31 /memory-jobs /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory',
    ].join('\n'),
    '/sys/fs/cgroup/cpu,cpuacct/batch/worker/cpu.cfs_quota_us': -1,
    '/sys/fs/cgroup/cpu,cpuacct/batch/worker/cpu.cfs_period_us': 100000,
    '/sys/fs/cgroup/cpu,cpuacct/batch/cpu.cfs_quota_us': 250000,
    '/sys/fs/cgroup/cpu,cpuacct/batch/cpu.cfs_period_us': 100000,
    '/sys/fs/cgroup/memory/worker/memory.limit_in_bytes': 8 * GiB,
    '/sys/fs/cgroup/memory/worker/memory.stat': `cache 10\nhierarchical_memory_limit ${3 * GiB}\nhierarchical_memsw_limit ${6 * GiB}\n`,
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': 4 * GiB,
    '/sys/fs/cgroup/memory/memory.use_hierarchy': 1,
  })
  assert.deepEqual(await readCgroupLimits(fixture), { cpuQuotaCores: 2.5, memoryLimitBytes: 3 * GiB, container: false })
  assert.ok(!fixture.reads.some(file => file.endsWith('/memory.max') || file.endsWith('/cpu.max')))
})

test('v1 parent memory limits apply only with hierarchical accounting', async () => {
  for (const enabled of [0, 1]) {
    const fixture = files({
      '/proc/self/cgroup': '5:memory:/worker\n',
      '/proc/self/mountinfo': '31 20 0:31 / /memory rw - cgroup cgroup rw,memory',
      '/memory/worker/memory.limit_in_bytes': 4 * GiB,
      '/memory/memory.limit_in_bytes': GiB,
      '/memory/memory.use_hierarchy': enabled,
    })
    assert.equal((await readCgroupLimits(fixture)).memoryLimitBytes, (enabled ? 1 : 4) * GiB)
  }
})

test('unlimited, malformed and inaccessible controllers do not invent limits', async () => {
  for (const [cpu, memory] of [
    ['max 100000', 'max'], ['-1 100000', '9223372036854771712'],
    ['100000 0', '0'], ['100000 -1', '-1'], ['NaN 100000', 'NaN'],
    ['1e5 100000', '1e9'], ['100000 100000 trailing', '123x'],
    [new Error('Permission denied'), new Error('Permission denied')],
  ]) {
    const fixture = files({ '/proc/self/cgroup': '0::/\n', '/proc/self/mountinfo': v2Mount, '/sys/fs/cgroup/cpu.max': cpu, '/sys/fs/cgroup/memory.max': memory })
    assert.deepEqual(await readCgroupLimits(fixture), { cpuQuotaCores: undefined, memoryLimitBytes: undefined, container: false })
  }
  assert.deepEqual(await readCgroupLimits(files({})), { cpuQuotaCores: undefined, memoryLimitBytes: undefined, container: false })
})

test('root membership tolerates missing mount metadata without guessing nested paths', async () => {
  for (const member of ['/', '/nested']) {
    const fixture = files({ '/proc/self/cgroup': `0::${member}\n`, '/sys/fs/cgroup/cpu.max': '200000 100000', '/sys/fs/cgroup/memory.max': GiB })
    const result = await readCgroupLimits(fixture)
    assert.equal(result.cpuQuotaCores, member === '/' ? 2 : undefined)
    assert.equal(result.memoryLimitBytes, member === '/' ? GiB : undefined)
  }
})

test('unrelated mounts and namespace traversal cannot supply a false process limit', async () => {
  for (const member of ['/scope-other/worker', '/../outside']) {
    const fixture = files({
      '/proc/self/cgroup': `0::${member}\n`,
      '/proc/self/mountinfo': '36 25 0:32 /scope /sys/fs/cgroup rw - cgroup2 cgroup rw',
      '/sys/fs/cgroup/cpu.max': '10000 100000',
      '/sys/fs/cgroup/memory.max': 1024,
    })
    assert.deepEqual(await readCgroupLimits(fixture), { cpuQuotaCores: undefined, memoryLimitBytes: undefined, container: false })
    assert.deepEqual(fixture.reads.sort(), ['/proc/self/cgroup', '/proc/self/mountinfo'])
  }
})

test('container detection uses process membership without publishing identifiers', async () => {
  for (const name of ['/kubepods.slice/kubepods-burstable.slice/private-id', '/machine.slice/libpod-private-id.scope', '/lxc.payload/private-id', '/docker/private-id', '/ordinary.scope']) {
    const result = await readCgroupLimits(files({ '/proc/self/cgroup': `0::${name}\n` }))
    assert.equal(result.container, name !== '/ordinary.scope')
    assert.doesNotMatch(JSON.stringify(result), /private-id|scope|slice|payload/)
  }
})

test('unrelated subtree and file mounts cannot replace process limits', async () => {
  for (const covering of [
    '41 36 0:32 /unrelated /cg/scope rw - cgroup2 cgroup rw',
    '41 36 0:40 / /cg/scope rw - tmpfs tmpfs rw',
    '41 36 0:40 /fake-cpu /cg/scope/worker/cpu.max rw - tmpfs tmpfs rw\n42 36 0:40 /fake-memory /cg/scope/worker/memory.max rw - tmpfs tmpfs rw',
  ]) {
    const fixture = files({
      '/proc/self/cgroup': '0::/scope/worker\n',
      '/proc/self/mountinfo': `36 25 0:32 / /cg rw - cgroup2 cgroup rw\n${covering}\n`,
      '/cg/cpu.max': '200000 100000',
      '/cg/memory.max': 4 * GiB,
      '/cg/scope/worker/cpu.max': '25000 100000',
      '/cg/scope/worker/memory.max': GiB,
    })
    assert.deepEqual(await readCgroupLimits(fixture), { cpuQuotaCores: 2, memoryLimitBytes: 4 * GiB, container: false })
    assert.ok(!fixture.reads.includes('/cg/scope/worker/cpu.max'))
    assert.ok(!fixture.reads.includes('/cg/scope/worker/memory.max'))
  }
})

test('stacked mounts hide old descendants while valid replacement subtrees remain usable', async () => {
  const fixture = files({
    '/proc/self/cgroup': '0::/scope/worker\n',
    '/proc/self/mountinfo': [
      '36 25 0:32 / /cg rw - cgroup2 cgroup rw',
      '37 36 0:40 / /cg/worker rw - tmpfs tmpfs rw',
      '38 36 0:32 /scope /cg rw - cgroup2 cgroup rw',
      '39 38 0:32 /scope/worker /cg/worker rw - cgroup2 cgroup rw',
    ].join('\n'),
    '/cg/cpu.max': '200000 100000',
    '/cg/memory.max': 4 * GiB,
    '/cg/worker/cpu.max': '100000 100000',
    '/cg/worker/memory.max': 2 * GiB,
    '/cg/scope/worker/cpu.max': '25000 100000',
    '/cg/scope/worker/memory.max': GiB,
  })
  assert.deepEqual(await readCgroupLimits(fixture), { cpuQuotaCores: 1, memoryLimitBytes: 2 * GiB, container: false })
  assert.ok(!fixture.reads.includes('/cg/scope/worker/cpu.max'))
  assert.ok(fixture.reads.includes('/cg/worker/cpu.max'))
})

test('a bind over v1 inherited memory statistics is ignored', async () => {
  const fixture = files({
    '/proc/self/cgroup': '5:memory:/worker\n',
    '/proc/self/mountinfo': '31 20 0:31 / /memory rw - cgroup cgroup rw,memory\n32 31 0:40 /fake-stat /memory/worker/memory.stat rw - tmpfs tmpfs rw',
    '/memory/worker/memory.limit_in_bytes': 4 * GiB,
    '/memory/worker/memory.stat': 'hierarchical_memory_limit 1024',
  })
  assert.equal((await readCgroupLimits(fixture)).memoryLimitBytes, 4 * GiB)
  assert.ok(!fixture.reads.includes('/memory/worker/memory.stat'))
})

test('an intermediate overmount hides old deeper siblings but permits its own child mounts', async () => {
  for (const replacement of [false, true]) {
    const fixture = files({
      '/proc/self/cgroup': '0::/scope/worker\n',
      '/proc/self/mountinfo': [
        '36 25 0:32 / /cg rw - cgroup2 cgroup rw',
        '37 36 0:32 /scope/worker /cg/scope/worker rw - cgroup2 cgroup rw',
        '38 36 0:40 / /cg/scope rw - tmpfs tmpfs rw',
        ...(replacement ? ['39 38 0:32 /scope/worker /cg/scope/worker rw - cgroup2 cgroup rw'] : []),
      ].join('\n'),
      '/cg/cpu.max': '200000 100000',
      '/cg/memory.max': 4 * GiB,
      '/cg/scope/worker/cpu.max': replacement ? '100000 100000' : '25000 100000',
      '/cg/scope/worker/memory.max': replacement ? 2 * GiB : GiB,
    })
    assert.deepEqual(await readCgroupLimits(fixture), { cpuQuotaCores: replacement ? 1 : 2, memoryLimitBytes: (replacement ? 2 : 4) * GiB, container: false })
    assert.equal(fixture.reads.includes('/cg/scope/worker/cpu.max'), replacement)
  }
})
