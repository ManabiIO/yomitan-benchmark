// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import test from 'node:test'
import { selectProjects } from '../bench/project-revision.mjs'

const projects = [
  { id: 'hoshidicts', revision: '34074bdfabd46f18195fc085cd56659871a12cd9' },
  { id: 'manabitan', revision: '67d2f09380ba42b75d699249bdacda90766807b8', branch: 'main' },
  { id: 'hachidori', revision: '5a5b5e2902704f65702dfbe8d9634d5ee8432c87' },
]
const develop = '0e1821bb97b87c675794b05a538a602b7e6fcae9'

test('a run may pin Manabitan to an exact development commit without changing the release default', () => {
  for (const project of projects.filter(({ id }) => id !== 'manabitan')) {
    const selected = selectProjects(projects, [project.id, 'manabitan'], develop)
    assert.deepEqual(selected, [project, { ...projects[1], revision: develop }])
  }
  assert.equal(projects[1].revision, '67d2f09380ba42b75d699249bdacda90766807b8')
})

test('invalid revisions and overrides without Manabitan fail before preparation', () => {
  for (const revision of ['main', 'A'.repeat(40), 'a'.repeat(39), null]) {
    assert.throws(() => selectProjects(projects, ['hoshidicts', 'manabitan'], revision), /Manabitan revision/)
  }
  assert.throws(() => selectProjects(projects, ['hoshidicts'], develop), /requires selecting Manabitan/)
})
