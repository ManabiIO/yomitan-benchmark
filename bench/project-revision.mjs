// SPDX-License-Identifier: GPL-3.0-or-later

export function selectProjects(projects, requested, manabitanRevision = '') {
  if (typeof manabitanRevision !== 'string' || (manabitanRevision !== '' && !/^[a-f0-9]{40}$/.test(manabitanRevision))) {
    throw new Error('Manabitan revision must be empty or a full lowercase commit SHA')
  }
  if (manabitanRevision && !requested.includes('manabitan')) {
    throw new Error('A Manabitan revision override requires selecting Manabitan')
  }
  return requested.map(id => {
    const project = projects.find(candidate => candidate.id === id)
    return id === 'manabitan' && manabitanRevision ? { ...project, revision: manabitanRevision } : project
  })
}
