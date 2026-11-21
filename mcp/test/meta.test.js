import test from 'node:test'
import assert from 'node:assert/strict'
import { lookMeta, splitTitle } from '../../lib/look/meta.js'
import { resultText, toDshFailure } from '../../lib/look/render.js'

const attachment = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 10, width: 10, height: 8 }
const web = {
  kind: 'web', title: '【网页】示例文章｜example.com｜约 656 字', lines: ['读取方式：无头 Chrome', '直接请求：被拦了：验证页'], material: ['正文……'],
  images: [{ label: '全图', anchor: '@0,0,1,1', width: 10, height: 8, mimeType: 'image/png', attachment }], next: ["look_zoom(target='https://example.com', at='sec2')"], elapsedMs: 2400,
  ui: { steps: [{ rung: 'direct', state: 'failed', reason: 'challenge', status: undefined, ms: 300 }, { rung: 'chrome', state: 'ok', ms: 2100 }], toc: [{ anchor: 'sec1', label: '正文' }], cache: { minutes: 60, hit: true }, secret: 'x' },
}

test('标题拆成类型和各项；没有【】时整串当一项', () => {
  assert.deepEqual(splitTitle('【PDF】合同.pdf｜38 页｜12.4 MB'), { type: 'PDF', parts: ['合同.pdf', '38 页', '12.4 MB'] })
  assert.deepEqual(splitTitle('【还在处理】'), { type: '还在处理', parts: [] })
  assert.deepEqual(splitTitle('随便'), { type: '', parts: ['随便'] })
})

test('界面数据只带卡片要的字段：不带素材和附件，未知的 ui 字段不进来，也没有 undefined', () => {
  const { look } = lookMeta(web)
  assert.equal(look.v, 1); assert.equal(look.kind, 'web'); assert.deepEqual(look.head.parts, ['示例文章', 'example.com', '约 656 字'])
  assert.deepEqual(look.images, [{ label: '全图', anchor: '@0,0,1,1', width: 10, height: 8 }])
  assert.deepEqual(look.steps[0], { rung: 'direct', state: 'failed', reason: 'challenge', ms: 300 })
  assert.equal('material' in look || 'secret' in look, false)
  assert.equal(JSON.stringify(look).includes('正文……'), false)
  assert.deepEqual(look.cache, { minutes: 60, hit: true })
})

test('投影出错时只给类型，不让工具调用失败', () => {
  const cyclic = { ...web, ui: {} }
  cyclic.ui.steps = [{ rung: 'direct', state: 'ok', ms: 1n }]
  assert.deepEqual(lookMeta(cyclic), { look: { v: 1, kind: 'web' } })
})

test('error 结果在 DSH 里变成工具错误：正文和抛错时一样，带错误码，meta 保留；其他结果原样返回', () => {
  const value = { kind: 'error', code: 'fetch_failed', title: '【没看成】', lines: ['直接请求：HTTP 403'], images: [], next: [], elapsedMs: 12 }
  const meta = lookMeta(value)
  const failed = toDshFailure({ isError: false, value, content: [{ type: 'text', text: resultText(value) }], meta })
  assert.equal(failed.isError, true)
  assert.deepEqual(failed.content, [{ type: 'text', text: `Error: ${resultText(value)}` }])
  assert.deepEqual(failed.error, { message: resultText(value), info: { name: 'LookError', code: 'fetch_failed' } })
  assert.equal(failed.meta, meta)
  const ok = { isError: false, value: web, content: [], meta: lookMeta(web) }
  assert.equal(toDshFailure(ok), ok)
  const aborted = { isError: true, error: { message: 'stop' }, content: [] }
  assert.equal(toDshFailure(aborted), aborted)
})

test('音视频和文档的读取方式、覆盖账和派子智能体的提示进界面数据，引擎只留名字和本机还是云端', () => {
  const { look } = lookMeta({ kind: 'doc', title: '【PDF】合同.pdf｜40 页', lines: ['读取方式：PDF 文字层'], material: [], images: [], next: [], elapsedMs: 10,
    ui: { read: [{ stage: 'source', route: 'pdfkit' }, { stage: 'layout', engines: [{ id: 'gemini', cloud: true, secret: 'x' }], pages: 1, reused: 0, auto: true }], coverage: { unit: 'page', read: 38, total: 40, noText: 2 }, subagent: true } })
  assert.deepEqual(look.read, [{ stage: 'source', route: 'pdfkit' }, { stage: 'layout', engines: [{ id: 'gemini', cloud: true }], pages: 1, reused: 0, auto: true }])
  assert.deepEqual(look.coverage, { unit: 'page', read: 38, total: 40, noText: 2 })
  assert.equal(look.subagent, true)
})
