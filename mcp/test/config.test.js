import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig, DEFAULT_ASR_MODELS, DEFAULT_OCR_PRICES } from '../../lib/config.js'
import { windowsExecutable } from '../../lib/windows.js'
import { loadLookConfig, overlayConfig, readSharedConfig, resolveLookConfig } from '../../lib/look/config.js'

async function home() {
  return tempDir('media-look-home-')
}

const load = (dir, env = {}) => loadLookConfig({ home: dir, env, Schema })

// 默认浏览器路径按文件是否存在来定，这里假定只装了 /Applications 下的 Chrome，结果不随本机变化。
const resolveWeb = web => resolveLookConfig({ web }, { Schema, home: '/fixture', dataDir: '/fixture/data', file: '/fixture/config.json', exists: path => path === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' })
test('文件夹元数据并发默认 4，可设置正整数，拒绝无效并发数', () => {
  const resolve = folder => resolveLookConfig({ look: { folder } }, { Schema, home: '/fixture', dataDir: '/fixture/data', file: '/fixture/config.json' })
  assert.equal(resolve({}).look.folder.metadataConcurrency, 4)
  for (const metadataConcurrency of [1, 2, 8]) assert.equal(resolve({ metadataConcurrency }).look.folder.metadataConcurrency, metadataConcurrency)
  for (const metadataConcurrency of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '4']) {
    assert.throws(() => resolve({ metadataConcurrency }), error => error.code === 'bad_config' && /metadataConcurrency/.test(error.message))
  }
})

test('网页配置补全请求、缓存、Chrome 和 Ego 的预算与默认值', () => {
  assert.deepEqual(resolveWeb({}).web, {
    timeoutSeconds: 15, maxPageMB: 10, extractTimeoutSeconds: 20, maxDownloadMB: 200, maxRedirects: 5, allowFakeIpRange: true, allowedPorts: [80, 443],
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 media-look/0.1',
    minTextChars: 200, cacheMinutes: 60, siteMemoryDays: 7, cookies: [],
    chrome: { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', maxBrowsers: 2, pageTimeoutSeconds: 30, viewportWidth: 1280, maxScreenshotHeight: 16384 },
    ego: { command: '/fixture/.local/bin/ego-browser', sites: [], timeoutSeconds: 60 },
    archive: { enabled: false, maxPerDay: 20, timeoutSeconds: 15 },
    social: { enabled: false, sites: [], maxPerMinute: 6 },
  })
})
test('网页配置拒绝无效端口、cookie 范围、路径和拼错的字段', () => {
  for (const port of [0, 70000, 80.5]) assert.throws(() => resolveWeb({ allowedPorts: [port] }), e => e.code === 'bad_config' && /allowedPorts/.test(e.message))
  for (const [web, field] of [
    [{ cookies: [{ hosts: [], file: '/fixture/cookies' }] }, 'hosts'],
    [{ cookies: [{ hosts: ['example.com'], file: 'x' }] }, 'file'],
    [{ cookies: [{ hosts: ['https://example.com'], file: '/fixture/cookies' }] }, 'hosts'],
    [{ cookies: [{ hosts: ['example.com'], file: '/fixture/cookies', files: 1 }] }, 'files'],
    [{ chrome: { path: 'chrome' } }, 'chrome.path'], [{ chrome: { maxBrowsers: 1.5 } }, 'maxBrowsers'],
    [{ ego: { command: 'ego-browser' } }, 'ego.command'], [{ cacheMinute: 1 }, 'web.cacheMinute'],
  ]) assert.throws(() => resolveWeb(web), e => e.code === 'bad_config' && e.message.includes(field), field)
})
test('网页 cookie 副本和 Ego 命令展开波浪号但不读取文件', () => {
  const c = resolveWeb({ cookies: [{ hosts: ['example.com'], file: '~/private/test.cookies' }], ego: { command: '~/bin/ego-browser' } })
  assert.equal(c.web.cookies[0].file, '/fixture/private/test.cookies')
  assert.equal(c.web.ego.command, '/fixture/bin/ego-browser')
})
test('网页存档默认关闭，限次必须为正整数，拒绝拼写错误的存档字段', () => {
  assert.equal(resolveWeb({}).web.archive.enabled,false)
  assert.equal(resolveWeb({ allowFakeIpRange: false }).web.allowFakeIpRange, false)
  for(const maxPerDay of [0,-1,1.5]) assert.throws(()=>resolveWeb({archive:{maxPerDay}}),e=>e.code==='bad_config' && /maxPerDay/.test(e.message))
  assert.throws(()=>resolveWeb({archive:{enable:true}}),e=>e.code==='bad_config' && /archive.enable/.test(e.message))
})
test('微博、小红书读取默认关闭、不选网站、每分钟 6 次，上限 30；拒绝未知网站、重复、空元素、超出 1–30 的整数和拼错的字段', () => {
  assert.deepEqual(resolveWeb({ social: { enabled: true, sites: ['xiaohongshu', 'weibo'], maxPerMinute: 2 } }).web.social, { enabled: true, sites: ['xiaohongshu', 'weibo'], maxPerMinute: 2 })
  assert.equal(resolveWeb({ social: { maxPerMinute: 30 } }).web.social.maxPerMinute, 30)
  for (const [social, field] of [[{ sites: ['twitter'] }, 'web.social.sites'], [{ sites: ['weibo', 'weibo'] }, 'web.social.sites 中的网站不能重复'], [{ sites: [null] }, 'web.social.sites'],
    [{ maxPerMinute: 0 }, 'maxPerMinute'], [{ maxPerMinute: 1.5 }, 'web.social.maxPerMinute 必须是 1–30 的整数'], [{ maxPerMinute: 31 }, 'maxPerMinute'], [{ maxPerMinute: 1e9 }, 'maxPerMinute'],
    [{ enabled: 'yes' }, 'enabled'], [{ enable: true }, 'web.social.enable']]) {
    assert.throws(() => resolveWeb({ social }), e => e.code === 'bad_config' && e.message.includes(field), JSON.stringify(social))
  }
})
test('两个入口都认 web.social：MCP 入口读 config.json，DSH 入口在它上面叠加 cordis 里的配置', async () => {
  const dir = await home()
  await mkdir(join(dir, '.media-look'))
  await writeFile(join(dir, '.media-look/config.json'), JSON.stringify({ web: { social: { enabled: true, sites: ['weibo'] } } }))
  assert.deepEqual((await load(dir)).web.social, { enabled: true, sites: ['weibo'], maxPerMinute: 6 })
  const shared = await readSharedConfig({ home: dir, env: {} })
  const dsh = cordis => resolveLookConfig(overlayConfig(shared.raw, cordis, shared.file), { Schema, home: dir, ...shared })
  assert.deepEqual(dsh({ web: { social: { sites: ['weibo', 'xiaohongshu'], maxPerMinute: 3 } } }).web.social, { enabled: true, sites: ['weibo', 'xiaohongshu'], maxPerMinute: 3 })
  assert.throws(() => dsh({ web: { social: { maxPerMinut: 3 } } }), e => e.code === 'bad_config' && e.message.includes('web.social.maxPerMinut'))
})

test('没有配置文件时用默认值，缓存放在数据目录下', async () => {
  const dir = await home()
  const config = await load(dir)
  assert.equal(config.dataDir, join(dir, '.media-look'))
  assert.equal(config.cache.dir, join(dir, '.media-look/cache'))
  assert.deepEqual(config.mcp.allowedRoots, [dir])
  assert.equal(config.mcp.waitSeconds, 40)
  assert.equal(config.look.image.maxEdge, 1568)
  assert.equal(config.look.budget.lookImages, 4)
  assert.equal(config.look.detail, 'brief')
  assert.equal(config.router.power, 'auto')
  assert.equal(config.router.cloudAsr, 'gemini')
  assert.ok(config.deniedPaths.includes(join(dir, '.dsh/.credentials.yaml')))
  assert.ok(config.deniedPaths.includes(join(dir, '.media-look/private')))
  assert.equal(config.keysFile, join(dir, '.media-look/private/keys.env'))
})

test('配置文件覆盖默认值且路径展开波浪号', async () => {
  const dir = await home()
  await mkdir(join(dir, '.media-look'))
  await writeFile(join(dir, '.media-look/config.json'), JSON.stringify({ mcp: { allowedRoots: ['~/Pictures', '/tmp'], waitSeconds: 20 }, look: { image: { maxEdge: 1024 } }, download: { cookiesFile: '~/.media-look/private/b.txt' } }))
  const config = await load(dir)
  assert.deepEqual(config.mcp.allowedRoots, [join(dir, 'Pictures'), '/tmp'])
  assert.equal(config.mcp.waitSeconds, 20)
  assert.equal(config.look.image.maxEdge, 1024)
  assert.equal(config.look.image.maxPixels, 1600000)
  assert.equal(config.download.cookiesFile, join(dir, '.media-look/private/b.txt'))
})

test('显式缓存和下载目录统一展开主目录，Windows 支持两种分隔符', () => {
  for (const [platform, home, cacheDir, downloadDir, expectedCache, expectedDownload] of [
    ['darwin', '/fixture/user', '~/cache', '~/downloads', '/fixture/user/cache', '/fixture/user/downloads'],
    ['darwin', '/fixture/user', '~', '~', '/fixture/user', '/fixture/user'],
    ['win32', 'C:\\Users\\Sample', '~\\cache', '~\\downloads', 'C:\\Users\\Sample\\cache', 'C:\\Users\\Sample\\downloads'],
    ['win32', 'C:\\Users\\Sample', '~/cache', '~/downloads', 'C:\\Users\\Sample\\cache', 'C:\\Users\\Sample\\downloads'],
    ['win32', 'C:\\Users\\Sample', '~', '~', 'C:\\Users\\Sample', 'C:\\Users\\Sample'],
  ]) {
    const config = resolveLookConfig({ cache: { dir: cacheDir }, download: { dir: downloadDir } }, {
      Schema, home, dataDir: home, file: 'fixture', platform, env: {}, exists: () => false,
    })
    assert.equal(config.cache.dir, expectedCache)
    assert.equal(config.download.dir, expectedDownload)
  }
})

test('缓存和下载目录保留相对路径语义，空下载目录保留默认位置', () => {
  const resolve = raw => resolveLookConfig(raw, { Schema, home: '/fixture/user', dataDir: '/fixture/data', file: 'fixture', cwd: '/fixture/work', platform: 'darwin' })
  for (const field of ['cache', 'download']) {
    assert.equal(resolve({ [field]: { dir: 'relative' } })[field].dir, '/fixture/work/relative')
  }
  const config = resolve({ cache: { dir: '/fixture/custom-cache' }, download: { dir: '' } })
  assert.equal(config.cache.dir, '/fixture/custom-cache')
  assert.equal(config.download.dir, '')
})

test('写错字段或类型不对时报 bad_config 并写明字段', async () => {
  const dir = await home()
  await mkdir(join(dir, '.media-look'))
  const write = value => writeFile(join(dir, '.media-look/config.json'), JSON.stringify(value))
  const rejects = async (value, text) => {
    await write(value)
    await assert.rejects(load(dir), error => error.code === 'bad_config' && error.message.includes(text), text)
  }
  await rejects({ mcp: { waitSecond: 40 } }, 'mcp.waitSecond')
  await rejects({ look: { imgae: {} } }, 'look.imgae')
  await rejects({ mcp: { waitSeconds: '40' } }, 'waitSeconds')
  await rejects({ look: { image: { jpegQuality: 101 } } }, 'look.image')
  await rejects({ router: { power: 'solar' } }, 'power')
  await rejects({ router: { cloudAsr: 'moss' } }, 'router.cloudAsr')
  await rejects({ mcp: { allowedRoots: ['relative/dir'] } }, 'mcp.allowedRoots')
  await rejects({ frames: { dedupePixelDelt: 3 } }, 'frames.dedupePixelDelt')
  await rejects({ frames: { dedupePixelDelta: 256 } }, '抽帧阈值')
  await rejects({ frames: { dedupeMaxChangedPixels: 1.5 } }, '抽帧阈值')
  await writeFile(join(dir, '.media-look/config.json'), '{ not json')
  await assert.rejects(load(dir), error => error.code === 'bad_config' && error.message.includes('config.json'))
})

test('MEDIA_LOOK_HOME 换数据目录', async () => {
  const dir = await home()
  const other = await home()
  await writeFile(join(other, 'config.json'), JSON.stringify({ mcp: { waitSeconds: 5 } }))
  const config = await load(dir, { MEDIA_LOOK_HOME: other })
  assert.equal(config.dataDir, other)
  assert.equal(config.mcp.waitSeconds, 5)
  assert.equal(config.cache.dir, join(other, 'cache'))
  assert.equal(config.keysFile, join(other, 'private/keys.env'))
  assert.ok(config.deniedPaths.includes(join(other, 'private')))
})

test('DSH 的 cordis 配置叠在 config.json 上面', async () => {
  const dir = await home()
  await mkdir(join(dir, '.media-look'))
  await writeFile(join(dir, '.media-look/config.json'), JSON.stringify({ cloud: { maxCostPerDay: 3 }, maxTextChars: 9000 }))
  const shared = await readSharedConfig({ home: dir, env: {} })
  const merged = { ...shared.raw, maxTextChars: 7000 }
  const config = resolveLookConfig(merged, { Schema, home: dir, ...shared })
  assert.equal(config.cloud.maxCostPerDay, 3)
  assert.equal(config.maxTextChars, 7000)
})

test('路径和主机名列表里的元素不是字符串时，加载时报 bad_config 并写明字段', () => {
  const resolve = raw => resolveLookConfig(raw, { Schema, home: '/fixture', dataDir: '/fixture/data', file: 'fixture' })
  const cases = [
    ['allowedRoots', value => ({ allowedRoots: value })], ['mcp.allowedRoots', value => ({ mcp: { allowedRoots: value } })],
    ['deniedPaths', value => ({ deniedPaths: value })], ['defaultDeniedPathExceptions', value => ({ defaultDeniedPathExceptions: value })], ['download.allowedHosts', value => ({ download: { allowedHosts: value } })],
    ['web.ego.sites', value => ({ web: { ego: { sites: value } } })], ['web.cookies.hosts', value => ({ web: { cookies: [{ hosts: value, file: '/fixture/cookies' }] } })],
  ]
  for (const [field, build] of cases) {
    const value = field.endsWith('Hosts') || field.endsWith('sites') || field.endsWith('hosts') ? 'example.com' : '/ok'
    for (const list of [[null], [1], [value, null]]) {
      assert.throws(() => resolve(build(list)), e => e.code === 'bad_config' && e.message.includes(field.split('.').at(-1)), field + JSON.stringify(list))
    }
  }
})

test('DSH 入口的两层各自换成现在的写法再叠加：同一个设置不论写在新位置还是旧位置，cordis 的都盖过 config.json 的', () => {
  const resolve = (file, cordis) => resolveLookConfig(overlayConfig(file, cordis, 'fixture'), { Schema, home: '/fixture', dataDir: '/fixture/data', file: 'fixture' })
  for (const [file, cordis] of [
    [{ ocr: { layout: { maxTokens: 1024 } } }, { ocr: { layout: { maxTokens: 2048 } } }],
    [{ ocr: { layout: { lighton: { maxTokens: 1024 } } } }, { ocr: { layout: { maxTokens: 2048 } } }],
    [{ ocr: { layout: { maxTokens: 1024 } } }, { ocr: { layout: { lighton: { maxTokens: 2048 } } } }],
  ]) assert.equal(resolve(file, cordis).ocr.layout.lighton.maxTokens, 2048, JSON.stringify({ file, cordis }))
  // 同一层里新旧位置都写了时仍以新位置为准。
  assert.equal(resolve({ ocr: { layout: { maxTokens: 1024, lighton: { maxTokens: 512 } } } }, {}).ocr.layout.lighton.maxTokens, 512)
  assert.equal(resolve({ ocr: { layout: { runLocation: 'cloud' } } }, { ocr: { layout: { preference: 'local' } } }).ocr.layout.runLocation, 'local')
  assert.throws(() => overlayConfig({}, { ocr: { layout: { preference: 'remote' } } }, 'fixture'), e => e.code === 'bad_config' && /^fixture 有误：.*ocr\.layout\.runLocation/.test(e.message))
})

test('cordis 里只写 `lighton:`（读出来是 null）时保留 config.json 里整组设置；叶子字段写 null 照旧替换', () => {
  const resolve = (file, cordis) => resolveLookConfig(overlayConfig(file, cordis, 'fixture'), { Schema, home: '/fixture', dataDir: '/fixture/data', file: 'fixture' })
  const file = { ocr: { layout: { lighton: { maxTokens: 1024 } } } }
  assert.equal(resolve(file, { ocr: { layout: { lighton: null } } }).ocr.layout.lighton.maxTokens, 1024)
  assert.equal(resolve(file, { ocr: { layout: null } }).ocr.layout.lighton.maxTokens, 1024)
  assert.equal(resolve(file, { ocr: null }).ocr.layout.lighton.maxTokens, 1024)
  assert.equal(resolve(file, { ocr: { layout: { lighton: { maxTokens: 2048 } } } }).ocr.layout.lighton.maxTokens, 2048)
  const price = { vision: { openai: { yuanPerMillionInputTokens: 3 } } }
  assert.equal(resolve(price, {}).vision.openai.yuanPerMillionInputTokens, 3)
  assert.equal(resolve(price, { vision: { openai: { yuanPerMillionInputTokens: null } } }).vision.openai.yuanPerMillionInputTokens, null)
})

test('文档、OCR和速度预算有完整默认值，测试主目录决定专用路径', async () => {
  const dir = await home(), c = await load(dir)
  assert.deepEqual(c.doc, {maxPages:1000,maxZipEntries:10000,maxUnzippedMB:512,maxXmlMB:16,renderDpi:144,textChunkChars:3000,encodingMinScore:0.6,sheetPreviewRows:30,maxCells:200000,maxWorkbookCells:1000000,office:{kit:'/Applications/DeepSeek Harness.app/Contents/Resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/libreoffice-kit/lib/index.js',timeoutSeconds:120,automation:true}})
  assert.deepEqual(c.ocr.local,{python:join(dir,'.media-look/ocr/venv/bin/python'),modelsDir:join(dir,'.media-look/ocr/paddlex'),engine:'onnxruntime',model:'small',retryModel:'small',idleSeconds:300,timeoutSeconds:120})
  assert.equal(c.ocr.maxPagesPerCall,50); assert.equal(c.ocr.maxInputPixels,16000000)
  assert.equal(c.ocr.minScore,0.6);assert.equal(c.ocr.lowScoreRatio,0.3)
  assert.equal(c.ocr.batteryCloudFirst,true);assert.equal(c.ocr.pluggedCloudWhenSlow,true)
  assert.equal(c.ocr.cloud.gemini.model,'gemini-3.1-flash-lite')
  assert.equal(c.router.slowSeconds,40);assert.equal(c.router.speedSamples,5);assert.equal(c.router.pluggedCloudWhenSlow,true)
})
test('拒绝旧凭据字段、无效文档预算、OCR设置和相对路径', async () => {
  const dir=await home(), resolve=raw=>resolveLookConfig(raw,{Schema,home:dir,dataDir:dir,file:'test-config.json'})
  for(const [raw,field] of [[{mcp:{keysFile:'/old'}},'已改名'],[{doc:{maxPages:-1}},'maxPages'],[{doc:{maxCells:1.5}},'maxCells'],[{doc:{maxXmlMB:0.5}},'maxXmlMB'],[{doc:{encodingMinScore:2}},'encodingMinScore'],[{doc:{office:{kit:'relative'}}},'office.kit'],[{ocr:{maxPagesPerCall:2.3}},'maxPagesPerCall'],[{ocr:{lowScoreRatio:1.1}},'lowScoreRatio'],[{ocr:{local:{engine:'auto'}}},'engine'],[{ocr:{local:{python:'relative'}}},'python'],[{router:{speedSamples:1.1}},'speedSamples']])
    assert.throws(()=>resolve(raw),e=>e.code==='bad_config'&&e.message.includes(field),field)
  const c=resolve({keysFile:'~/special/keys.env',ocr:{local:{modelsDir:'~/models'}}})
  assert.equal(c.ocr.local.modelsDir,join(dir,'models'))
  assert.ok(c.deniedPaths.includes(join(dir,'special/keys.env')))
})

test('版面解析默认先本机，在线一级默认 Gemini；未设置路径时本机 OCR 的各个环境跟随 MEDIA_LOOK_HOME', async () => {
  const dir=await home()
  const layoutIn=data=>({
    enabled:true, runLocation:'auto', engines:['paddle-vl','lighton'], idleSeconds:300,
    lighton:{python:join(data,'ocr/vlm-venv/bin/python'), modelsDir:join(data,'ocr/models/LightOnOCR-3-0.8B'), maxTokens:3072, temperature:0.2, topP:0.9, timeoutSeconds:240},
    'paddle-vl':{python:join(data,'ocr/paddle-vl/venv/bin/python'), serverPython:join(data,'ocr/vlm-venv/bin/python'),
      modelDir:join(data,'ocr/paddle-vl/models/PaddleOCR-VL-1.8'), layoutModelDir:join(data,'ocr/paddle-vl/models/PP-DocLayoutV3'),
      maxConcurrentBlocks:4, chart:false, maxEdge:2048, maxBlockTokens:4096, truncatedRetries:1, timeoutSeconds:240, startupTimeoutSeconds:120},
  })
  assert.deepEqual((await load(dir)).ocr.layout,layoutIn(join(dir,'.media-look')))
  // 配置定义里的默认值（DSH 的插件配置和门槛脚本从这里取）也是 1.8 的目录。
  assert.equal(createConfig(Schema).resolveConfig({}).ocr.layout['paddle-vl'].modelDir,'~/.media-look/ocr/paddle-vl/models/PaddleOCR-VL-1.8')
  const c=await load(dir,{MEDIA_LOOK_HOME:'~/alternate-look'})
  assert.deepEqual(c.ocr.layout,layoutIn(join(dir,'alternate-look')))
  assert.equal(c.ocr.local.python,join(dir,'alternate-look/ocr/venv/bin/python'))
  assert.equal(c.ocr.cloud.provider,'gemini')
  assert.deepEqual(c.ocr.cloud.openai,{baseURL:'https://api.openai.com/v1',model:'gpt-6.1-terra',keyEnv:'OPENAI_API_KEY',reasoningEffort:'none',maxOutputTokens:16384,yuanPerPage:0.15,prices:DEFAULT_OCR_PRICES.openai})
  assert.deepEqual(c.ocr.cloud.gemini.prices,DEFAULT_OCR_PRICES.gemini)
  assert.equal(c.ocr.cloud.gemini.maxOutputTokens,16384)
})

test('本地首选、官方 OpenAI 的模型和人民币预算可以分别配置，保留原有 Gemini 字段；可选模型按表校验并联动单价', async () => {
  const dir=await home()
  const c=resolveLookConfig({ocr:{layout:{runLocation:'local',enabled:false,lighton:{python:'~/venvs/vlm/bin/python',modelsDir:'/models/LightOn',maxTokens:2048,temperature:0,topP:1,timeoutSeconds:400}},
    cloud:{provider:'openai',openai:{model:'gpt-6.1-sol',reasoningEffort:'low',yuanPerPage:0.38},gemini:{model:'gemini-3.5-flash'}}}},
    {Schema,home:dir,dataDir:join(dir,'elsewhere'),file:'test.json'})
  assert.deepEqual([c.ocr.layout.runLocation,c.ocr.layout.enabled],['local',false])
  assert.deepEqual(c.ocr.layout.lighton,{python:join(dir,'venvs/vlm/bin/python'),modelsDir:'/models/LightOn',maxTokens:2048,temperature:0,topP:1,timeoutSeconds:400})
  const {openai,gemini}=c.ocr.cloud
  assert.deepEqual([c.ocr.cloud.provider,openai.model,openai.reasoningEffort,openai.yuanPerPage,gemini.model,gemini.yuanPerPage],
    ['openai','gpt-6.1-sol','low',0.38,'gemini-3.5-flash',0.24])
  const unedited=resolveLookConfig({},{Schema,home:dir,dataDir:dir,file:'test.json'})
  assert.equal(unedited.ocr.cloud.openai.prices['gpt-6.1-sol'],0.36)
  const pricedSol=resolveLookConfig({ocr:{cloud:{openai:{model:'gpt-6.1-sol'}}}},{Schema,home:dir,dataDir:dir,file:'test.json'})
  assert.equal(pricedSol.ocr.cloud.openai.yuanPerPage,0.36)
  assert.deepEqual(unedited.asr.openai.models,DEFAULT_ASR_MODELS.openai)
  assert.deepEqual(unedited.asr.mimo.models,DEFAULT_ASR_MODELS.mimo)
  assert.deepEqual(unedited.asr.gemini.models,DEFAULT_ASR_MODELS.gemini)
  assert.deepEqual(unedited.asr['moss-pro'].models,DEFAULT_ASR_MODELS['moss-pro'])
  const diarize=resolveLookConfig({asr:{openai:{model:'gpt-4o-transcribe-diarize'}}},{Schema,home:dir,dataDir:dir,file:'test.json'})
  assert.equal(diarize.asr.openai.yuanPerMinute,0.048)
  assert.equal(resolveLookConfig({},{Schema,home:dir,dataDir:dir,file:'test.json'}).asr.openai.yuanPerMinute,0.036)
  assert.throws(()=>resolveLookConfig({asr:{openai:{model:'whisper-1'}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('asr.openai.model'))
  assert.throws(()=>resolveLookConfig({asr:{mimo:{model:'unknown'}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('asr.mimo.model'))
  assert.throws(()=>resolveLookConfig({asr:{openai:{models:{'gpt-transcribe':{yuanPerMinute:0.04,yuanPerMinut:1}}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('yuanPerMinut'))
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{gemini:{model:'unpriced-gemini'}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('ocr.cloud.gemini.model'))
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{gemini:{prices:{'gemini-x':0}}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('prices'))
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{openai:{prices:{'gpt-x':Infinity}}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('prices'))
})

test('旧的 ocr.layout.preference 读成运行位置：local-first 是自动，cloud-first 是云端优先，同时写了 runLocation 时以它为准；旧的 dsh.keys 可读取并忽略，dsh.keySource 照常生效，dsh 字段拼写错误仍报错',async()=>{
  const dir=await home()
  const layout=raw=>resolveLookConfig({ocr:{layout:raw}},{Schema,home:dir,dataDir:dir,file:'test.json'}).ocr.layout
  assert.deepEqual(['local-first','local','cloud-first'].map(preference=>layout({preference}).runLocation),['auto','local','cloud'])
  assert.equal('preference' in layout({preference:'local'}),false)
  assert.equal(layout({preference:'local',runLocation:'cloud'}).runLocation,'cloud')
  assert.throws(()=>layout({preference:'remote'}),e=>e.code==='bad_config'&&/ocr\.layout\.runLocation/.test(e.message))
  const empty=resolveLookConfig({},{Schema,home:dir,dataDir:dir,file:'test.json'})
  assert.deepEqual(empty.dsh,{keySource:'models'})
  const legacy=resolveLookConfig({dsh:{keys:{gemini:'GOOGLE-KEY',mimo:'XIAOMI_API_KEY'}}},{Schema,home:dir,dataDir:dir,file:'test.json'})
  assert.deepEqual(legacy.dsh,{keySource:'models'})
  assert.deepEqual(resolveLookConfig({dsh:{keys:{mimo:'XIAOMI_API_KEY'},keySource:'file'}},{Schema,home:dir,dataDir:dir,file:'test.json'}).dsh,{keySource:'file'})
  for(const keySource of ['keys','FILE','',1]) assert.throws(()=>resolveLookConfig({dsh:{keySource}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&/keySource/.test(e.message),String(keySource))
  assert.throws(()=>resolveLookConfig({dsh:{keySourc:1}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&/无法识别.*dsh/.test(e.message))
  assert.throws(()=>resolveLookConfig({dsh:{keys:{gemini:'X'},keySourc:1}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&/无法识别.*dsh/.test(e.message))
})

test('按引擎分组前直接写在 ocr.layout 下的 LightOnOCR-3 字段读进 ocr.layout.lighton；两处都写了时以 lighton 为准',()=>{
  const layout=raw=>resolveLookConfig({ocr:{layout:raw}},{Schema,home:'/fixture',dataDir:'/fixture/data',file:'test.json'}).ocr.layout
  const flat={python:'~/venvs/vlm/bin/python',modelsDir:'/models/LightOn',maxTokens:2048,temperature:0,topP:1,timeoutSeconds:400}
  const legacy=layout({enabled:false,preference:'local',...flat})
  assert.deepEqual(legacy.lighton,{...flat,python:'/fixture/venvs/vlm/bin/python'})
  assert.deepEqual([legacy.enabled,legacy.runLocation],[false,'local'])
  for(const name of Object.keys(flat)) assert.equal(Object.hasOwn(legacy,name),false,name)
  assert.deepEqual(layout({...flat,lighton:{modelsDir:'/models/LightOn-new',maxTokens:1024}}).lighton,
    {...flat,python:'/fixture/venvs/vlm/bin/python',modelsDir:'/models/LightOn-new',maxTokens:1024})
  const defaults={python:'/fixture/data/ocr/vlm-venv/bin/python',modelsDir:'/fixture/data/ocr/models/LightOnOCR-3-0.8B',maxTokens:3072,temperature:0.2,topP:0.9,timeoutSeconds:240}
  assert.deepEqual(layout({maxTokens:2048}).lighton,{...defaults,maxTokens:2048})
  // YAML 里只写了「lighton:」时值是 null，和没写一样。
  assert.deepEqual(layout({lighton:null}).lighton,defaults)
  assert.deepEqual(layout({lighton:null,maxTokens:2048,python:'~/venvs/vlm/bin/python'}).lighton,{...defaults,maxTokens:2048,python:'/fixture/venvs/vlm/bin/python'})
})

test('PaddleOCR-VL 的解释器和模型目录写了就展开 ~/，照写的用（写的是上一版 1.6 的目录也不改），没写的仍在数据目录下；边界值可以使用',()=>{
  const layout=raw=>resolveLookConfig({ocr:{layout:raw}},{Schema,home:'/fixture',dataDir:'/fixture/data',file:'test.json'}).ocr.layout
  const c=layout({engines:['lighton'],idleSeconds:60,'paddle-vl':{python:'~/pvl/bin/python',modelDir:'/models/PaddleOCR-VL-1.6',maxEdge:8192,maxBlockTokens:1,truncatedRetries:0,maxConcurrentBlocks:1,chart:true}})
  assert.deepEqual([c.engines,c.idleSeconds],[['lighton'],60])
  assert.deepEqual(c['paddle-vl'],{python:'/fixture/pvl/bin/python',serverPython:'/fixture/data/ocr/vlm-venv/bin/python',modelDir:'/models/PaddleOCR-VL-1.6',
    layoutModelDir:'/fixture/data/ocr/paddle-vl/models/PP-DocLayoutV3',maxConcurrentBlocks:1,chart:true,maxEdge:8192,maxBlockTokens:1,truncatedRetries:0,timeoutSeconds:240,startupTimeoutSeconds:120})
  const low=layout({'paddle-vl':{maxEdge:256,truncatedRetries:3}})['paddle-vl']
  assert.deepEqual([low.maxEdge,low.truncatedRetries,low.modelDir],[256,3,'/fixture/data/ocr/paddle-vl/models/PaddleOCR-VL-1.8'])
})

test('无效版面参数或云端页成本在读配置时指出具体字段',async()=>{
  const dir=await home()
  for(const [layout,field] of [
    [{preference:'auto'},'preference'],[{enabled:'yes'},'enabled'],[{idleSeconds:0},'ocr.layout.idleSeconds'],[{idleSeconds:1.5},'ocr.layout.idleSeconds'],
    [{engines:[]},'ocr.layout.engines'],[{engines:['lighton','lighton']},'ocr.layout.engines'],[{engines:['paddle-vl','tesseract']},'ocr.layout.engines'],[{engines:'lighton'},'ocr.layout.engines'],
    // YAML 里多写一个空的「-」或「~」，数组里就有 null。
    [{engines:[null]},'ocr.layout.engines'],[{engines:['lighton',null]},'ocr.layout.engines'],[{engines:[null,null]},'ocr.layout.engines'],
    // lighton 不是对象时，不论有没有旧写法的字段，报错都指向 lighton 本身。
    [{lighton:'x'},'ocr.layout.lighton'],[{lighton:'x',python:'/x/python'},'ocr.layout.lighton'],[{lighton:[],maxTokens:2048},'ocr.layout.lighton'],[{lighton:1,topP:0.5},'ocr.layout.lighton'],
    [{lighton:{python:'python3'}},'ocr.layout.lighton.python'],[{lighton:{modelsDir:'relative'}},'ocr.layout.lighton.modelsDir'],
    [{lighton:{maxTokens:1.5}},'ocr.layout.lighton.maxTokens'],[{lighton:{timeoutSeconds:0}},'ocr.layout.lighton.timeoutSeconds'],
    [{lighton:{temperature:-1}},'ocr.layout.lighton.temperature'],[{lighton:{temperature:Infinity}},'ocr.layout.lighton.temperature'],
    [{lighton:{topP:0}},'ocr.layout.lighton.topP'],[{lighton:{topP:1.1}},'ocr.layout.lighton.topP'],[{lighton:{topQ:1}},'ocr.layout.lighton.topQ'],
    [{python:'python3'},'python'],[{maxTokens:1.5},'maxTokens'],[{topP:1.1},'topP'],
    [{'paddle-vl':{maxConcurrentBlocks:0}},'maxConcurrentBlocks'],[{'paddle-vl':{maxConcurrentBlocks:2.5}},'maxConcurrentBlocks'],
    [{'paddle-vl':{maxEdge:255}},'maxEdge'],[{'paddle-vl':{maxEdge:8193}},'maxEdge'],[{'paddle-vl':{maxEdge:1024.5}},'maxEdge'],
    [{'paddle-vl':{maxBlockTokens:0}},'maxBlockTokens'],[{'paddle-vl':{maxBlockTokens:2048.5}},'maxBlockTokens'],
    [{'paddle-vl':{truncatedRetries:4}},'truncatedRetries'],[{'paddle-vl':{truncatedRetries:-1}},'truncatedRetries'],[{'paddle-vl':{truncatedRetries:0.5}},'truncatedRetries'],
    [{'paddle-vl':{timeoutSeconds:0}},'ocr.layout.paddle-vl.timeoutSeconds'],[{'paddle-vl':{startupTimeoutSeconds:1.5}},'startupTimeoutSeconds'],[{'paddle-vl':{chart:'yes'}},'chart'],
    [{'paddle-vl':{python:'python3'}},'ocr.layout.paddle-vl.python'],[{'paddle-vl':{serverPython:'bin/python'}},'serverPython'],
    [{'paddle-vl':{modelDir:'models'}},'modelDir'],[{'paddle-vl':{layoutModelDir:'models'}},'layoutModelDir'],[{'paddle-vl':{maxEdg:1}},'ocr.layout.paddle-vl.maxEdg'],
  ]){
    assert.throws(()=>resolveLookConfig({ocr:{layout}},{Schema,home:dir,dataDir:dir,file:'test.json'}),
      e=>e.code==='bad_config'&&e.message.includes(field),JSON.stringify(layout))
  }
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{provider:'unofficial'}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),
    e=>e.code==='bad_config'&&e.message.includes('provider'))
  for(const provider of ['gemini','openai']) for(const [name,value] of [
    ['model','  '],['keyEnv','OPENAI-KEY'],['baseURL','http://api.example.com/v1'],['maxOutputTokens',1.5],
    ['yuanPerPage',0],['yuanPerPage',-1],['yuanPerPage',Infinity],
  ]){
    assert.throws(()=>resolveLookConfig({ocr:{cloud:{[provider]:{[name]:value}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),
      e=>e.code==='bad_config'&&e.message.includes(name),provider+'.'+name)
  }
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{openai:{reasoningEffort:'max'}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),
    e=>e.code==='bad_config'&&e.message.includes('reasoningEffort'))
})

test('Windows 查找 App 的 LibreOffice 入口及系统浏览器，媒体工具由 PATH 查找', () => {
  const home = 'C:\\Users\\Sample'
  const kit = 'D:\\Apps\\DeepSeek Harness\\resources\\app.asar.unpacked\\dsh\\node_modules\\@deepseek-ai\\libreoffice-kit\\lib\\index.js'
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  const options = { Schema, home, dataDir: 'C:\\Media', file: 'config.json', platform: 'win32',
    execPath: 'D:\\Apps\\DeepSeek Harness\\DeepSeek Harness.exe',
    env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    exists: path => [kit, edge].includes(path),
  }
  const config = resolveLookConfig({}, options)
  assert.equal(config.doc.office.kit, kit)
  assert.equal(config.web.chrome.path, edge)
  assert.equal(config.ffmpegPath, 'ffmpeg')
  assert.equal(config.ffprobePath, 'ffprobe')
  assert.equal(config.download.command, 'yt-dlp')
  assert.equal(resolveLookConfig({}, { ...options, exists: () => false }).doc.office.kit, '')
  const explicit = resolveLookConfig({ doc: { office: { kit: 'E:\\kit\\lib\\index.js' } }, web: { chrome: { path: 'E:\\Browser\\chrome.exe' } } }, options)
  assert.equal(explicit.doc.office.kit, 'E:\\kit\\lib\\index.js')
  assert.equal(explicit.web.chrome.path, 'E:\\Browser\\chrome.exe')
})


test('Windows 使用内置 Node 启动时仍能找到便携版 App 的 LibreOffice 套件', () => {
  const home = 'C:\\Users\\Sample'
  const kit = 'D:\\Portable\\resources\\dsh\\node_modules\\@deepseek-ai\\libreoffice-kit\\lib\\index.js'
  const config = resolveLookConfig({}, { Schema, home, dataDir: 'C:\\Media', file: 'config.json', platform: 'win32',
    execPath: 'D:\\Portable\\resources\\runtime\\node\\node.exe', env: {}, exists: path => path === kit })
  assert.equal(config.doc.office.kit, kit)
})

test('Windows 媒体程序只从 PATH 的绝对目录查找，不查当前目录', () => {
  const path = 'D:\\Media Tools\\ffprobe.exe'
  const env = { Path: ';.;relative\\tools;"D:\\Media Tools";D:\\Other' }
  const checked = []
  assert.equal(windowsExecutable('ffprobe', env, candidate => { checked.push(candidate); return candidate === path }), path)
  assert.deepEqual(checked, [path])
  assert.equal(windowsExecutable('ffprobe', { PATH: '.;relative' }, () => assert.fail('relative lookup')), undefined)
})

test('Flash-Lite 滚动别名的每页估价覆盖单价表中的 Flash-Lite 版本', () => {
  const config = resolveLookConfig({}, { Schema, home: '/fixture', dataDir: '/fixture', file: 'config.json' })
  const prices = config.ocr.cloud.gemini.prices
  assert.ok(prices['gemini-flash-lite-latest'] >= Math.ceil(8 * (0.002 * 0.30 + 0.003 * 2.50) * 100) / 100)
})

test('download.cookiesFromBrowser 接受一个浏览器或按检测顺序的列表：列表和 ego lite 只在 macOS 上接受，列表只能是插件读取的浏览器，仍与 Cookie 文件互斥', () => {
  const resolve = (platform, download) => createConfig(Schema, { platform }).resolveConfig({ download }).download.cookiesFromBrowser
  assert.equal(resolve('darwin', { cookiesFromBrowser: 'ego lite:日常' }), 'ego lite:日常')
  assert.deepEqual(resolve('darwin', { cookiesFromBrowser: ['ego lite:日常', 'chrome', 'safari', 'edge'] }), ['ego lite:日常', 'chrome', 'safari', 'edge'])
  assert.equal(resolve('win32', { cookiesFromBrowser: 'chrome' }), 'chrome')
  assert.equal(resolve('darwin', {}), '')
  assert.throws(() => resolve('linux', { cookiesFromBrowser: 'ego lite' }), /ego lite 只支持 macOS/)
  assert.throws(() => resolve('win32', { cookiesFromBrowser: ['chrome', 'edge'] }), /download\.cookiesFromBrowser：只有 macOS 支持按顺序检测多个浏览器/)
  assert.throws(() => resolve('darwin', { cookiesFromBrowser: ['ego lite', 'firefox'] }), /只支持 ego lite、chrome、edge、safari：firefox/)
  assert.throws(() => resolve('darwin', { cookiesFile: '/fixture/b.txt', cookiesFromBrowser: ['ego lite:日常', 'chrome'] }), /只能填写一个/)
  assert.throws(() => resolve('darwin', { cookiesFromBrowser: 3 }))
})

test('禁止路径合并两层设置，默认项的例外不影响明确禁止和运行时保护的路径', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    const windows = platform === 'win32'
    const home = windows ? 'C:/Users/sample' : '/home/sample'
    const options = { Schema, home, platform, env: {}, dataDir: home + '/data', file: 'fixture', exists: () => false }
    const raw = overlayConfig({ deniedPaths: ['~/one', '~/.aws'] }, { deniedPaths: ['~/two'],
      defaultDeniedPathExceptions: ['~/.ssh', '~/.aws', '~/one', '~/data/private', '~/data/cache/tmp', '~/data/private/keys.env'] }, 'fixture')
    const config = resolveLookConfig(raw, options)
    const paths = config.deniedPaths.map(path => path.replaceAll('\\', '/'))
    for (const path of ['one', 'two', '.aws', '.gnupg', 'data/private', 'data/cache/tmp', 'data/private/keys.env',
      ...(windows ? ['AppData/Local/Microsoft/Credentials'] : ['Library/Keychains', 'Library/Cookies'])]) {
      assert.ok(paths.includes(home + '/' + path), path)
    }
    assert.ok(!paths.includes(home + '/.ssh'))
    assert.throws(() => resolveLookConfig({ defaultDeniedPathExceptions: ['relative'] }, options), { code: 'bad_config' })
  }
})

test('忽略未知配置并保留原始对象，逐层检查对象、数组和模型字典中的近似字段', () => {
  const home = '/fixture'
  const resolve = raw => resolveLookConfig(raw, { Schema, home, dataDir: home, file: 'config.json', env: {} })
  const raw = { offlineOnly: true, futureGroup: { value: 'sample' }, web: { newerKey: 123,
    cookies: [{ file: '/fixture/sample', hosts: ['example.com'], upcomingSetting: true }] },
    asr: { openai: { models: { 'demo.v2': { yuanPerMinute: 1, futurePrice: 2 } } } } }
  const original = structuredClone(raw)
  const config = resolve(raw)
  assert.deepEqual(config.ignoredFields, ['futureGroup', 'web.newerKey', 'web.cookies.0.upcomingSetting', 'asr.openai.models.demo.v2.futurePrice'])
  assert.equal(config.offlineOnly, true)
  assert.equal(config.futureGroup, undefined)
  assert.equal(config.web.newerKey, undefined)
  assert.equal(config.web.cookies[0].upcomingSetting, undefined)
  assert.equal(config.asr.openai.models['demo.v2'].futurePrice, undefined)
  assert.deepEqual(raw, original)
  for (const key of ['offlineOnyl', 'offineOnly', 'offlineOnlyy', 'offlinXXnly', 'offlineonly']) {
    assert.throws(() => resolve({ [key]: true, futureGroup: 1 }), e => e.code === 'bad_config' && e.message.includes(key))
  }
  assert.throws(() => resolve({ web: { cookies: [{ file: '/fixture/sample', hosts: ['example.com'], host: [] }] } }), /web\.cookies\.0\.host/)
  assert.throws(() => resolve({ mcp: { allowedRoot: ['~'] } }), /mcp\.allowedRoot/)
})

test('已知设置的点分键必须改写为嵌套对象，未知字段和模型名称中的点不受影响', () => {
  const resolve = raw => resolveLookConfig(raw, { Schema, home: '/fixture', dataDir: '/fixture', file: 'config.json' })
  for (const [field, raw] of [
    ['router.runLocation', { 'router.runLocation': 'local', router: { runLocation: 'auto' } }],
    ['mcp.allowedRoots', { 'mcp.allowedRoots': ['/fixture/hidden'] }],
    ['ocr.layout.runLocation', { ocr: { 'layout.runLocation': 'local' } }],
    ['web.social.enabled', { 'web.social.enabled': false }],
    ['asr.moss.command', { 'asr.moss.command': '/fixture/hidden' }],
  ]) {
    assert.throws(() => resolve(raw), e => e.code === 'bad_config' && e.message.includes(field) &&
      /嵌套.*"router".*"runLocation"/.test(e.message) && !e.message.includes('hidden'), field)
  }
  const config = resolve({ router: { runLocation: 'local' }, mcp: { allowedRoots: ['~/Documents'] },
    'router.futureSetting': true, asr: { openai: { models: { 'demo.v2': { yuanPerMinute: 1 } } } } })
  assert.equal(config.router.runLocation, 'local')
  assert.deepEqual(config.mcp.allowedRoots, ['/fixture/Documents'])
  assert.deepEqual(config.ignoredFields, ['router.futureSetting'])
  assert.equal(config.asr.openai.models['demo.v2'].yuanPerMinute, 1)
})
