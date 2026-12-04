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
        files: { markdown: '/cache/timeline.md', srt: '/cache/transcript.srt' }, estimatedCostYuan: 0, destinations: ['本机'], processingComplete: true, ...overview,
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
  assert.ok(result.next.some(step => nextCall(step)?.name==='look_zoom' && nextCall(step).target==='t.mp4'))
  assert.ok(result.next.some(step => step.includes('look_find')))
})

test('用电池有网：概览先走云端，并写明', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment({ power: 'battery' }) }).look(file, { target: 't.mp4' }, {})
  const [, args] = media.find('overview')
  assert.equal(args.prefer, 'mimo')
  assert.ok(args.fallback.includes('moss'))
  assert.ok(result.lines.some(line => line.includes('电池供电')))
})

test('云端没成功退回本地时写明会耗电', async () => {
  const media = fakeMedia()
  const result = await createAv({ media, config, environment: environment({ power: 'battery' }) }).look(file, { target: 't.mp4' }, {})
  assert.ok(result.lines.some(line => line.includes('mimo 未成功，已改用') && line.includes('耗电')))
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
