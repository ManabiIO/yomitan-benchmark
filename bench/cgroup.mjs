// SPDX-License-Identifier: GPL-3.0-or-later
import { readFile } from 'node:fs/promises'
import { posix as path } from 'node:path'

const integer = value => /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null
const unescapeMount = value => value.replace(/\\(040|011|012|134)/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)))
const validPath = value => typeof value === 'string' && value.startsWith('/') && !value.includes('\0') && !value.split('/').some(part => part === '..' || part === '.')
const contains = (parent, child) => child === parent || child.startsWith(parent === '/' ? '/' : `${parent}/`)

function memberships(value) {
  return value.split('\n').flatMap(line => {
    const match = /^(\d+):([^:]*):(\/.*)$/.exec(line)
    if (!match || !validPath(match[3])) return []
    return [{ version: match[1] === '0' && !match[2] ? 2 : 1, controllers: match[2].split(','), directory: path.normalize(match[3]) }]
  })
}

function mounts(value) {
  return value.split('\n').flatMap(line => {
    const fields = line.split(' ')
    const separator = fields.indexOf('-')
    const type = fields[separator + 1]
    if (separator < 6 || !type || !fields[separator + 3] || !/^\d+$/.test(fields[0]) || !/^\d+$/.test(fields[1])) return []
    const root = unescapeMount(fields[3])
    const mount = unescapeMount(fields[4])
    if (!validPath(root) || !validPath(mount)) return []
    return [{ id: fields[0], parent: fields[1], version: type === 'cgroup2' ? 2 : type === 'cgroup' ? 1 : 0, controllers: fields[separator + 3].split(','), root: path.normalize(root), mount: path.normalize(mount) }]
  })
}

function visibleMounts(mounted) {
  const byId = new Map(mounted.map(mount => [mount.id, mount]))
  const children = new Map()
  for (const mount of mounted) {
    if (!children.has(mount.parent)) children.set(mount.parent, [])
    children.get(mount.parent).push(mount)
  }
  const visible = []
  const visited = new Set()
  function visit(mount) {
    if (visited.has(mount.id)) return
    visited.add(mount.id)
    const next = children.get(mount.id) || []
    const covering = next.filter(child => child.mount === mount.mount && child.id !== mount.id)
    if (covering.length) {
      // Stacking a new mount hides the old mount and all of its descendants.
      // A valid mount tree has only one immediate covering mount at a point.
      if (covering.length === 1) visit(covering[0])
      return
    }
    visible.push(mount)
    const siblings = next.filter(child => child.id !== mount.id)
    for (const child of siblings) {
      // A later mount at an intermediate directory hides older deeper mounts
      // still attached to this parent. A visible nested mount belongs to the
      // covering mount's child list instead.
      if (!siblings.some(other => other.id !== child.id && contains(other.mount, child.mount))) visit(child)
    }
  }
  for (const mount of mounted) if (!byId.has(mount.parent) || mount.parent === mount.id) visit(mount)
  return visible
}

function visibleAt(mount, file, mounted) {
  const covering = mounted.filter(candidate => contains(candidate.mount, file))
  const longest = Math.max(0, ...covering.map(candidate => candidate.mount.length))
  const closest = covering.filter(candidate => candidate.mount.length === longest)
  return closest.length === 1 && closest[0] === mount
}

function directories(group, mount) {
  if (!contains(mount.root, group.directory)) return []
  const result = []
  let current = path.join(mount.mount, path.relative(mount.root, group.directory))
  // A bind mount may expose only a subtree. Never walk above its visible root.
  while (contains(mount.mount, current)) {
    result.push(current)
    if (current === mount.mount) break
    current = path.dirname(current)
  }
  return result
}

/** Visible hard limits only; ancestor quotas are shared with sibling processes. */
export async function readCgroupLimits({ read = readFile } = {}) {
  const contents = new Map()
  const text = file => {
    if (!contents.has(file)) contents.set(file, Promise.resolve().then(() => read(file, 'utf8')).then(String, () => ''))
    return contents.get(file)
  }
  const [membershipText, mountText] = await Promise.all([text('/proc/self/cgroup'), text('/proc/self/mountinfo')])
  const groups = memberships(membershipText)
  const mounted = mounts(mountText)
  // Some restricted environments expose root membership and cgroup files but
  // omit mountinfo. Do not guess paths for nested groups or unrelated mounts.
  if (!mounted.length && groups.some(group => group.version === 2 && group.directory === '/')) {
    mounted.push({ id: 'fallback', parent: null, version: 2, controllers: [], root: '/', mount: '/sys/fs/cgroup' })
  }
  const visibleMountsList = visibleMounts(mounted)
  const controller = (mount, directory, file) => {
    const target = path.join(directory, file)
    return visibleAt(mount, target, visibleMountsList) ? text(target) : Promise.resolve('')
  }
  const cpu = []
  const memory = []
  for (const group of groups) {
    for (const mount of visibleMountsList.filter(mount => mount.version === group.version)) {
      const cpuController = group.version === 2 || group.controllers.includes('cpu') && mount.controllers.includes('cpu')
      const memoryController = group.version === 2 || group.controllers.includes('memory') && mount.controllers.includes('memory')
      if (!cpuController && !memoryController) continue
      const visible = directories(group, mount)
      for (const directory of visible) {
        if (cpuController) cpu.push((async () => {
          const values = group.version === 2
            ? (await controller(mount, directory, 'cpu.max')).trim().split(/\s+/)
            : await Promise.all(['cpu.cfs_quota_us', 'cpu.cfs_period_us'].map(file => controller(mount, directory, file)))
          const quota = values.length === 2 ? integer(values[0]) : null
          const period = values.length === 2 ? integer(values[1]) : null
          return quota && period ? quota / period : null
        })())
        if (memoryController) memory.push((async () => {
          if (group.version === 2) return integer(await controller(mount, directory, 'memory.max'))
          if (directory !== visible[0] && (await controller(mount, directory, 'memory.use_hierarchy')).trim() !== '1') return null
          const own = integer(await controller(mount, directory, 'memory.limit_in_bytes'))
          if (directory !== visible[0]) return own
          const stat = await controller(mount, directory, 'memory.stat')
          const inherited = integer(/^hierarchical_memory_limit\s+(\d+)$/m.exec(stat)?.[1] || '')
          return own && inherited ? Math.min(own, inherited) : own || inherited
        })())
      }
    }
  }
  const minimum = values => {
    const limits = values.filter(value => value !== null)
    return limits.length ? Math.min(...limits) : undefined
  }
  const [cpuValues, memoryValues] = await Promise.all([Promise.all(cpu), Promise.all(memory)])
  return {
    cpuQuotaCores: minimum(cpuValues),
    memoryLimitBytes: minimum(memoryValues),
    container: /(?:^|\/)(?:docker|kubepods|containerd|libpod|lxc)(?:[\/.-]|$)/m.test(groups.map(group => group.directory).join('\n')),
  }
}
