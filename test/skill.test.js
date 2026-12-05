import test from 'node:test'
import assert from 'node:assert/strict'
import { GUIDE, GUIDE_NAME } from '../lib/look/guide.js'
import { registerGuide } from '../lib/skill.js'

test('DSH 入口把使用说明登记成 skill，插件卸载时撤回', () => {
  const registered = new Set(), disposers = []
  const scope = { effect: work => { disposers.push(work()) }, skills: { register: skill => { registered.add(skill); return () => registered.delete(skill) } } }
  registerGuide({ inject: (deps, apply) => { assert.deepEqual(deps, ['skills']); apply(scope) } })
  const [skill] = registered
  assert.equal(skill.name, GUIDE_NAME)
  // DSH 的 skill 名只收小写字母、数字和连字符（packages/skill 的 SKILL_NAME）。
  assert.match(skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  assert.equal(skill.content, GUIDE)
  assert.equal(skill.source, 'runtime')
  assert.ok(skill.description.length > 0 && skill.whenToUse.length > 0)
  disposers.forEach(dispose => dispose())
  assert.equal(registered.size, 0)
})
