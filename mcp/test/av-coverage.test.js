import test from 'node:test'
import assert from 'node:assert/strict'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createAv } from '../../lib/look/av.js'
import { toMcpContent } from '../../lib/look/render.js'
import { speechInstall } from '../../lib/look/install-hints.js'
import { lookMeta } from '../../lib/look/meta.js'
import { MediaLens } from '../../lib/service.js'
import { Cache } from '../../lib/cache.js'
import { MemoryStore } from '../../test/support/memory-store.js'

function fixture({ duration = 60, partial = false, silent = false, transcribe, environment, locate } = {}) {
  const config = createConfig(Schema).resolveConfig({ offlineOnly: !environment, audio: { coverageToleranceSeconds: 0 }, asr: { moss: { chunkSeconds: 60 } }, locate })
  const cache = new Cache({ store: new MemoryStore(), now: () => 0, ttlMs: 1e8, maxBytes: 1e8 })
  let calls = 0, exports = 0
  const io = {
    withSource: async (_path, _scope, work) => work({ path: '/synthetic.wav', localPath: '/synthetic.wav', sha256: 'synthetic', sizeBytes: 100 }),
    withLock: async (_key, signal, work) => work(signal),
    probe: async () => ({ durationSec: duration, hasAudio: true, hasVideo: false, audioStreams: [{ index: 0 }], videoStreams: [], subtitleStreams: [] }),
    silence: async () => silent ? [{ start: 0, end: duration }] : [],
    withAudio: async (_path, _chunk, work) => work('/synthetic.wav'),
    export: async () => { exports++; return {} },
  }
  const media = new MediaLens({ config, cache, io })
  media.registerAsr({ id: 'moss', location: 'local', async transcribe({ chunk }) {
    calls++
    if (transcribe) return transcribe(chunk)
    return { timing: 'model', segments: partial && chunk.start === 0 ? [{ start: 0, end: 20, text: 'generated opening' }] : [] }
  } })
  const av = createAv({ media, config, platform: 'darwin', environment: environment ?? { power: async () => 'ac', online: async () => { throw Error('No network in this fixture') } } })
  const file = { realPath: '/synthetic.wav', size: 100 }
  const args = { target: file.realPath }
  return { calls: () => calls, exports: () => exports, look: about => av.look(file, { ...args, about }, {}),
    zoom: (start, end) => av.zoom(file, { kind: 'time', start, end }, args, {}), find: query => av.find(file, query, args, {}) }
}

const body = result => toMcpContent({ ...result, elapsedMs: 0 }).content[0].text

test('正文和卡片区分匹配总数与列出的时间段数，省略的内容可按时间查看', async () => {
  for (const limit of [4, 2, 6]) {
    const f = fixture({ locate: { maxWindows: limit }, transcribe: () => ({ timing: 'chunk',
      segments: Array.from({ length: 13 }, (_, i) => ({ start: i * 4, end: i * 4 + 3, text: (i % 2 ? '续约' : '日程') + i })) }) })
    const hit = await f.find('续约')
    const { look } = lookMeta(hit)
    assert.equal(look.hits.total, 6)
    assert.equal(look.hits.items.filter(item => item.text).length, limit)
    assert.equal((hit.material.join(' ').match(/续约/g) ?? []).length, limit)
    assert.equal(Boolean(hit.partial), limit < 6)
    assert.match(body(hit), /找到 6 处/)
    const overview = await f.look('续约')
    assert.equal(Boolean(overview.partial), limit < 6)
    if (limit < 6) {
      for (const result of [hit, overview]) {
        assert.match(body(result), new RegExp('列出 ' + limit + ' 处'))
        assert.match(result.ui.notes.join(' '), /共.*6 处/)
        assert.match(result.next.join(' '), /look_zoom.*查看未列出/)
      }
      assert.doesNotMatch(hit.material.join(' '), /续约11/)
    }
    assert.equal(f.calls(), 1)
  }
})

test('电池供电且离线时按时间读取已有对白，只报告实际缺失的部分', async () => {
  let power = 'battery'
  const f = fixture({ environment: { power: async () => power, online: async () => false },
    transcribe: chunk => ({ timing: 'chunk', segments: [{ start: 0, end: chunk.end - chunk.start, text: '开场发言' }] }) })
  const empty = await f.zoom(0, 10)
  assert.equal(empty.ui.read[0].state, 'skipped')
  assert.deepEqual(empty.ui.coverage, { unit: 'second', done: 0, total: 10 })
  assert.match(body(empty), /暂停转写.*\n[\s\S]*0–10 秒/)
  assert.equal(f.calls(), 0)
  power = 'ac'
  await f.zoom(0, 20)
  power = 'battery'
  const full = await f.zoom(10, 20)
  assert.match(full.material[1], /开场发言/)
  assert.equal(full.ui.read[0].state, 'ok')
  assert.deepEqual(full.ui.coverage, { unit: 'second', done: 10, total: 10 })
  assert.doesNotMatch(body(full), /未转写的音轨/)
  const part = await f.zoom(15, 25)
  assert.match(part.material[1], /开场发言/)
  assert.equal(part.partial, true)
  assert.deepEqual(part.ui.coverage, { unit: 'second', done: 5, total: 10 })
  assert.match(body(part), /20–25 秒/)
  assert.doesNotMatch(part.next.join(' '), /继续转写/)
  const hit = await f.find('开场')
  assert.equal(hit.ui.hits.items.length, 1)
  assert.equal(hit.ui.coverage.done, 20)
  assert.equal(f.calls(), 1)
  assert.equal(f.exports(), 1)
})

test('暂停转写时保留已有静音分段的覆盖', async () => {
  let power = 'ac'
  const f = fixture({ silent: true, environment: { power: async () => power, online: async () => false } })
  await f.look()
  power = 'battery'
  const zoom = await f.zoom(5, 15)
  assert.equal(zoom.ui.read[0].state, 'ok')
  assert.equal(zoom.ui.coverage.done, 10)
  assert.match(body(zoom), /静音/)
  assert.equal(f.calls(), 0)
})

test('没有可搜索的对白时说明原因，正文和卡片都保留安装命令', async () => {
  const f = fixture({ transcribe() { throw Error('本地模型未下载。' + speechInstall('--engine moss --backend mlx', '1 GB')) } })
  for (const result of [await f.find('会议'), await f.zoom(0, 10), await f.look('会议')]) {
    assert.equal(result.partial, true)
    assert.match(body(result), /本地模型未下载.*用户批准.*brew install speech.*--engine moss/)
    assert.equal(body(result).match(/brew install speech/g).length, 1)
    assert.match(result.ui.notes.join(' '), /brew install speech/)
    assert.doesNotMatch(body(result), /未找到与|无匹配结果/)
  }
  const unavailable = await f.find('会议')
  assert.match(body(unavailable), /无法搜索对白/)
  assert.equal(unavailable.ui.hits, undefined)
})

test('有部分对白时报告搜索范围和失败原因，查看成功时段不带其他时段的错误', async () => {
  const f = fixture({ duration: 120, transcribe(chunk) {
    if (chunk.start) throw Error('转写超时')
    return { timing: 'chunk', segments: [{ start: 0, end: 60, text: '会议开始' }] }
  } })
  const hit = await f.find('会议')
  assert.equal(hit.partial, true)
  assert.equal(hit.ui.hits.items[0].text, '会议开始')
  assert.match(body(hit), /仅搜索已转写/)
  assert.match(body(hit), /60–120 秒/)
  assert.match(body(hit), /转写超时/)
  assert.match(body(hit), /重试/)
  const miss = await f.find('结论')
  assert.match(body(miss), /已转写.*无匹配结果/)
  const opening = await f.zoom(0, 10)
  assert.doesNotMatch([body(opening), ...opening.ui.notes ?? []].join(' '), /转写超时/)
})

test('空结果与静音均无可搜索的对白，已重试的区间不承诺继续转写', async () => {
  for (const silent of [true, false]) {
    const f = fixture({ silent })
    await f.look()
    const result = await f.find('会议')
    assert.match(body(result), /无法搜索对白/)
    assert.doesNotMatch(body(result), /未找到与|无匹配结果/)
    if (silent) assert.match(body(result), /静音/)
    else {
      assert.match(body(result), /已重新识别一次/)
      assert.doesNotMatch(body(await f.look()), /再次调用 look 会继续处理/)
    }
  }
})

test('持续空转写时概览和局部查看均显示未覆盖秒数；同一时段只重新识别一次，之后不再建议补跑', async () => {
  const f = fixture()
  const overview = await f.look()
  assert.deepEqual(overview.ui.coverage, { unit: 'second', done: 0, total: 60 })
  assert.match(overview.lines.join('\n'), /未转写.*0–60 秒/)
  assert.ok(overview.next.every(call => !call.includes('继续转写')))
  const zoom = await f.zoom(20, 40)
  assert.equal(f.calls(), 2, '第二次调用重新识别一次仍为空的时段')
  assert.deepEqual(zoom.ui.coverage, { unit: 'second', done: 0, total: 20 })
  assert.equal(zoom.ui.read.find(row => row.stage === 'transcript').state, 'partial')
  assert.match(zoom.lines.join('\n'), /未转写.*20–40 秒/)
  assert.match(zoom.lines.join('\n'), /已重新识别一次/)
  assert.doesNotMatch(zoom.lines.join('\n'), /文字由/)
  assert.ok(zoom.next.every(call => !call.includes('继续转写')))
  await f.zoom(20, 40)
  assert.equal(f.calls(), 2, '已重新识别过的时段不再自动识别')
})

test('局部窗口只统计窗口内的成功音轨，尾部缺口持续存在时不计入覆盖', async () => {
  const f = fixture({ partial: true })
  const overview = await f.look()
  assert.deepEqual(overview.ui.coverage, { unit: 'second', done: 20, total: 60 })
  const zoom = await f.zoom(10, 30)
  assert.deepEqual(zoom.ui.coverage, { unit: 'second', done: 10, total: 20 })
  assert.match(zoom.lines.join('\n'), /未转写.*20–30 秒/)
  assert.match(zoom.material.join('\n'), /generated opening/)
})

for (const duration of [60, 0.2]) test(`${duration}秒静音保留完整覆盖，不要求识别文字`, async () => {
  const f = fixture({ duration, silent: true })
  const result = await f.look()
  assert.deepEqual(result.ui.coverage, { unit: 'second', done: duration, total: duration })
  assert.equal(result.ui.read.find(row => row.stage === 'transcript').state, 'ok')
  assert.doesNotMatch(result.lines.join('\n'), /未转写的音轨/)
  assert.equal(f.calls(), 0)
})

test('不足默认补跑最小间隔的空转写仍显示实际缺失时长', async () => {
  const f = fixture({ duration: 0.2 })
  await f.look()
  const result = await f.zoom(0, 0.2)
  assert.deepEqual(result.ui.coverage, { unit: 'second', done: 0, total: 0.2 })
  assert.match(result.lines.join('\n'), /未转写.*0–0\.2 秒/)
  assert.ok(result.next.every(call => !call.includes('继续转写')))
})
