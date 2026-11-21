import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_ASR_MODELS, DEFAULT_OCR_PRICES } from '../../lib/config.js'
import { windowsExecutable } from '../../lib/windows.js'
import { loadLookConfig, readSharedConfig, resolveLookConfig } from '../../lib/look/config.js'

async function home() {
  return mkdtemp(join(tmpdir(), 'media-look-home-'))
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
    timeoutSeconds: 15, maxPageMB: 10, maxDownloadMB: 200, maxRedirects: 5, allowFakeIpRange: true, allowedPorts: [80, 443],
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36 media-look/0.1',
    minTextChars: 200, cacheMinutes: 60, siteMemoryDays: 7, cookies: [],
    chrome: { path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', maxBrowsers: 2, pageTimeoutSeconds: 30, viewportWidth: 1280, maxScreenshotHeight: 20000 },
    ego: { command: '/fixture/.local/bin/ego-browser', sites: [], timeoutSeconds: 60 },
    archive: { enabled: false, maxPerDay: 20, timeoutSeconds: 15 },
  })
})
test('网页配置拒绝无效端口、cookie 范围、路径和拼错的字段', () => {
  for (const port of [0, 70000, 80.5]) assert.throws(() => resolveWeb({ allowedPorts: [port] }), e => e.code === 'bad_config' && /allowedPorts/.test(e.message))
  for (const [web, field] of [
    [{ cookies: [{ hosts: [], file: '/fixture/cookies' }] }, 'hosts'],
    [{ cookies: [{ hosts: ['example.com'], file: 'x' }] }, 'file'],
    [{ cookies: [{ hosts: ['https://example.com'], file: '/fixture/cookies' }] }, 'hosts'],
    [{ cookies: [{ hosts: ['example.com'], file: '/fixture/cookies', typo: 1 }] }, 'typo'],
    [{ chrome: { path: 'chrome' } }, 'chrome.path'], [{ chrome: { maxBrowsers: 1.5 } }, 'maxBrowsers'],
    [{ ego: { command: 'ego-browser' } }, 'ego.command'], [{ typo: 1 }, 'web.typo'],
  ]) assert.throws(() => resolveWeb(web), e => e.code === 'bad_config' && e.message.includes(field), field)
})
test('网页 cookie 副本和 Ego 命令展开波浪号但不读取文件', () => {
  const c = resolveWeb({ cookies: [{ hosts: ['example.com'], file: '~/private/test.cookies' }], ego: { command: '~/bin/ego-browser' } })
  assert.equal(c.web.cookies[0].file, '/fixture/private/test.cookies')
  assert.equal(c.web.ego.command, '/fixture/bin/ego-browser')
})
test('网页存档默认关闭，限次必须为正整数，未知存档字段拒绝', () => {
  assert.equal(resolveWeb({}).web.archive.enabled,false)
  assert.equal(resolveWeb({ allowFakeIpRange: false }).web.allowFakeIpRange, false)
  for(const maxPerDay of [0,-1,1.5]) assert.throws(()=>resolveWeb({archive:{maxPerDay}}),e=>e.code==='bad_config' && /maxPerDay/.test(e.message))
  assert.throws(()=>resolveWeb({archive:{enable:true}}),e=>e.code==='bad_config' && /archive.enable/.test(e.message))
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
  assert.equal(config.router.cloudAsr, 'mimo')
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
  await rejects({ imgae: {} }, 'imgae')
  await rejects({ mcp: { waitSeconds: '40' } }, 'waitSeconds')
  await rejects({ look: { image: { jpegQuality: 101 } } }, 'look.image')
  await rejects({ router: { power: 'solar' } }, 'power')
  await rejects({ router: { cloudAsr: 'moss' } }, 'router.cloudAsr')
  await rejects({ mcp: { allowedRoots: ['relative/dir'] } }, 'mcp.allowedRoots')
  await rejects({ frames: { dhashDistance: 3 } }, 'frames.dhashDistance')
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

test('版面解析默认先本机，在线一级默认 Gemini；未设置路径时两个隔离的本地 OCR 环境跟随 MEDIA_LOOK_HOME', async () => {
  const dir=await home()
  const c=await load(dir,{MEDIA_LOOK_HOME:'~/alternate-look'})
  assert.deepEqual(c.ocr.layout,{
    enabled:true, runLocation:'auto', python:join(dir,'alternate-look/ocr/vlm-venv/bin/python'),
    modelsDir:join(dir,'alternate-look/ocr/models/LightOnOCR-3-0.8B'), maxTokens:3072, temperature:0.2, topP:0.9, timeoutSeconds:240,
  })
  assert.equal(c.ocr.local.python,join(dir,'alternate-look/ocr/venv/bin/python'))
  assert.equal(c.ocr.cloud.provider,'gemini')
  assert.deepEqual(c.ocr.cloud.openai,{baseURL:'https://api.openai.com/v1',model:'gpt-6.1-terra',keyEnv:'OPENAI_API_KEY',reasoningEffort:'none',maxOutputTokens:16384,yuanPerPage:0.15,prices:DEFAULT_OCR_PRICES.openai})
  assert.deepEqual(c.ocr.cloud.gemini.prices,DEFAULT_OCR_PRICES.gemini)
  assert.equal(c.ocr.cloud.gemini.maxOutputTokens,16384)
})

test('本地首选、官方 OpenAI 的模型和人民币预算可以分别配置，保留原有 Gemini 字段；可选模型按表校验并联动单价', async () => {
  const dir=await home()
  const c=resolveLookConfig({ocr:{layout:{runLocation:'local',enabled:false,python:'~/venvs/vlm/bin/python',modelsDir:'/models/LightOn',maxTokens:2048,temperature:0,topP:1,timeoutSeconds:400},
    cloud:{provider:'openai',openai:{model:'gpt-6.1-sol',reasoningEffort:'low',yuanPerPage:0.38},gemini:{model:'gemini-3.5-flash'}}}},
    {Schema,home:dir,dataDir:join(dir,'elsewhere'),file:'test.json'})
  assert.deepEqual(c.ocr.layout,{runLocation:'local',enabled:false,python:join(dir,'venvs/vlm/bin/python'),modelsDir:'/models/LightOn',maxTokens:2048,temperature:0,topP:1,timeoutSeconds:400})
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
  assert.throws(()=>resolveLookConfig({asr:{openai:{models:{'gpt-transcribe':{yuanPerMinute:0.04,typo:1}}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('typo'))
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{gemini:{model:'unpriced-gemini'}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('ocr.cloud.gemini.model'))
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{gemini:{prices:{'gemini-x':0}}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('prices'))
  assert.throws(()=>resolveLookConfig({ocr:{cloud:{openai:{prices:{'gpt-x':Infinity}}}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&e.message.includes('prices'))
})

test('旧的 ocr.layout.preference 读成运行位置：local-first 是自动，cloud-first 是云端优先，同时写了 runLocation 时以它为准；旧的 dsh.keys 可读取并忽略，其它未知 dsh 字段仍报错',async()=>{
  const dir=await home()
  const layout=raw=>resolveLookConfig({ocr:{layout:raw}},{Schema,home:dir,dataDir:dir,file:'test.json'}).ocr.layout
  assert.deepEqual(['local-first','local','cloud-first'].map(preference=>layout({preference}).runLocation),['auto','local','cloud'])
  assert.equal('preference' in layout({preference:'local'}),false)
  assert.equal(layout({preference:'local',runLocation:'cloud'}).runLocation,'cloud')
  assert.throws(()=>layout({preference:'remote'}),e=>e.code==='bad_config'&&/ocr\.layout\.runLocation/.test(e.message))
  const empty=resolveLookConfig({},{Schema,home:dir,dataDir:dir,file:'test.json'})
  assert.equal('dsh' in empty,false)
  const legacy=resolveLookConfig({dsh:{keys:{gemini:'GOOGLE-KEY',mimo:'XIAOMI_API_KEY'}}},{Schema,home:dir,dataDir:dir,file:'test.json'})
  assert.equal('dsh' in legacy,false)
  assert.throws(()=>resolveLookConfig({dsh:{typo:1}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&/无法识别.*dsh/.test(e.message))
  assert.throws(()=>resolveLookConfig({dsh:{keys:{gemini:'X'},typo:1}},{Schema,home:dir,dataDir:dir,file:'test.json'}),e=>e.code==='bad_config'&&/无法识别.*dsh/.test(e.message))
})

test('无效版面参数或云端页成本在读配置时指出具体字段',async()=>{
  const dir=await home()
  for(const [group,name,value] of [
    ['layout','preference','auto'],['layout','enabled','yes'],['layout','python','python3'],['layout','modelsDir','relative'],
    ['layout','maxTokens',1.5],['layout','timeoutSeconds',0],['layout','temperature',-1],['layout','temperature',Infinity],
    ['layout','topP',0],['layout','topP',1.1],['cloud','provider','unofficial'],
  ]){
    assert.throws(()=>resolveLookConfig({ocr:{[group]:{[name]:value}}},{Schema,home:dir,dataDir:dir,file:'test.json'}),
      e=>e.code==='bad_config'&&e.message.includes(name),group+'.'+name)
  }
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
