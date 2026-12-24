import { nextCall } from './fixtures/tool-call.js'
import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { realpath, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { createAv } from '../../lib/look/av.js'
import { parseAnchor } from '../../lib/look/anchor.js'
import { LookError } from '../../lib/look/errors.js'
import { zoomTimes } from '../../lib/frames.js'

const config = createConfig(Schema).resolveConfig({})
const environment = ({ power = 'ac', online = true } = {}) => ({ power: async () => power, online: async () => online })
const file = { realPath: '/videos/talk.mp4', size: 5 * 1024 * 1024, mtimeMs: 1 }
const VIDEO = { durationSec: 125, hasAudio: true, hasVideo: true, videoStreams: [{ width: 1280, height: 720 }], audioStreams: [{ index: 0 }] }
const PLANS = [{ transcript: { engine: 'moss', location: 'local', estimatedSeconds: 25, yuan: 0 } }, { transcript: { engine: 'mimo', location: 'cloud', estimatedSeconds: null, yuan: 0.02 } }]

function fakeMedia({ metadata = VIDEO, transcript = false, overview = {}, located = { windows: [], warnings: [] }, downloadPath } = {}) {
  const calls = []
  const find = name => calls.find(call => call[0] === name)
  const media = {
    calls, find,
    probe: async (args, scope) => { calls.push(['probe', args, scope]); return { metadata, cached: { transcript, frames: 0, visual: 0 }, plans: PLANS } },
    overview: async (args, scope) => {
      calls.push(['overview', args, scope])
      const chunks = metadata.hasAudio && args.transcribe !== false ? [{ start: 0, end: metadata.durationSec, status: 'ok', engine: 'moss', destination: '本机' }] : []
      return {
        attachments: metadata.hasVideo ? [{ base64: 'R1JJRA==', mediaType: 'image/jpeg', width: 960, height: 1056 }] : [],
        grids: metadata.hasVideo ? [{ frames: [{ cell: 1, time: 0 }, { cell: 2, time: 14.5 }, { cell: 3, time: 33 }] }] : [],
        excerpt: { text: chunks.length ? '对白节选：\n[00:00:01,000–00:00:04,000] [听到/model] 大家好' : '' },
        manifest: { transcript: chunks.length ? { chunks, gaps: [], segments: [{ start: 1, end: 4, text: '大家好' }] } : undefined, warnings: [] },
        files: { markdown: '/cache/timeline.md', srt: '/cache/transcript.srt', transcript: '/cache/transcript.md' }, estimatedCostYuan: 0, destinations: ['本机'], processingComplete: true, ...overview,
      }
    },
    locate: async args => { calls.push(['locate', args]); return located },
    zoom: async (args, scope) => {
      calls.push(['zoom', args, scope])
      const count = args.end === undefined ? 1 : 3
      return { attachments: Array.from({ length: count }, () => ({ base64: 'RlJBTUU=', mediaType: 'image/jpeg', width: 960, height: 540 })), frames: Array.from({ length: count }, (_, index) => ({ time: args.start + index * 5 })) }
    },
    transcribe: async (args, scope) => {
      calls.push(['transcribe', args, scope])
      return { manifest: { transcript: { chunks: [{ start: args.start ?? 0, end: args.end ?? metadata.durationSec, status: 'ok', engine: 'moss', destination: '本机' }], gaps: [], segments: [{ start: 2, end: 6, text: '开场白' }, { start: (args.start ?? 0) + 1, end: (args.start ?? 0) + 5, text: '这一段在说延期' }] } }, estimatedCostYuan: 0, destinations: ['本机'] }
    },
    download: async args => { calls.push(['download', args]); return { path: downloadPath, url: args.url, title: '测试视频', durationSec: 60, height: 480, sizeBytes: 3, retention: '下载视频保留 24 小时。' } },
  }
  return media
}

test('看视频：先路由再概览，宫格交给调用方，对白节选放进素材', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment() }).look(file, { target: 't.mp4' }, {})
  const [, args, scope] = media.find('overview')
  assert.equal(args.detail, 'brief')
  assert.equal(args.prefer, 'moss')
  assert.equal(args.transcribe, true)
  assert.ok(scope.allowedRoots.includes('/videos'))
  assert.equal(result.images[0].base64, 'R1JJRA==')
  assert.match(result.images[0].label, /宫格/)
  assert.equal(result.images[0].anchor, '0:00-0:33')
  assert.match(result.title, /【视频】2:05｜1280×720｜有声音/)
  assert.ok(result.material.some(line => line.includes('[0:01-0:04] 大家好')))
  assert.ok(result.lines.some(line => line.includes('/cache/timeline.md')))
  assert.ok(result.lines.some(line => line.includes('/cache/transcript.md') && line.includes('/cache/transcript.srt')))
  assert.ok(result.next.some(step => nextCall(step)?.name==='look_zoom' && nextCall(step).target==='t.mp4'))
  assert.ok(result.next.some(step => step.includes('look_find')))
})

test('用电池有网：概览先走云端，并写明', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment({ power: 'battery' }) }).look(file, { target: 't.mp4' }, {})
  const [, args] = media.find('overview')
  assert.equal(args.prefer, 'gemini')
  assert.ok(args.fallback.includes('moss'))
  assert.ok(result.lines.some(line => line.includes('电池供电')))
})

test('引擎与当前首选项不一致时不推断曾经转写失败', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment({ power: 'battery' }) }).look(file, { target: 't.mp4' }, {})
  assert.doesNotMatch(result.lines.join(' '), /未成功，已改用/)
})

test('用电池没网：只做画面，不转写，并说明原因', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment({ power: 'battery', online: false }) }).look(file, { target: 't.mp4' }, {})
  assert.equal(media.find('overview')[1].transcribe, false)
  assert.equal(result.images.length, 1)
  assert.ok(result.lines.some(line => line.includes('暂停转写')))
})

test('look 带 about 时顺带定位，下一步给出照抄的时间段', async () => {
  const media = fakeMedia({ located: { windows: [{ start: 61.2, end: 75.8, text: '我们决定延期', kind: 'heard' }], warnings: [] } })
  const result = await createAv({ media, config, environment: environment() }).look(file, { target: 't.mp4', about: '延期' }, {})
  assert.equal(media.find('locate')[1].query, '延期')
  assert.ok(result.lines.some(line => line.includes('1:01-1:16')))
  assert.deepEqual(result.next.map(nextCall),[{name:'look_zoom',target:'t.mp4',at:'1:01-1:16'}])
})

test('没有音轨的视频照常给宫格，并说明没有声音', async () => {
  const media = fakeMedia({ metadata: { ...VIDEO, hasAudio: false, audioStreams: [] } })
  const result = await createAv({ media, config, environment: environment() }).look(file, { target: 't.mp4' }, {})
  assert.doesNotMatch(result.lines.join('\n'), /未转写的音轨/)
  assert.equal(media.find('overview')[1].transcribe, false)
  assert.equal(result.images.length, 1)
  assert.match(result.title, /没有声音/)
})

test('纯音频不给图，只给文字', async () => {
  const media = fakeMedia({ metadata: { durationSec: 30, hasAudio: true, hasVideo: false, videoStreams: [], audioStreams: [{ index: 0 }] } })
  const result = await createAv({ media, config, environment: environment() }).look({ ...file, realPath: '/a/talk.m4a' }, { target: 'talk.m4a' }, {})
  assert.equal(result.images.length, 0)
  assert.match(result.title, /^【音频】0:30/)
  assert.ok(result.material.some(line => line.includes('大家好')))
})

test('dryRun 只给时长和转写预计', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment() }).look(file, { target: 't.mp4', dryRun: true }, {})
  assert.equal(result.kind, 'probe')
  assert.equal(media.find('overview'), undefined)
  assert.ok(result.lines.some(line => line.includes('moss 本机约 25 秒') && line.includes('mimo 云端约 0.0200 元')))
})

test('look_zoom 的时间段同时给帧和那段的文字', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment() }).zoom(file, parseAnchor('1:00-1:10'), { target: 't.mp4' }, {})
  const [, zoom] = media.find('zoom')
  assert.deepEqual([zoom.start, zoom.end, zoom.frames], [60, 70, 6])
  const [, transcribe] = media.find('transcribe')
  assert.deepEqual([transcribe.start, transcribe.end, transcribe.prefer], [60, 70, 'moss'])
  assert.equal(result.images.length, 3)
  assert.equal(result.images[1].anchor, '1:05')
  assert.equal(result.detail, 'original')
  assert.ok(result.material.some(line => line.includes('[1:01-1:05] 这一段在说延期')))
  assert.ok(!result.material.some(line => line.includes('开场白')), '窗口外的分段不放进来')
})

test('look_zoom 时间段加区域会裁剪', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment() }).zoom(file, parseAnchor('1:00-1:10@0.5,0,0.5,0.5'), { target: 't.mp4' }, {})
  assert.deepEqual(media.find('zoom')[1].region, { x: 0.5, y: 0, width: 0.5, height: 0.5 })
  assert.equal(result.images[0].anchor, '1:00@0.5,0,0.5,0.5')
})

test('look_zoom 单个时间点只取一帧，文字取后面 10 秒', async () => {
  const media = fakeMedia()
  await createAv({ media, config, environment: environment() }).zoom(file, parseAnchor('0:30'), { target: 't.mp4' }, {})
  assert.equal(media.find('zoom')[1].end, undefined)
  assert.deepEqual([media.find('transcribe')[1].start, media.find('transcribe')[1].end], [30, 40])
})

test('look_zoom 超过时长或写的不是时间时报错', async () => {
  const av = createAv({ media: fakeMedia(), config, environment: environment() })
  await assert.rejects(av.zoom(file, parseAnchor('5:00'), { target: 't.mp4' }, {}), { code: 'bad_anchor' })
  await assert.rejects(av.zoom(file, parseAnchor('p3'), { target: 't.mp4' }, {}), { code: 'bad_anchor' })
})

test('look_find 按时间定位只探测时长，不选择引擎、不转写也不上传', async () => {
  for (const transcript of [false, true]) {
    const media = fakeMedia({ transcript })
    const unexpected = async () => { throw Error('时间定位不需要选择引擎') }
    const av = createAv({ media, config, environment: { power: unexpected, online: unexpected }, resolveBaseURL: unexpected })
    for (const [query, at] of [['1:20', '1:20-1:30'], ['０：０１：２０', '1:20-1:30'], ['1 : 2', '1:02-1:12'], ['第2分钟', '1:00-2:00'],
      ['2分1秒', '2:01-2:05'], ['20 seconds', '0:15-0:25'], ['1 min', '1:00-2:00']]) {
      const result = await av.find(file, query, { target: 't.mp4', engine: 'mimo', language: 'zh' }, {})
      assert.deepEqual(result.ui.hits.items, [{ anchor: at, text: '' }])
      assert.ok(result.material.join(' ').includes(at))
      assert.deepEqual(nextCall(result.next[0]), { name: 'look_zoom', target: 't.mp4', at })
      assert.match(result.lines.join(' '), /未转写.*未上传/)
      assert.equal(result.ui.cost, undefined)
      assert.equal(result.ui.coverage, undefined)
    }
    const outside = await av.find(file, '2:05', { target: 't.mp4' }, {})
    assert.match(outside.lines.join(' '), /超出时长/)
    assert.equal(outside.next.length, 0)
    await assert.rejects(av.find(file, '第0分钟', { target: 't.mp4' }, {}), /分钟序数/)
    await assert.rejects(av.find(file, '1:62:05', { target: 't.mp4' }, {}), /时间格式/)
    assert.ok(media.calls.every(([name]) => name === 'probe'))
  }
})

test('时间定位适用于无音轨、未知时长和当前平台不支持的转写引擎', async () => {
  const media = fakeMedia({ metadata: { ...VIDEO, durationSec: null, hasAudio: false } })
  const av = createAv({ media, config, platform: 'win32', environment: environment() })
  const result = await av.find(file, '1:02:03', { target: 't.mp4', engine: 'moss' }, {})
  assert.equal(result.ui.hits.items[0].anchor, '1:02:03-1:02:13')
  assert.ok(media.calls.every(([name]) => name === 'probe'))
})

test('look_find 没有转写时先转写再找，已有转写时不重转', async () => {
  const located = { windows: [{ start: 61, end: 70, text: '延期到下周', kind: 'heard' }], warnings: [] }
  const fresh = fakeMedia({ located })
  const result = await createAv({ media: fresh, config, environment: environment() }).find(file, '延期', { target: 't.mp4' }, {})
  assert.ok(fresh.calls.findIndex(call => call[0] === 'transcribe') < fresh.calls.findIndex(call => call[0] === 'locate'))
  assert.ok(result.lines.some(line => line.includes('找到 1 处')))
  assert.ok(result.material.some(line => line.includes('[1:01-1:10] 延期到下周')))
  const cached = fakeMedia({ located, transcript: true })
  await createAv({ media: cached, config, environment: environment() }).find(file, '延期', { target: 't.mp4' }, {})
  assert.equal(cached.find('transcribe'), undefined)
})

test('look_fetch 下载到缓存，给了 saveTo 就复制过去，不覆盖已有文件，也不写到允许目录外；每次下载成的都记进来源清单', async () => {
  const dir = await realpath(await tempDir('media-look-fetch-'))
  const downloadPath = join(dir, 'cache.mp4')
  await writeFile(downloadPath, 'mp4')
  const recorded = []
  const av = createAv({ media: fakeMedia({ downloadPath }), config, environment: environment(), sources: { record: async row => { recorded.push(row) } } })
  const plain = await av.fetch('https://www.bilibili.com/video/BV1', { target: 'https://www.bilibili.com/video/BV1' }, {})
  assert.ok(plain.lines.some(line => line.includes(downloadPath)))
  const saveTo = join(dir, 'keep.mp4')
  const guardWrite = async path => path
  const saved = await av.fetch('https://www.bilibili.com/video/BV1', { target: 'x', saveTo, guardWrite }, {})
  assert.equal(await readFile(saveTo, 'utf8'), 'mp4')
  assert.ok(saved.lines.some(line => line.includes('不会自动清理')))
  let approvals=0
  const withdrawn=join(dir,'withdrawn.mp4')
  const recheck=async path=>{
    if (++approvals>=2) throw new LookError('denied','保存权限已变化')
    return path
  }
  await assert.rejects(av.fetch('https://www.bilibili.com/video/BV1',{target:'x',saveTo:withdrawn,guardWrite:recheck},{}),{code:'denied'})
  await assert.rejects(readFile(withdrawn),{code:'ENOENT'})
  await assert.rejects(av.fetch('https://www.bilibili.com/video/BV1', { target: 'x', saveTo, guardWrite }, {}), { code: 'not_file' })
  const outside = async () => { throw new LookError('outside_roots', '不在允许的目录里') }
  await assert.rejects(av.fetch('https://www.bilibili.com/video/BV1', { target: 'x', saveTo: '/etc/x.mp4', guardWrite: outside }, {}), { code: 'outside_roots' })
  assert.deepEqual(recorded.map(row => [row.path, row.savedTo]), [[downloadPath, undefined], [downloadPath, saveTo]])
})

test('花了钱就写进结果', async () => {
  const media = fakeMedia({ overview: { estimatedCostYuan: 0.0123, destinations: ['api.xiaomimimo.com'] } })
  const result = await createAv({ media, config, environment: environment() }).look(file, { target: 't.mp4' }, {})
  assert.ok(result.lines.some(line => line.includes('0.0123') && line.includes('api.xiaomimimo.com')))
})

test('建议的时间段不超过时长', async () => {
  const media = fakeMedia({ metadata: { ...VIDEO, durationSec: 20 }, overview: { grids: [{ frames: [{ cell: 1, time: 0 }, { cell: 2, time: 19.9 }] }] } })
  const result = await createAv({ media, config, environment: environment() }).look(file, { target: 't.mp4' }, {})
  const step = result.next.find(text => text.includes('look_zoom'))
  assert.match(step, /at='0:00-0:20'/)
})

test('在线视频仅探测：最后一行写下载时带哪里的 Cookie，浏览器写检测到的那一个，都没有登录 Cookie 时列出检查过的浏览器', async () => {
  const lines = async cookie => {
    const media = { download: async args => { assert.equal(args.dryRun, true); return { plan: { durationSec: 754, height: 720, estimatedBytes: 50e6, title: '测试', url: 'https://www.bilibili.com/video/BV1test' }, cookie } } }
    return (await createAv({ media, config, environment: environment() }).planDownload('https://www.bilibili.com/video/BV1test', { target: 'BV1test' }, {})).lines
  }
  assert.deepEqual((await lines({ kind: 'browser', chosen: 'ego lite「日常」', checked: ['ego lite「日常」'] })).slice(0, 2), ['仅探测，未下载。', '时长 12:34，计划下载 720p，预计 47.7 MB'])
  assert.equal((await lines({ kind: 'browser', chosen: 'ego lite「日常」', checked: ['ego lite「日常」'] })).at(-1), '下载时使用 ego lite「日常」的 Cookie')
  assert.equal((await lines({ kind: 'browser', checked: ['ego lite「日常」', 'Chrome「默认」', 'Safari', 'Edge'] })).at(-1), '未在 ego lite「日常」、Chrome「默认」、Safari、Edge 中找到该网站的登录 Cookie，下载时不带 Cookie，需要登录才能查看的内容可能无法获取')
  assert.equal((await lines({ kind: 'yt-dlp', value: 'firefox' })).at(-1), '下载时由 yt-dlp 读取浏览器 Cookie（firefox）')
  assert.equal((await lines({ kind: 'file' })).at(-1), '已为该网站登记 Cookie 副本')
  assert.equal((await lines({ kind: 'none' })).at(-1), '未设置下载用的 Cookie，需要登录才能查看的内容可能无法获取')
})

/** 十段转写，每段 10 秒、一行 22 个字：「[0:00-0:10] 甲乙丙丁戊己庚辛壬癸」。 */
const TEN = Array.from({ length: 10 }, (_, index) => ({ start: index * 10, end: index * 10 + 10, text: '甲乙丙丁戊己庚辛壬癸' }))
const CHUNK = [{ start: 0, end: 125, status: 'ok', engine: 'moss', destination: '本机' }]
const small = createConfig(Schema).resolveConfig({ look: { budget: { textChars: 100 } } })

test('按下一步逐段读取能到达原终点，保留最后不足一秒的多句对白和每次抽帧上限', async () => {
  const durationSec = 600.5
  const segments = Array.from({ length: 60 }, (_, index) => ({ start: index * 10, end: (index + 1) * 10, text: '发言内容' + index + '结束' }))
  segments.push(...[600.1, 600.3].map((start, i) => ({ start, end: start + 0.1, text: (i ? '乙' : '甲').repeat(65) })))
  const transcript = { chunks: [{ ...CHUNK[0], end: durationSec }], gaps: [], segments }
  const media = fakeMedia({ metadata: { ...VIDEO, durationSec }, overview: { manifest: { transcript } } })
  media.transcribe = async () => ({ manifest: { transcript } })
  const av = createAv({ media, config: small, environment: environment() })
  const args = { target: 't.mp4' }
  for (const at of [undefined, '1:00-7:00']) {
    let page = at ? await av.zoom(file, parseAnchor(at), args, {}) : await av.look(file, args, {})
    const seen = new Set(), pages = []
    for (;;) {
      pages.push(page.material[1])
      const step = page.next.find(line => line.includes('继续读取'))
      if (!step) break
      const next = nextCall(step).at
      assert.ok(!seen.has(next) && seen.size < segments.length, next)
      seen.add(next)
      page = await av.zoom(file, parseAnchor(next), args, {})
    }
    const text = pages.join('\n')
    for (const s of segments) assert.equal(text.includes(s.text), !at || (s.start >= 60 && s.start < 420), s.text)
    assert.ok(seen.size > 3)
  }
  for (const [, zoom] of media.calls.filter(([op]) => op === 'zoom')) {
    assert.ok((zoom.frames ?? 1) <= Math.min(small.look.budget.zoomImages, small.frames.maxZoomFrames))
    assert.doesNotThrow(() => zoomTimes(zoom, durationSec, small.frames.maxZoomFrames))
  }
})

test('转写超过字数上限时写明读到哪里，下一步先给接着读的 look_zoom', async () => {
  const media = fakeMedia({ overview: { manifest: { transcript: { chunks: CHUNK, gaps: [], segments: TEN }, warnings: [] } } })
  const result = await createAv({ media, config: small, environment: environment() }).look(file, { target: 't.mp4' }, {})
  // 前四行连换行共 92 字，第五行放不完整，从它的开始 0:40 继续读取到媒体末尾。
  assert.ok(result.lines.includes('转写文字超过 100 字，已返回 0:00 到 0:40 的部分，还有 129 字未返回'), result.lines.join('\n'))
  assert.ok(!result.lines.some(line => line.startsWith('文字过长')))
  assert.equal(result.next[0], `look_zoom(target="t.mp4", at='0:40-2:05') 继续读取 0:40 之后的转写`)
})

test('媒体时长带小数时续读范围不超过时长并能用于取帧', async () => {
  const durationSec = 821.5
  const segments = [
    { start: 0, end: 60, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 100, end: 160, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 200, end: 260, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 300, end: 360, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 637, end: 700, text: '最后一个放不下的分段' },
  ]
  const chunks = [{ start: 0, end: durationSec, status: 'ok', engine: 'moss', destination: '本机' }]
  const media = fakeMedia({ metadata: { ...VIDEO, durationSec }, overview: { manifest: { transcript: { chunks, gaps: [], segments }, warnings: [] } } })
  const result = await createAv({ media, config: small, environment: environment() }).look(file, { target: 't.mp4' }, {})
  const call = nextCall(result.next[0])
  assert.equal(call.name, 'look_zoom')
  assert.doesNotThrow(() => zoomTimes(parseAnchor(call.at), durationSec, 10))
  assert.equal(call.at, '10:37-13:41')
})

test('续读位置在最后不足一秒时给出有效的时间点', async () => {
  const durationSec = 821.5
  const segments = [
    { start: 0, end: 60, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 100, end: 160, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 200, end: 260, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 300, end: 360, text: '甲乙丙丁戊己庚辛壬癸' },
    { start: 821.2, end: 821.4, text: '最后不足一秒' },
  ]
  const chunks = [{ start: 0, end: durationSec, status: 'ok', engine: 'moss', destination: '本机' }]
  const media = fakeMedia({ metadata: { ...VIDEO, durationSec }, overview: { manifest: { transcript: { chunks, gaps: [], segments }, warnings: [] } } })
  const result = await createAv({ media, config: small, environment: environment() }).look(file, { target: 't.mp4' }, {})
  const call = nextCall(result.next[0])
  assert.equal(call.name, 'look_zoom')
  assert.doesNotThrow(() => zoomTimes(parseAnchor(call.at), durationSec, 10))
  assert.equal(call.at, '13:41')
})

test('放大的时间段转写超过字数上限时，下一步接着读这一段里剩下的部分', async () => {
  const media = fakeMedia()
  media.transcribe = async () => ({ manifest: { transcript: { chunks: CHUNK, gaps: [], segments: TEN } }, estimatedCostYuan: 0, destinations: ['本机'] })
  const result = await createAv({ media, config: small, environment: environment() }).zoom(file, parseAnchor('0:00-1:40'), { target: 't.mp4' }, {})
  assert.ok(result.lines.includes('转写文字超过 100 字，已返回 0:00 到 0:40 的部分，还有 129 字未返回'), result.lines.join('\n'))
  assert.equal(result.next[0], `look_zoom(target="t.mp4", at='0:40-1:40') 继续读取 0:40 之后的转写`)
  const whole = await createAv({ media, config, environment: environment() }).zoom(file, parseAnchor('0:00-1:40'), { target: 't.mp4' }, {})
  assert.ok(!whole.lines.some(line => line.startsWith('转写文字超过')))
  assert.ok(!whole.next.some(step => step.includes('接着读')))
})

test('有一行自己就超过字数上限时不给继续读取的位置，写明还有多少字未返回', async () => {
  // 第五个分段是一整段没有时间戳的文字，一行 362 个字；上限 100 字，从它的开始读也读不完。
  const transcript = { chunks: CHUNK, gaps: [], segments: [...TEN.slice(0, 4), { start: 40, end: 100, text: '这一段是一整段文字没有时间戳'.repeat(25) }] }
  const media = fakeMedia({ overview: { manifest: { transcript, warnings: [] } } })
  media.transcribe = async () => ({ manifest: { transcript }, estimatedCostYuan: 0, destinations: ['本机'], processingComplete: true })
  const av = createAv({ media, config: small, environment: environment() })
  // 第一页照常从放不下的那一行的开始继续读取。
  assert.equal((await av.look(file, { target: 't.mp4' }, {})).next[0], `look_zoom(target="t.mp4", at='0:40-2:05') 继续读取 0:40 之后的转写`)
  const zoom = await av.zoom(file, parseAnchor('0:40-1:40'), { target: 't.mp4' }, {})
  assert.deepEqual(zoom.lines.filter(line => /^(转写文字超过|文字过长)/.test(line)), ['文字过长，只返回了前面部分，还有 262 字未返回'])
  // 再给同一个位置就是原地打转：这一行之后的内容改读时间轴文件。
  assert.ok(!zoom.next.some(step => step.includes('继续读取')), zoom.next.join('\n'))
})

test('跨进窗口的上一句挤掉了新的一行时不再重复上一句，新的一行完整返回', async () => {
  // 两句首尾相接（45.2 秒），各 80 个字；上一句跨进 0:45 开始的窗口时，两行放不进 100 字。
  const segments = [{ start: 39.5, end: 45.2, text: '甲'.repeat(80) }, { start: 45.2, end: 50, text: '乙'.repeat(80) }, { start: 50, end: 60, text: '丙' }]
  const transcript = { chunks: CHUNK, gaps: [], segments }
  const media = fakeMedia({ overview: { manifest: { transcript, warnings: [] } } })
  media.transcribe = async () => ({ manifest: { transcript }, estimatedCostYuan: 0, destinations: ['本机'], processingComplete: true })
  const av = createAv({ media, config: small, environment: environment() })
  const look = await av.look(file, { target: 't.mp4' }, {})
  assert.equal(look.next[0], `look_zoom(target="t.mp4", at='0:45-2:05') 继续读取 0:45 之后的转写`)
  assert.equal(look.material[1], `[0:39-0:46] ${'甲'.repeat(80)}\n[0:45-0`)
  const zoom = await av.zoom(file, parseAnchor('0:45-1:45'), { target: 't.mp4' }, {})
  // 上一句已经返回过，这一页从新的一行开始；再下一行放不下（末尾照旧按字截断），从 0:50 继续读到这一段的末尾 1:45。
  assert.equal(zoom.material[1], `[0:45-0:50] ${'乙'.repeat(80)}\n[0:50-1`)
  assert.equal(zoom.next[0], `look_zoom(target="t.mp4", at='0:50-1:45') 继续读取 0:50 之后的转写`)
})

test('说话人跨了几个转写分段时写明编号只在各自分段内有效', async () => {
  const long = { ...VIDEO, durationSec: 1200 }
  const chunks = [{ start: 0, end: 600, status: 'ok', engine: 'moss', destination: '本机' }, { start: 600, end: 1200, status: 'ok', engine: 'moss', destination: '本机' }]
  const segments = [{ start: 10, end: 14, text: '你好', speaker: 'S1' }, { start: 20, end: 24, text: '你好', speaker: 'S2' }, { start: 610, end: 614, text: '接着说', speaker: 'S1' }]
  const look = list => createAv({ media: fakeMedia({ metadata: long, overview: { manifest: { transcript: { chunks, gaps: [], segments: list }, warnings: [] } } }), config, environment: environment() }).look(file, { target: 't.mp4' }, {})
  assert.ok((await look(segments)).lines.includes('说话人编号只在各自的转写分段内有效（每段约 10 分钟），跨分段的相同编号不表示同一说话人'))
  assert.ok(!(await look(segments.slice(0, 2))).lines.some(line => line.startsWith('说话人编号')))
})

test('feat#293 按重叠部分统一过编号时写明统一方式，并列出没有可对齐句子的分段边界', async () => {
  const long = { ...VIDEO, durationSec: 1800 }
  const chunks = [0, 540, 1080, 1620].map((start, index) => ({ index, start, end: Math.min(1800, start + 540), status: 'ok', engine: 'moss', destination: '本机', ...(index ? { lead: 60 } : {}) }))
  const segments = [{ start: 10, end: 14, text: '你好', speaker: 'S1' }, { start: 20, end: 24, text: '你好', speaker: 'S2' }, { start: 610, end: 614, text: '接着说', speaker: 'S1' }, { start: 1200, end: 1204, text: '再说', speaker: 'S3' }]
  const look = boundaries => createAv({ media: fakeMedia({ metadata: long, overview: { manifest: { transcript: { chunks, gaps: [], segments, speakerAlignment: { boundaries } }, warnings: [] } } }), config, environment: environment() }).look(file, { target: 't.mp4' }, {})
  const all = [{ at: 540, lead: true, linked: 2 }, { at: 1080, lead: true, linked: 1 }, { at: 1620, lead: true, linked: 2 }]
  assert.ok((await look(all)).lines.includes('说话人编号已按相邻转写分段重叠部分的句子统一，在重叠部分未发言的说话人在下一分段可能使用新编号'))
  const loose = [{ at: 540, lead: true, linked: 2 }, { at: 1080, lead: true, linked: 0 }, { at: 1620, lead: false, linked: 0 }]
  assert.ok((await look(loose)).lines.includes('说话人编号已按相邻转写分段重叠部分的句子统一，在重叠部分未发言的说话人在下一分段可能使用新编号；2 处分段边界（18:00、27:00）没有可对齐的句子，边界之后的新编号可能是已出现过的说话人'))
  // feat#300：两人对话里按排除法补齐的边界写明是推断的。
  const guessed = [{ at: 540, lead: true, linked: 1, inferred: 1 }, { at: 1080, lead: true, linked: 2 }, { at: 1620, lead: true, linked: 1, inferred: 1 }]
  assert.ok((await look(guessed)).lines.includes('说话人编号已按相邻转写分段重叠部分的句子统一；全程每段最多两人，2 处分段边界（9:00、27:00）只有一人在重叠部分有可对齐的句子，另一人按排除法视为同一说话人'))
})

test('仅探测写明不指定 engine 时默认用哪个引擎，实际引擎还看运行位置，并说明 parakeet 不支持中文', async () => {
  const av = createAv({ media: fakeMedia(), config, environment: environment() })
  const tail = '，按运行位置、电源和网络可能改用其他引擎，look 的结果会写明实际使用的引擎；parakeet 仅支持英语和其他欧洲语言，不支持中文'
  assert.ok((await av.look(file, { target: 't.mp4', dryRun: true }, {})).lines.includes(`未指定 engine 时默认使用 moss${tail}`))
  assert.ok((await av.look(file, { target: 't.mp4', dryRun: true, language: 'de' }, {})).lines.includes(`未指定 engine 时默认使用 parakeet（language=de）${tail}`))
})

test('只下载音频的结果：写明只有音频，文件按音频记，下一步对原链接调用 look 转写', async () => {
  const media = fakeMedia({ downloadPath: '/cache/dl/media.m4a' })
  const download = media.download
  media.download = async args => ({ ...(await download(args)), audio: true, height: null, retention: '下载的音频保留 24 小时。' })
  const url = 'https://www.bilibili.com/video/BV1audio'
  const result = await createAv({ media, config, environment: environment(), sources: { record: async () => {} } }).fetch(url, { target: url, focus: 'audio' }, {})
  assert.equal(result.lines[0], '时长 1:00，仅音频，1 KB')
  assert.deepEqual(result.ui.files.map(file => file.role), ['audio'])
  assert.deepEqual(result.next, [`look(target=${JSON.stringify(url)}) 转写已下载的音频（复用缓存）`])
  assert.deepEqual(media.find('download')[1], { url, focus: 'audio', reuse: false })
})

test('混合说话人标注中无编号的句子不加前缀', async () => {
  const segments = TEN.slice(0, 3).map((s, i) => ({ ...s, speaker: ['S1', 'S2'][i] }))
  const media = fakeMedia({ overview: { manifest: { transcript: { chunks: CHUNK, gaps: [], segments } } } })
  const result = await createAv({ media, config, environment: environment() }).look(file, { target: 't.mp4' }, {})
  assert.match(result.material[1], /S1：.*\n.*S2：.*\n\[0:20-0:30\] 甲乙/)
})

test('同一秒内多句转写的续读位置逐次推进，能读到尾声', async () => {
  const segments = [0.1, 0.8, 0.8].map((start, i) => ({ start, end: 1, text: '甲乙丙'[i].repeat(70) }))
  segments.push({ start: 40, end: 41, text: '尾声' })
  const transcript = { chunks: CHUNK, gaps: [], segments }
  const media = fakeMedia({ overview: { manifest: { transcript } } })
  media.transcribe = async () => ({ manifest: { transcript }, estimatedCostYuan: 0, destinations: ['本机'] })
  const av = createAv({ media, config: small, environment: environment() })
  const args = { target: 't.mp4' }
  let result = await av.look(file, args, {})
  for (const expected of ['乙', '丙']) {
    result = await av.zoom(file, parseAnchor(nextCall(result.next[0]).at), args, {})
    assert.ok(result.material[1].includes(expected.repeat(70)), result.material[1])
  }
  assert.match(result.material[1], /尾声/)
  assert.ok(!result.next.some(step => step.includes('继续读取')))
})

test('画面早于音轨结束时只抽取交集帧并保留尾段音频', async () => {
  for (const [at, start, end] of [['0:49-0:55', 49, 55], ['0:57', 57, 60]]) {
    const media = fakeMedia({ metadata: { ...VIDEO, durationSec: 60, videoStreams: [{ ...VIDEO.videoStreams[0], durationSec: 50 }] } })
    const result = await createAv({ media, config, environment: environment() }).zoom(file, parseAnchor(at), { target: 't.mp4' }, {})
    assert.equal(media.find('zoom')?.[1].end, start < 50 ? 50 : undefined)
    assert.equal(Boolean(media.find('zoom')), start < 50)
    const audio = media.find('transcribe')[1]
    assert.deepEqual([audio.start, audio.end], [start, end])
    assert.match(result.lines.join(' '), /画面.*结束/)
  }
})

test('超长音轨搜索片段在预算内保留时间与关键词', async () => {
  const media = fakeMedia({ transcript: true, located: { windows: [{ start: 1, end: 31, text: '甲'.repeat(8000) + 'closing' }], warnings: [] } })
  const result = await createAv({ media, config: small, environment: environment() }).find(file, 'closing', { target: 't.mp4' }, {})
  assert.ok(result.material.join('\n').length <= 100)
  assert.match(result.material.join(' '), /0:01-0:31.*closing/)
  assert.equal(result.partial, true)
  assert.match(result.lines.join(' '), /未完整/)
})
