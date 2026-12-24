import test from 'node:test'
import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GUIDE, GUIDE_NAME } from '../lib/look/guide.js'
import { registerGuide } from '../lib/skill.js'
import { TOOL_TEXT } from '../lib/look/tool-text.js'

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

test('使用说明包含不超过三行的转写稿交付要求', () => {
  const lines = GUIDE.split('\n')
  const start = lines.findIndex(line => line.startsWith('- 交付转写稿：'))
  assert.notEqual(start, -1)
  const item = [lines[start]]
  for (let index = start + 1; index < lines.length && /^ {2}\S/.test(lines[index]); index++) item.push(lines[index])
  assert.ok(item.length <= 3)
  const text = item.join('\n')
  assert.match(text, /先核对.*未转写.*再判断.*完整/)
  assert.match(text, /保留.*标记/)
  for (const expected of ['transcript.md', '逐字稿或整理稿', '未指定时交整理稿', '文首写明档位', '正文不插编者小标题', '章节列在正文前', '编者整理', '每段开头带时间戳', '校对记录按时间排']) assert.ok(text.includes(expected), expected)
})

test('使用说明给出安装后可读取的中英规范绝对路径', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  for (const name of ['transcript-format.md', 'transcript-format.en.md']) {
    const path = join(root, 'docs', name)
    assert.ok(GUIDE.includes(path), path)
    await access(path)
  }
})

test('搜索说明区分按时间点定位与按词搜索音视频', () => {
  const text = TOOL_TEXT.look_find.description
  assert.match(text, /时间点定位.*不转写.*不上传音频/)
  assert.match(text, /查词时.*转写/)
})
