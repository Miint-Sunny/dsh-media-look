import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import sharp from 'sharp'
import Schema from '@deepseek-ai/schemastery'
import { createConfig, SOCIAL_RISK } from '../../lib/config.js'
import { Cache } from '../../lib/cache.js'
import { createIo, FileStore } from '../../lib/io.js'
import { parseAnchor } from '../../lib/look/anchor.js'
import { LookError } from '../../lib/look/errors.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createLookService } from '../../lib/look/service.js'
import { createWeb } from '../../lib/look/web/index.js'
import { createLadder } from '../../lib/look/web/ladder.js'
import { createWebRuntime } from '../../lib/look/web/runtime.js'
import { createSiteMemory, stepsOf } from '../../lib/look/web/sites.js'
import { cookieHopBarrier, createSocial, extractWeibo, extractXiaohongshu, hopBarrier, pageBarrier, socialPage, statusBarrier, xiaohongshuLoggedOut } from '../../lib/look/web/social.js'
import { matchPost, planSocial, weiboIds } from '../../lib/look/web/social-sites.js'
import { MemoryStore } from '../../test/support/memory-store.js'
import { tempDir } from '../../test/support/temp-dir.js'

const fixture = name => readFile(new URL(`./fixtures/web/social/${name}.html`, import.meta.url), 'utf8')
const NOTE_ID = '6740a1b2c3d4e5f600000001', OTHER_NOTE = '6740a1b2c3d4e5f600000002'
const WEIBO_BID = 'AbCdEfGhI', WEIBO_MID = '3627685263737466'
const WEIBO_POST = `https://weibo.com/1000000001/${WEIBO_BID}`
const NOTE_URL = `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=fixture-token&xsec_source=pc_share`
const WEIBO_COOKIES = [{ name: 'SUB', value: 'fixture-session', domain: 'weibo.cn', path: '/', secure: true, httpOnly: true, expires: 0, hostOnly: false }]
const NOTE_COOKIES = [{ name: 'web_session', value: 'fixture-session', domain: 'xiaohongshu.com', path: '/', secure: true, httpOnly: true, expires: 0, hostOnly: false }]
const WEIBO_BASE = await fixture('weibo-post')
/** 样张换成请求的那一条微博：页面数据里的 mid、bid 跟着网址里的 ID 换。 */
const weiboHtml = id => { const [mid, bid] = weiboIds(id); return WEIBO_BASE.replaceAll(WEIBO_MID, mid).replaceAll(WEIBO_BID, bid) }
const lastSegment = url => new URL(url).pathname.split('/').at(-1)
const page = (html, url, status = 200, navigations = [url]) => ({ status, url, html, title: '', notes: [], navigations })
const reasonOf = error => error.attempts?.[0]?.reason
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
/** 等到条件成立；期限只用于不一直等下去。 */
async function until(check) {
  const deadline = Date.now() + 20000
  while (!check()) {
    assert.ok(Date.now() < deadline, '等待超过 20 秒')
    await sleep(5)
  }
}
const MODEL_RISK = `风险声明（请告知用户）：${SOCIAL_RISK}`, CARD_RISK = `风险声明：${SOCIAL_RISK}`
const DAY = 86400000
const VISITOR = 'https://visitor.passport.weibo.cn/visitor/visitor?entry=sinawap&a=enter'
/** 假浏览器按顺序走过主框架的 hops：像 chrome.js 那样每一跳发出之前先问 stopAt（mainFrame 为 true），命中就停在这一跳、不加载它；都没命中时由 last 给出最后一页。loaded 记下真正加载了的跳。 */
function travel(hops, last, loaded = []) {
  return (url, options) => {
    const visited = []
    for (const hop of [url, ...hops]) {
      visited.push(hop)
      if (options.stopAt?.(hop, { mainFrame: true })) return { status: undefined, url: hop, html: '', title: '', notes: [], navigations: visited, stoppedAt: hop }
      loaded.push(hop)
    }
    return { ...last(visited.at(-1)), navigations: visited }
  }
}

/** 读取阶梯加真的微博、小红书读取；浏览器、请求器、Cookie 副本、时钟和等待都是假的，不发真实请求。 */
function setup({ social = { enabled: true, sites: ['weibo', 'xiaohongshu'] }, web = {}, cookieHosts = [['weibo.cn'], ['xiaohongshu.com']], cookies = [...WEIBO_COOKIES, ...NOTE_COOKIES], render, get, readCookies, onSleep, store = new MemoryStore() } = {}) {
  let time = Date.parse('2026-11-23T08:00:00Z'), version = 'v1'
  const config = createConfig(Schema).resolveConfig({ web: { social, cookies: cookieHosts.map((hosts, index) => ({ hosts, file: `/fixture/social-${index}.cookies` })), ...web } })
  const siteMemory = createSiteMemory({ store: new MemoryStore(), now: () => time, days: config.web.siteMemoryDays })
  const renders = [], gets = [], sleeps = []
  const chrome = { async render(url, options) { renders.push({ url, options, at: time }); return render(url, options) } }
  const fetcher = { async get(url, options) { gets.push({ url, options }); if (!get) throw Error('这条测试不应发出直接请求'); return get(url, options) } }
  const cookieCopy = readCookies ?? (async () => cookies)
  const reader = createSocial({ config, fetcher, chrome, store, now: () => time, readCookies: cookieCopy, cookieVersion: async () => version, sleep: async ms => { sleeps.push(ms); time += ms; await onSleep?.() } })
  const ladder = createLadder({ config, fetcher, chrome, ego: { usable: () => false }, siteMemory, social: reader, now: () => time, readCookies: cookieCopy })
  return { config, renders, gets, sleeps, store, siteMemory, social: reader, read: (url, scope) => ladder.read(url, scope), advance: ms => { time += ms }, useVersion: next => { version = next }, now: () => time }
}
const weiboPage = url => page(weiboHtml(lastSegment(url)), url)

test('识别单条微博和小红书笔记的各种网址：微博改用移动页，小红书统一打开笔记页并保留分享参数；主页、搜索和别的网站不算', () => {
  const cases = [
    [WEIBO_POST, { site: 'weibo', id: WEIBO_BID, pageUrl: `https://m.weibo.cn/status/${WEIBO_BID}` }],
    ['https://www.weibo.com/1000000001/5200000000000001', { site: 'weibo', id: '5200000000000001', pageUrl: 'https://m.weibo.cn/status/5200000000000001' }],
    ['https://weibo.com/detail/5200000000000001', { site: 'weibo', id: '5200000000000001', pageUrl: 'https://m.weibo.cn/detail/5200000000000001' }],
    ['https://m.weibo.cn/detail/5200000000000001', { site: 'weibo', id: '5200000000000001', pageUrl: 'https://m.weibo.cn/detail/5200000000000001' }],
    ['https://m.weibo.cn/1000000001/5200000000000001', { site: 'weibo', id: '5200000000000001', pageUrl: 'https://m.weibo.cn/status/5200000000000001' }],
    [`http://m.weibo.cn/status/${WEIBO_BID}/?from=share#top`, { site: 'weibo', id: WEIBO_BID, pageUrl: `https://m.weibo.cn/status/${WEIBO_BID}` }],
    [NOTE_URL, { site: 'xiaohongshu', id: NOTE_ID, pageUrl: NOTE_URL }],
    [`https://xiaohongshu.com/discovery/item/${NOTE_ID}`, { site: 'xiaohongshu', id: NOTE_ID, pageUrl: `https://www.xiaohongshu.com/discovery/item/${NOTE_ID}` }],
    [`https://www.xiaohongshu.com/user/profile/5f00a1b2c3d4e5f600000009/${NOTE_ID}?xsec_token=fixture-token&xsec_source=pc_user`, { site: 'xiaohongshu', id: NOTE_ID, pageUrl: `https://www.xiaohongshu.com/explore/${NOTE_ID}?xsec_token=fixture-token&xsec_source=pc_user` }],
    ['http://xhslink.com/a/AbC123#x', { site: 'xiaohongshu', shortUrl: 'http://xhslink.com/a/AbC123', code: 'a/AbC123' }],
  ]
  for (const [url, expected] of cases) assert.deepEqual(matchPost(new URL(url)), expected, url)
  for (const url of ['https://weibo.com/u/1000000001', 'https://weibo.com/1000000001', 'https://s.weibo.com/weibo?q=fixture', 'https://m.weibo.cn/u/1000000001', `https://weibo.com/status/${WEIBO_BID}`,
    'https://www.xiaohongshu.com/user/profile/5f00a1b2c3d4e5f600000009', 'https://www.xiaohongshu.com/explore', `https://example.com/explore/${NOTE_ID}`]) assert.equal(matchPost(new URL(url)), undefined, url)
})

test('同一条微博的 mid 和 bid 互相换算（7 位一组的 62 进制）；换算不出来的字符串只留原样', () => {
  assert.deepEqual(weiboIds('3501756485200075'), ['3501756485200075', 'z0JH2lOMb'])
  assert.deepEqual(weiboIds('z0JH2lOMb'), ['3501756485200075', 'z0JH2lOMb'])
  for (const id of ['5200000000000001', WEIBO_BID, WEIBO_MID, '4567890123456789']) assert.deepEqual(weiboIds(weiboIds(id)[1]), weiboIds(id), id)
  assert.deepEqual(weiboIds('ZZZZZZZZZ'), ['ZZZZZZZZZ'])
})

test('默认关闭；开启后还要在 web.social.sites 中选择网站，并为移动页或笔记页的主机登记 Cookie 副本', () => {
  const plan = (web, url = WEIBO_POST) => planSocial(createConfig(Schema).resolveConfig({ web }), new URL(url))
  const weiboCookie = [{ hosts: ['weibo.cn'], file: '/fixture/weibo.cookies' }]
  assert.equal(plan({ cookies: weiboCookie }).reason, 'social_disabled')
  assert.equal(plan({ social: { enabled: true }, cookies: weiboCookie }).reason, 'social_site_disabled')
  assert.equal(plan({ social: { enabled: true, sites: ['xiaohongshu'] }, cookies: weiboCookie }).reason, 'social_site_disabled')
  // 只登记了电脑版的 weibo.com：打开的是 m.weibo.cn，不算登记了。
  assert.equal(plan({ social: { enabled: true, sites: ['weibo'] }, cookies: [{ hosts: ['weibo.com'], file: '/fixture/weibo.cookies' }] }).reason, 'social_no_cookie')
  assert.equal(plan({ social: { enabled: true, sites: ['weibo'] }, cookies: weiboCookie }).take, true)
  assert.deepEqual(plan({ social: { enabled: true, sites: ['weibo'] }, cookies: weiboCookie }, 'https://weibo.com/u/1000000001'), { site: 'weibo', enabled: true })
  assert.deepEqual(plan({ social: { enabled: true, sites: ['xiaohongshu'] }, cookies: weiboCookie }, 'https://weibo.com/u/1000000001'), { site: 'weibo', enabled: false })
  assert.equal(plan({ social: { enabled: true, sites: ['weibo'] }, cookies: weiboCookie }, 'https://example.com/a'), undefined)
})

test('微博：从页面数据取请求的那一条（按 bid 或 mid 核对）的正文、配图、发布时间、作者和转发的原微博；没有页面数据时读页面元素', async () => {
  const expected = {
    text: '今天去海边记录了潮汐\n第二行写了话题 #潮汐观察# 和表情 [笑cry]',
    images: ['https://wx1.sinaimg.cn/large/fixture1.jpg', 'https://wx1.sinaimg.cn/large/fixture2.jpg'], notes: [],
    author: '海边记录者', published: '2026-11-22T20:15:00+08:00',
    quoted: { text: '原微博：本周潮汐表\n周一 06:12 高潮', images: ['https://wx2.sinaimg.cn/large/fixture3.jpg'], author: '潮汐站' },
  }
  assert.deepEqual(extractWeibo(WEIBO_BASE, { id: WEIBO_BID, url: `https://m.weibo.cn/status/${WEIBO_BID}` }), expected)
  assert.deepEqual(extractWeibo(WEIBO_BASE, { id: WEIBO_MID, url: `https://m.weibo.cn/detail/${WEIBO_MID}` }), expected)
  const [mid, bid] = weiboIds('5200000000000001')
  assert.deepEqual(extractWeibo(await fixture('weibo-page-only'), { id: bid, url: `https://m.weibo.cn/detail/${mid}` }), {
    text: '清晨的山谷有雾\n九点以后散开', images: ['https://wx3.sinaimg.cn/orj360/fixture4.jpg'], notes: [],
    author: '山间观察', published: '2026-11-20 08:30', quoted: { text: '@气象站：明天有雾', images: [] },
  })
  const result = socialPage('weibo', extractWeibo(WEIBO_BASE, { id: WEIBO_BID }), `https://m.weibo.cn/status/${WEIBO_BID}`)
  assert.equal(result.title, '海边记录者的微博')
  assert.equal(result.site, '微博')
  assert.deepEqual(result.sections.map(section => [section.id, section.heading, section.images]), [['sec1', '正文', ['img1', 'img2']], ['sec2', '转发的原微博（潮汐站）', ['img3']]])
  assert.deepEqual(result.images.map(image => image.alt), ['配图 1', '配图 2', '原微博配图 3'])
  assert.match(result.markdown, /^# 海边记录者的微博\n\n作者：海边记录者\n发布时间：2026-11-22T20:15:00\+08:00\n来源：微博 https:\/\/m\.weibo\.cn\/status\/AbCdEfGhI\n/)
  assert.match(result.markdown, /!\[配图 1\]\(https:\/\/wx1\.sinaimg\.cn\/large\/fixture1\.jpg\)/)
  assert.equal(result.chars, result.text.length)
})

test('微博：页面数据是别的微博（例如跳到了首页信息流）时不取；没有页面数据、最终网址又不是这条微博时不读页面元素', async () => {
  assert.equal(extractWeibo(WEIBO_BASE, { id: '5200000000000002', url: 'https://m.weibo.cn/' }), undefined)
  assert.equal(extractWeibo(WEIBO_BASE, { id: '5200000000000002', url: `https://m.weibo.cn/status/${WEIBO_BID}` }), undefined)
  const pageOnly = await fixture('weibo-page-only')
  assert.equal(extractWeibo(pageOnly, { id: '5200000000000002', url: 'https://m.weibo.cn/' }), undefined)
  assert.equal(extractWeibo(pageOnly, { id: '5200000000000002', url: 'https://m.weibo.cn/status/5200000000000003' }), undefined)
})

/** 把系统时区临时改成 zone，测试结束后恢复。 */
function useTimeZone(t, zone) {
  const before = process.env.TZ
  t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before })
  process.env.TZ = zone
}

test('小红书：从页面数据取请求的那一篇的标题、正文、图片、作者和发布时间；没有页面数据时读页面元素', async t => {
  useTimeZone(t, 'Asia/Singapore')
  const note = await fixture('xiaohongshu-note')
  assert.deepEqual(extractXiaohongshu(note, { id: NOTE_ID, url: NOTE_URL }), {
    title: '潮汐观察笔记', text: '今天记录了三次潮汐。\n下次改在傍晚再来。\n#海边 #观察',
    images: ['https://sns-webpic-qc.xhscdn.com/fixture/1', 'https://sns-webpic-qc.xhscdn.com/fixture/2'], notes: [],
    author: '潮汐小站', published: '2026-11-22T20:15:00+08:00',
  })
  assert.deepEqual(extractXiaohongshu(await fixture('xiaohongshu-page-only'), { id: NOTE_ID, url: `https://www.xiaohongshu.com/discovery/item/${NOTE_ID}?xsec_token=x` }), {
    title: '山间徒步路线', text: '全程 8 公里，\n适合清晨出发。#徒步',
    images: ['https://sns-webpic-qc.xhscdn.com/fixture/3', 'https://sns-webpic-qc.xhscdn.com/fixture/4'], notes: [],
    author: '山间向导', published: '2026-11-18 杭州',
  })
  assert.equal(socialPage('xiaohongshu', extractXiaohongshu(note, { id: NOTE_ID }), NOTE_URL).title, '潮汐观察笔记')
  assert.equal(xiaohongshuLoggedOut(note), false)
  assert.equal(xiaohongshuLoggedOut(await fixture('xiaohongshu-logged-out')), true)
})

test('小红书的发布时间按系统时区写，带系统时区的时差', async t => {
  const note = await fixture('xiaohongshu-note')
  useTimeZone(t, 'America/New_York')
  assert.equal(extractXiaohongshu(note, { id: NOTE_ID, url: NOTE_URL }).published, '2026-11-22T07:15:00-05:00')
  process.env.TZ = 'UTC'
  assert.equal(extractXiaohongshu(note, { id: NOTE_ID, url: NOTE_URL }).published, '2026-11-22T12:15:00+00:00')
})

test('小红书：页面数据里没有这一篇时不拿别的笔记充数，只认 noteDetailMap 里这篇或 currentNoteId 是这篇；没有页面数据时只在最终网址是这篇笔记时读页面元素', async () => {
  const note = await fixture('xiaohongshu-note')
  assert.equal(extractXiaohongshu(note, { id: OTHER_NOTE, url: `https://www.xiaohongshu.com/explore/${OTHER_NOTE}` }), undefined)
  const moved = note.replace(`"noteDetailMap":{"${NOTE_ID}"`, '"noteDetailMap":{"fixture-key"')
  assert.equal(extractXiaohongshu(moved, { id: NOTE_ID, url: NOTE_URL })?.title, '潮汐观察笔记')
  assert.equal(extractXiaohongshu(moved.replace(`"currentNoteId":"${NOTE_ID}"`, `"currentNoteId":"${OTHER_NOTE}"`), { id: NOTE_ID, url: NOTE_URL }), undefined)
  const pageOnly = await fixture('xiaohongshu-page-only')
  assert.equal(extractXiaohongshu(pageOnly, { id: NOTE_ID, url: 'https://www.xiaohongshu.com/explore' }), undefined)
  assert.equal(extractXiaohongshu(pageOnly, { id: NOTE_ID, url: `https://www.xiaohongshu.com/explore/${OTHER_NOTE}` }), undefined)
})

test('停下的判断：跳转网址里的登录页、访客页、验证页和删除提示；403 先看页面文字；页面元素不看引用的脚本，页头的「登录/注册」不算', async () => {
  for (const [site, url, reason] of [
    ['weibo', 'https://passport.weibo.com/visitor/visitor?entry=miniblog', 'social_login'],
    ['weibo', 'https://passport.weibo.cn/signin/login?entry=mweibo', 'social_login'],
    ['weibo', 'https://login.sina.com.cn/signup/signin.php', 'social_login'],
    ['weibo', 'https://login.sina.com.cn/sso/crossdomain?action=login', undefined],
    ['weibo', 'https://passport.weibo.com/sso/crossdomain', undefined],
    ['weibo', `https://m.weibo.cn/status/${WEIBO_BID}`, undefined],
    // 主机按后缀认：passport、login 一类主机都算，路径换了也算登录页；只有单点登录中转的路径放行。
    ['weibo', VISITOR, 'social_login'],
    ['weibo', 'https://passport.sina.cn/signin/signin?entry=wapsso', 'social_login'],
    ['weibo', 'https://login.weibo.cn/mobile', 'social_login'],
    ['weibo', 'https://passport.weibo.com/wbsso/login?url=x', 'social_login'],
    ['weibo', 'https://weibo.com/login.php', 'social_login'],
    ['weibo', 'https://m.weibo.cn/visitor/x', 'social_login'],
    ['weibo', 'https://login.sina.com.cn/sso/login.php?entry=miniblog', undefined],
    ['weibo', 'https://passport.weibo.com.example.com/visitor', undefined],
    // /sso/ 下只放行列出的中转端点；/sso/signin 这类是登录页。
    ['weibo', 'https://passport.weibo.com/sso/signin?entry=miniblog', 'social_login'],
    ['weibo', 'https://passport.weibo.cn/sso/signin?entry=wapsso', 'social_login'],
    ['weibo', 'https://passport.weibo.com/sso/v2/notice', 'social_login'],
    ['weibo', 'https://login.sina.com.cn/sso/prelogin.php', 'social_login'],
    ['weibo', 'https://passport.weibo.com/sso/crossdomain?action=login', undefined],
    ['weibo', 'https://login.sina.com.cn/crossdomain2.php?action=login', undefined],
    // 路径里有 signin、signup、login、visitor 的地址都按需要登录，单条微博的网址除外（bid 里碰巧有这些字母）。
    ['weibo', 'https://weibo.com/newlogin?tabtype=weibo', 'social_login'],
    ['weibo', 'https://m.weibo.cn/sso/signin', 'social_login'],
    ['weibo', 'https://sina.cn/signup', 'social_login'],
    ['weibo', 'https://m.weibo.cn/status/LoginAbcd', undefined],
    ['weibo', 'https://weibo.com/1000000001/LoginAbcd', undefined],
    ['xiaohongshu', 'https://www.xiaohongshu.com/website-login/captcha?redirectPath=x', 'social_challenge'],
    ['xiaohongshu', 'https://www.xiaohongshu.com/website-login/error?redirectPath=x', 'social_login'],
    // 登录页的 error_msg 带「安全」「异常」「验证」「风控」时同样按验证或风控，和 /404 一样。
    ['xiaohongshu', `https://www.xiaohongshu.com/website-login/error?error_msg=${encodeURIComponent('安全限制')}`, 'social_challenge'],
    ['xiaohongshu', `https://www.xiaohongshu.com/404?error_code=300031&error_msg=${encodeURIComponent('当前笔记暂时无法浏览')}`, 'social_deleted'],
    ['xiaohongshu', `https://www.xiaohongshu.com/404?error_code=300012&error_msg=${encodeURIComponent('安全限制')}`, 'social_challenge'],
    ['xiaohongshu', NOTE_URL, undefined],
  ]) assert.equal(hopBarrier(site, url), reason, url)
  for (const [status, reason] of [[401, 'social_login'], [403, 'social_challenge'], [418, 'social_challenge'], [429, 'social_challenge'], [461, 'social_challenge'], [404, 'social_deleted'], [410, 'social_deleted'], [500, 'http_500'], [200, undefined]]) {
    assert.equal(statusBarrier(status, '<html><body>拒绝访问</body></html>'), reason, String(status))
  }
  assert.equal(statusBarrier(403, await fixture('weibo-deleted')), 'social_deleted')
  for (const [name, reason] of [['weibo-deleted', 'social_deleted'], ['weibo-busy', 'social_challenge'], ['weibo-login', 'social_login'], ['xiaohongshu-unavailable', 'social_deleted'], ['xiaohongshu-captcha', 'social_challenge'], ['blank-shell', undefined]]) {
    assert.equal(pageBarrier(await fixture(name)), reason, name)
  }
  assert.equal(pageBarrier('<html><body><div id="app"></div><script src="/static/captcha-loader.js"></script></body></html>'), undefined)
  assert.equal(pageBarrier('<html><body><header><a href="/login">登录/注册</a></header><div id="app"></div></body></html>'), undefined)
  assert.equal(pageBarrier('<html><body><iframe src="https://verify.example/captcha/frame"></iframe></body></html>'), 'social_challenge')
})

test('空的 HTML（在某一跳停下、页面没有元素）不解析：状态码直接给原因，页面判断和取内容都是没有', () => {
  for (const html of ['', '   ', '只有文字', '<!-- 注释 -->', undefined]) {
    assert.equal(statusBarrier(403, html), 'social_challenge', String(html))
    assert.equal(statusBarrier(404, html), 'social_deleted', String(html))
    assert.equal(pageBarrier(html), undefined, String(html))
    assert.equal(xiaohongshuLoggedOut(html), false, String(html))
    assert.equal(extractWeibo(html, { id: WEIBO_BID, url: `https://m.weibo.cn/status/${WEIBO_BID}` }), undefined, String(html))
    assert.equal(extractXiaohongshu(html, { id: NOTE_ID, url: NOTE_URL }), undefined, String(html))
  }
})

test('带 Cookie 读取时主框架跳出网站自己的域名就停下：微博只放行 weibo.com、weibo.cn 和 login.sina.com.cn 上的单点登录中转，小红书只放行 xiaohongshu.com', () => {
  for (const [site, url, reason] of [
    ['weibo', `https://m.weibo.cn/status/${WEIBO_BID}`, undefined],
    ['weibo', 'https://weibo.com/1000000001/AbCdEfGhI', undefined],
    ['weibo', 'https://login.sina.com.cn/sso/login.php?entry=miniblog', undefined],
    ['weibo', 'https://passport.weibo.com/sso/crossdomain', undefined],
    ['weibo', VISITOR, 'social_login'],
    ['weibo', 'https://login.sina.com.cn/signup/signin.php', 'social_login'],
    ['weibo', 'https://passport.sina.cn/sso/crossdomain', 'social_redirect'],
    ['weibo', 'https://sina.com.cn/', 'social_redirect'],
    ['weibo', 'https://www.example.com/landing', 'social_redirect'],
    ['weibo', 'https://weibo.com.example.com/', 'social_redirect'],
    ['xiaohongshu', NOTE_URL, undefined],
    ['xiaohongshu', 'https://edith.xiaohongshu.com/x', undefined],
    ['xiaohongshu', 'https://www.xiaohongshu.com/website-login/error?redirectPath=x', 'social_login'],
    ['xiaohongshu', 'https://xhslink.com/a/AbC123', 'social_redirect'],
    ['xiaohongshu', 'https://www.example.com/landing', 'social_redirect'],
    ['weibo', 'about:blank', undefined],
    ['weibo', 'data:text/html,x', undefined],
  ]) assert.equal(cookieHopBarrier(site, url), reason, `${site} ${url}`)
})

test('开关打开并登记了 Cookie 副本：只打开一次微博移动页，带 Cookie 副本和登记的主机，不发直接请求', async () => {
  const s = setup({ render: weiboPage })
  const progress = []
  const record = await s.read(WEIBO_POST, { progress: value => progress.push(value) })
  assert.deepEqual(s.renders.map(item => item.url), [`https://m.weibo.cn/status/${WEIBO_BID}`])
  assert.deepEqual(s.renders[0].options.cookies, [...WEIBO_COOKIES, ...NOTE_COOKIES])
  assert.equal(s.renders[0].options.cookieScope, 'weibo.cn')
  assert.equal(s.gets.length, 0)
  assert.deepEqual(progress, [{ stage: 'web', rung: 'weibo' }])
  assert.equal(record.kind, 'page')
  assert.equal(record.rung, 'weibo')
  assert.equal(record.url, `https://m.weibo.cn/status/${WEIBO_BID}`)
  assert.equal(record.page.byline, '海边记录者')
  assert.equal(record.page.published, '2026-11-22T20:15:00+08:00')
  assert.equal(record.page.images.length, 3)
  assert.deepEqual(stepsOf(record.attempts), [{ rung: 'weibo', state: 'ok', ms: 0 }])
})

test('小红书笔记带着分享参数打开，Cookie 的作用范围是登记的 xiaohongshu.com', async () => {
  const html = await fixture('xiaohongshu-note')
  const s = setup({ render: url => page(html, url) })
  const record = await s.read(NOTE_URL)
  assert.deepEqual(s.renders.map(item => [item.url, item.options.cookieScope]), [[NOTE_URL, 'xiaohongshu.com']])
  assert.equal(record.rung, 'xiaohongshu')
  assert.equal(record.page.title, '潮汐观察笔记')
  assert.equal(record.page.byline, '潮汐小站')
})

test('小红书页面数据写着没有登录时按需要登录停下：盖着登录墙的内容不读，记在网站上，换了 Cookie 副本才重新读取', async () => {
  const html = await fixture('xiaohongshu-logged-out')
  const s = setup({ render: url => page(html, url) })
  await assert.rejects(s.read(NOTE_URL), error => {
    assert.equal(reasonOf(error), 'social_login')
    assert.doesNotMatch(error.message, /潮汐观察笔记|三次潮汐/)
    assert.match(error.message, /已记下这个结果，7 天内不再请求该网站；更新 Cookie 副本文件后可以重新读取/)
    return true
  })
  await assert.rejects(s.read(`https://www.xiaohongshu.com/explore/${OTHER_NOTE}?xsec_token=fixture-token`), error => reasonOf(error) === 'social_login' && error.attempts[0].remembered === true)
  assert.equal(s.renders.length, 1)
  s.useVersion('v2')
  await assert.rejects(s.read(NOTE_URL), error => reasonOf(error) === 'social_login' && !error.attempts[0].remembered)
  assert.equal(s.renders.length, 2)
})

test('打开过程中任何一跳是访客页、登录页或验证页就停下并记住，最后跳回正文也不读', async () => {
  for (const [hop, reason] of [['https://passport.weibo.com/visitor/visitor?entry=miniblog&a=enter', 'social_login'], ['https://passport.weibo.cn/signin/login?entry=mweibo', 'social_login']]) {
    const s = setup({ render: url => page(weiboHtml(lastSegment(url)), url, 200, [url, hop, url]) })
    await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === reason && !/今天去海边/.test(error.message))
    await assert.rejects(s.read('https://m.weibo.cn/detail/5200000000000002'), error => reasonOf(error) === reason && error.attempts[0].remembered === true)
    assert.equal(s.renders.length, 1)
  }
  const note = await fixture('xiaohongshu-note')
  const s = setup({ render: url => page(note, url, 200, [url, 'https://www.xiaohongshu.com/website-login/captcha?redirectPath=x', url]) })
  await assert.rejects(s.read(NOTE_URL), error => reasonOf(error) === 'social_challenge')
})

test('xhslink.com 短链只查跳转、不跟随也不带 Cookie，跳到笔记网址后打开；跳到登录页、验证页按对应原因停下并记住；跳到别处就停下，不打开页面', async () => {
  const html = await fixture('xiaohongshu-note')
  const target = `https://www.xiaohongshu.com/discovery/item/${NOTE_ID}?xsec_token=fixture-token`
  const s = setup({ render: url => page(html, url), get: async () => ({ status: 302, location: target }) })
  const record = await s.read('http://xhslink.com/a/AbC123')
  assert.equal(s.gets.length, 1)
  assert.equal(s.gets[0].url, 'http://xhslink.com/a/AbC123')
  assert.equal(s.gets[0].options.followRedirects, false)
  assert.equal(s.gets[0].options.headersOnly, true)
  assert.equal(s.gets[0].options.cookieHeader, undefined)
  assert.deepEqual(s.renders.map(item => item.url), [target])
  assert.equal(record.page.title, '潮汐观察笔记')

  for (const [location, reason] of [['https://www.xiaohongshu.com/website-login/error?redirectPath=x', 'social_login'], ['https://www.xiaohongshu.com/website-login/captcha?redirectPath=x', 'social_challenge']]) {
    const barred = setup({ render: () => assert.fail('不应打开页面'), get: async () => ({ status: 302, location }) })
    await assert.rejects(barred.read('http://xhslink.com/a/AbC123'), error => reasonOf(error) === reason && /已记下这个结果/.test(error.message))
    await assert.rejects(barred.read(NOTE_URL), error => reasonOf(error) === reason && error.attempts[0].remembered === true)
    assert.equal(barred.renders.length, 0)
  }

  const elsewhere = setup({ render: () => assert.fail('不应打开页面'), get: async () => ({ status: 302, location: 'https://example.com/landing' }) })
  await assert.rejects(elsewhere.read('http://xhslink.com/a/AbC123'), error => error.code === 'fetch_failed' && reasonOf(error) === 'social_short_link' && /短链没有跳转到小红书笔记/.test(error.message))
  assert.equal(elsewhere.renders.length, 0)
})

test('遇到登录页就停下：只打开一次页面、不换其他读取方式；记住以后同一网站不再请求，换了 Cookie 副本或过了 web.siteMemoryDays 才重新读取', async () => {
  const login = await fixture('weibo-login')
  const s = setup({ render: () => page(login, 'https://passport.weibo.cn/signin/login?entry=mweibo') })
  await assert.rejects(s.read(WEIBO_POST), error => {
    assert.equal(error.code, 'fetch_failed')
    assert.deepEqual(error.attempts, [{ rung: 'weibo', ok: false, reason: 'social_login', ms: 0 }])
    assert.match(error.message, /^微博移动页加 Cookie 副本：需要登录：Cookie 副本中的登录状态无效或已过期。已记下这个结果，7 天内不再请求该网站；更新 Cookie 副本文件后可以重新读取。/)
    assert.match(error.message, /请用户在浏览器中登录微博，重新导出 Cookie 副本/)
    assert.doesNotMatch(error.message, /fixture-session/)
    return true
  })
  assert.equal(s.renders.length, 1)
  assert.equal(s.gets.length, 0)
  await assert.rejects(s.read('https://m.weibo.cn/detail/5200000000000002'), error => reasonOf(error) === 'social_login' && error.attempts[0].remembered === true && /2026-11-23T08:00:00\.000Z 记下的结果/.test(error.message))
  assert.equal(s.renders.length, 1)
  s.useVersion('v2')
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_login' && !error.attempts[0].remembered)
  assert.equal(s.renders.length, 2)
  s.advance(7 * DAY)
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_login' && !error.attempts[0].remembered)
  assert.equal(s.renders.length, 3)
})

test('验证页或风控页（页面提示或 HTTP 418）同样停下并记在网站上，换了 Cookie 副本也照样停满；内容已删除只记这一条，同一网站的其他内容照常读取', async () => {
  const busy = await fixture('weibo-busy')
  const challenged = setup({ render: url => page(busy, url) })
  await assert.rejects(challenged.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && /不绕过验证和风控，也不换其他读取方式重试/.test(error.message) && !/更新 Cookie 副本文件后可以重新读取/.test(error.message))
  challenged.useVersion('v2')
  await assert.rejects(challenged.read('https://m.weibo.cn/detail/5200000000000002'), error => reasonOf(error) === 'social_challenge' && error.attempts[0].remembered === true)
  assert.equal(challenged.renders.length, 1)
  challenged.advance(7 * DAY)
  await assert.rejects(challenged.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && !error.attempts[0].remembered)
  assert.equal(challenged.renders.length, 2)

  const teapot = setup({ render: url => page('<html><body>418</body></html>', url, 418) })
  await assert.rejects(teapot.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && error.attempts[0].status === 418)
  assert.equal(teapot.renders.length, 1)

  const deleted = await fixture('weibo-deleted')
  const s = setup({ render: url => (url.endsWith(`/${WEIBO_BID}`) ? page(deleted, url) : weiboPage(url)) })
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_deleted' && /不再请求这条内容/.test(error.message))
  await assert.rejects(s.read(`https://m.weibo.cn/status/${WEIBO_BID}`), error => reasonOf(error) === 'social_deleted' && error.attempts[0].remembered === true)
  assert.equal(s.renders.length, 1)
  assert.equal((await s.read('https://m.weibo.cn/detail/5200000000000002')).rung, 'weibo')
  assert.equal(s.renders.length, 2)
})

test('403 页面写着「暂无查看权限」时按这一条内容记，不记在整个网站上', async () => {
  const deleted = await fixture('weibo-deleted')
  const s = setup({ render: url => (url.endsWith(`/${WEIBO_BID}`) ? page(deleted, url, 403) : weiboPage(url)) })
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_deleted' && error.attempts[0].status === 403)
  assert.equal((await s.read('https://m.weibo.cn/detail/5200000000000002')).rung, 'weibo')
})

test('web.siteMemoryDays 为 0 时停止记录照样保留 1 天；存储写不进去时本进程照样不再请求', async () => {
  const busy = await fixture('weibo-busy')
  const zero = setup({ web: { siteMemoryDays: 0 }, render: url => page(busy, url) })
  await assert.rejects(zero.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && /1 天内不再请求该网站/.test(error.message))
  await assert.rejects(zero.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && error.attempts[0].remembered === true)
  assert.equal(zero.renders.length, 1)
  zero.advance(DAY)
  await assert.rejects(zero.read(WEIBO_POST), error => !error.attempts[0].remembered)
  assert.equal(zero.renders.length, 2)

  const store = new MemoryStore()
  const write = store.write.bind(store)
  store.write = async (key, value) => { if (key.startsWith('stop-')) throw Object.assign(Error('只读'), { code: 'EROFS' }); return write(key, value) }
  const readonly = setup({ store, render: url => page(busy, url) })
  await assert.rejects(readonly.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && /停止记录未能写入数据目录，本进程内照样不再请求/.test(error.message))
  await assert.rejects(readonly.read(WEIBO_POST), error => error.attempts[0].remembered === true)
  assert.equal(readonly.renders.length, 1)
})

test('停止记录读不了时不发请求，写明原因', async () => {
  const store = new MemoryStore()
  store.read = async key => { if (key.startsWith('stop-')) throw Object.assign(Error('权限不够'), { code: 'EACCES' }) }
  const s = setup({ store, render: () => assert.fail('不应打开页面') })
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_record_unreadable' && /停止记录无法读取，未发送请求/.test(error.message))
  assert.equal(s.renders.length, 0)
})

test('认不出的页面和超时按这条链接记下，不建议重试；超时时按已加载的部分再判一次', async () => {
  const shell = await fixture('blank-shell')
  const unknown = setup({ render: url => (url.endsWith(`/${WEIBO_BID}`) ? page(shell, url) : weiboPage(url)) })
  await assert.rejects(unknown.read(WEIBO_POST), error => reasonOf(error) === 'social_extract_failed' && /另存为 PDF 或截图/.test(error.message) && /不再请求这条内容/.test(error.message))
  await assert.rejects(unknown.read(WEIBO_POST), error => reasonOf(error) === 'social_extract_failed' && error.attempts[0].remembered === true)
  assert.equal(unknown.renders.length, 1)
  assert.equal((await unknown.read('https://m.weibo.cn/detail/5200000000000002')).rung, 'weibo')

  const timeout = () => Object.assign(new LookError('fetch_failed', '网页浏览器处理超时'), { webReason: 'timeout', responded: true })
  const slow = setup({ render: () => { throw timeout() } })
  await assert.rejects(slow.read(WEIBO_POST), error => reasonOf(error) === 'timeout' && !/再次调用|重试/.test(error.message) && /不再请求这条内容/.test(error.message))
  await assert.rejects(slow.read(WEIBO_POST), error => reasonOf(error) === 'timeout' && error.attempts[0].remembered === true)
  assert.equal(slow.renders.length, 1)

  const busy = await fixture('weibo-busy')
  const hanging = setup({ render: url => { throw Object.assign(timeout(), { partial: page(busy, url) }) } })
  await assert.rejects(hanging.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge')
  await assert.rejects(hanging.read('https://m.weibo.cn/detail/5200000000000002'), error => error.attempts[0].remembered === true)

  const visitor = setup({ render: url => { throw Object.assign(timeout(), { partial: page(weiboHtml(lastSegment(url)), url, 200, [url, 'https://passport.weibo.com/visitor/visitor?a=enter']) }) } })
  await assert.rejects(visitor.read(WEIBO_POST), error => reasonOf(error) === 'social_login')

  const loaded = setup({ render: url => { throw Object.assign(timeout(), { partial: weiboPage(url) }) } })
  const record = await loaded.read(WEIBO_POST)
  assert.equal(record.page.byline, '海边记录者')
  assert.ok(record.warnings.some(line => line.includes('没有加载完，已按加载到的部分读取')), record.warnings.join('\n'))
})

test('主框架一个响应都没收到就超时（浏览器启动慢、网站没有应答）时不记，说明可以稍后再次调用', async () => {
  const s = setup({ render: () => { throw Object.assign(new LookError('fetch_failed', '网页浏览器处理超时'), { webReason: 'timeout', responded: false }) } })
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'timeout' && /没有收到网站的任何响应，这次的结果没有记下，可以稍后再次调用/.test(error.message) && !/已记下/.test(error.message))
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'timeout' && !error.attempts[0].remembered)
  assert.equal(s.renders.length, 2)
  assert.equal(s.store.rows.size, 1)
  assert.ok([...s.store.rows.keys()].every(key => key.startsWith('rate-')))
})

test('渲染报错带 403、没有已加载的部分时按验证或风控停下并记在网站上，第二次不再打开；报错不是「处理失败」', async () => {
  for (const webReason of ['network_error', 'timeout']) {
    const s = setup({ render: () => { throw Object.assign(new LookError('fetch_failed', '网页浏览器无法完成读取'), { webReason, httpStatus: 403, responded: true }) } })
    await assert.rejects(s.read(WEIBO_POST), error => error.code === 'fetch_failed' && reasonOf(error) === 'social_challenge' && error.attempts[0].status === 403 && /已记下这个结果，7 天内不再请求该网站/.test(error.message), webReason)
    await assert.rejects(s.read('https://m.weibo.cn/detail/5200000000000002'), error => reasonOf(error) === 'social_challenge' && error.attempts[0].remembered === true, webReason)
    assert.equal(s.renders.length, 1, webReason)
  }
})

test('渲染超时带 403 和已加载的部分时，先判每一跳，再按这部分的状态码和页面判，再取内容', async () => {
  const timeout403 = partial => Object.assign(new LookError('fetch_failed', '网页浏览器处理超时'), { webReason: 'timeout', httpStatus: 403, responded: true, partial })
  // 页面写着「微博不存在」：按这一条内容记删除，同一网站的其他内容照常读取。
  const deleted = await fixture('weibo-deleted')
  const s = setup({ render: url => { if (url.endsWith(`/${WEIBO_BID}`)) throw timeout403(page(deleted, url, 403)); return weiboPage(url) } })
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_deleted' && error.attempts[0].status === 403)
  assert.equal((await s.read('https://m.weibo.cn/detail/5200000000000002')).rung, 'weibo')
  // 普通的拒绝页：按验证或风控记在网站上。
  const refused = setup({ render: url => { throw timeout403(page('<html><body>拒绝访问</body></html>', url, 403)) } })
  await assert.rejects(refused.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge')
  await assert.rejects(refused.read('https://m.weibo.cn/detail/5200000000000002'), error => error.attempts[0].remembered === true)
  assert.equal(refused.renders.length, 1)
  // 经过了访客页：先按这一跳停下（需要登录），不看状态码。
  const visitor = setup({ render: url => { throw timeout403(page(weiboHtml(lastSegment(url)), url, 403, [url, VISITOR, url])) } })
  await assert.rejects(visitor.read(WEIBO_POST), error => reasonOf(error) === 'social_login')
})

test('带 Cookie 读取时把每一跳交给渲染器的 stopAt：访客页、登录页、验证页和跳出网站的一跳在加载之前就停下', async () => {
  const loaded = []
  const s = setup({ render: travel([VISITOR, `https://m.weibo.cn/status/${WEIBO_BID}`], weiboPage, loaded) })
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_login' && /已记下这个结果，7 天内不再请求该网站/.test(error.message))
  // 访客页和之后跳回的正文都没有加载。
  assert.deepEqual(loaded, [`https://m.weibo.cn/status/${WEIBO_BID}`])
  const { stopAt } = s.renders[0].options
  const main = { mainFrame: true }, frame = { mainFrame: false }
  for (const hop of [`https://m.weibo.cn/status/${WEIBO_BID}`, 'https://weibo.com/1000000001/AbCdEfGhI', 'https://login.sina.com.cn/sso/login.php?entry=miniblog']) assert.equal(stopAt(hop, main), false, hop)
  for (const hop of [VISITOR, 'https://passport.weibo.cn/signin/login', 'https://passport.weibo.com/sso/signin?entry=miniblog', 'https://www.example.com/landing']) assert.equal(stopAt(hop, main), true, hop)
  // 子框架（iframe）只按认得出的登录、访客、验证页停下：页面里嵌别的网站的框架是常事，不按跳出网站停。
  for (const [hop, expected] of [[VISITOR, true], ['https://passport.weibo.cn/sso/signin?entry=wapsso', true], ['https://www.example.com/widget', false], [`https://m.weibo.cn/status/${WEIBO_BID}`, false]]) assert.equal(stopAt(hop, frame), expected, hop)
  await assert.rejects(s.read('https://m.weibo.cn/detail/5200000000000002'), error => error.attempts[0].remembered === true)
  assert.equal(s.renders.length, 1)

  // Cookie 失效后被跳到 /sso/signin 登录页：在发出之前停下，按需要登录记在网站上（换了 Cookie 副本就解除），不会加载登录页再按页面上的「获取验证码」误判成验证页。
  for (const signin of ['https://passport.weibo.com/sso/signin?entry=miniblog', 'https://passport.weibo.cn/sso/signin?entry=wapsso']) {
    const signinLoaded = []
    const expired = setup({ render: travel([signin, `https://m.weibo.cn/status/${WEIBO_BID}`], weiboPage, signinLoaded) })
    await assert.rejects(expired.read(WEIBO_POST), error => reasonOf(error) === 'social_login' && /更新 Cookie 副本文件后可以重新读取/.test(error.message), signin)
    assert.deepEqual(signinLoaded, [`https://m.weibo.cn/status/${WEIBO_BID}`], signin)
  }

  // 跳出网站的一跳：按这条链接记「未能识别的跳转」，同一网站的其他内容照常读取。
  const awayLoaded = []
  const away = setup({ render: (url, options) => (url.endsWith(`/${WEIBO_BID}`) ? travel(['https://www.example.com/landing'], target => page('<html><body>落地页</body></html>', target), awayLoaded)(url, options) : weiboPage(url)) })
  await assert.rejects(away.read(WEIBO_POST), error => reasonOf(error) === 'social_redirect' && /跳转到了网站以外未能识别的地址/.test(error.message) && /不再请求这条内容/.test(error.message) && /另存为 PDF 或截图/.test(error.message))
  assert.deepEqual(awayLoaded, [`https://m.weibo.cn/status/${WEIBO_BID}`])
  await assert.rejects(away.read(WEIBO_POST), error => reasonOf(error) === 'social_redirect' && error.attempts[0].remembered === true)
  assert.equal((await away.read('https://m.weibo.cn/detail/5200000000000002')).rung, 'weibo')
  assert.equal(away.renders.length, 2)

  // 渲染器没有用 stopAt（例如超时交回的部分）时，读完以后按经过的网址同样判出跳出网站。
  const late = setup({ render: url => page(weiboHtml(lastSegment(url)), url, 200, [url, 'https://www.example.com/landing', url]) })
  await assert.rejects(late.read(WEIBO_POST), error => reasonOf(error) === 'social_redirect')
})

test('小红书链接没有 xsec_token 时，得到的「已删除」「需要登录」不记，只提示改用分享得到的完整链接', async () => {
  const [unavailable, login, note] = await Promise.all([fixture('xiaohongshu-unavailable'), fixture('xiaohongshu-captcha').then(() => fixture('weibo-login')), fixture('xiaohongshu-note')])
  const bare = `https://www.xiaohongshu.com/explore/${NOTE_ID}`
  const s = setup({ render: url => (url === bare ? page(unavailable, `https://www.xiaohongshu.com/404?error_code=300031&error_msg=${encodeURIComponent('当前笔记暂时无法浏览')}`) : page(note, url)) })
  await assert.rejects(s.read(bare), error => reasonOf(error) === 'social_deleted' && /没有 xsec_token 参数/.test(error.message) && /这次的结果没有记下/.test(error.message) && !/已记下这个结果/.test(error.message))
  assert.equal((await s.read(NOTE_URL)).page.title, '潮汐观察笔记')
  assert.equal(s.renders.length, 2)

  const signed = setup({ render: url => (url === bare ? page(login, 'https://www.xiaohongshu.com/website-login/error?redirectPath=x') : page(note, url)) })
  await assert.rejects(signed.read(bare), error => reasonOf(error) === 'social_login' && /没有 xsec_token 参数/.test(error.message))
  assert.equal((await signed.read(NOTE_URL)).rung, 'xiaohongshu')
})

test('小红书链接没有 xsec_token 或取值为空时，认不出的页面、超时和需要登录同样不记，完整链接照常读取', async () => {
  const [shell, login, note] = await Promise.all([fixture('blank-shell'), fixture('weibo-login'), fixture('xiaohongshu-note')])
  const bare = `https://www.xiaohongshu.com/explore/${NOTE_ID}`, empty = `${bare}?xsec_token=&xsec_source=pc_share`
  const unmarked = error => /没有 xsec_token 参数/.test(error.message) && /这次的结果没有记下/.test(error.message) && !/已记下这个结果/.test(error.message)
  // 跳到了发现页、页面里没有这篇：认不出。
  const s = setup({ render: url => (url === NOTE_URL ? page(note, url) : page(shell, 'https://www.xiaohongshu.com/explore')) })
  for (const url of [bare, empty]) await assert.rejects(s.read(url), error => reasonOf(error) === 'social_extract_failed' && unmarked(error), url)
  assert.equal((await s.read(NOTE_URL)).page.title, '潮汐观察笔记')
  assert.equal(s.renders.length, 3)
  const slow = setup({ render: url => { if (url === NOTE_URL) return page(note, url); throw Object.assign(new LookError('fetch_failed', '网页浏览器处理超时'), { webReason: 'timeout', responded: true }) } })
  await assert.rejects(slow.read(bare), error => reasonOf(error) === 'timeout' && unmarked(error))
  assert.equal((await slow.read(NOTE_URL)).rung, 'xiaohongshu')
  // 取值为空的 xsec_token 碰到登录页也不记在整个网站上。
  const signed = setup({ render: url => (url === NOTE_URL ? page(note, url) : page(login, 'https://www.xiaohongshu.com/website-login/error?redirectPath=x')) })
  await assert.rejects(signed.read(empty), error => reasonOf(error) === 'social_login' && unmarked(error))
  assert.equal((await signed.read(NOTE_URL)).rung, 'xiaohongshu')
})

test('停止记录按 mid、bid 两个键都写：用 bid 记下的删除，换成 mid 的写法也不再打开；键区分大小写', async () => {
  const deleted = await fixture('weibo-deleted')
  const s = setup({ render: url => (weiboIds(lastSegment(url)).includes(WEIBO_BID) ? page(deleted, url) : weiboPage(url)) })
  await assert.rejects(s.read(`https://m.weibo.cn/status/${WEIBO_BID}`), error => reasonOf(error) === 'social_deleted')
  await assert.rejects(s.read(`https://m.weibo.cn/detail/${WEIBO_MID}`), error => reasonOf(error) === 'social_deleted' && error.attempts[0].remembered === true)
  await assert.rejects(s.read(`https://weibo.com/detail/${WEIBO_MID}`), error => error.attempts[0].remembered === true)
  assert.equal(s.renders.length, 1)
  // 只差大小写的是另一条微博。
  assert.equal((await s.read(`https://m.weibo.cn/status/${WEIBO_BID.toLowerCase()}`)).rung, 'weibo')
  assert.equal(s.renders.length, 2)
})

test('该网站的 Cookie 都已过期时不打开页面，说明重新导出；Cookie 副本读不了时说明核对文件', async () => {
  const expired = setup({ cookies: [{ ...WEIBO_COOKIES[0], expires: 1700000000 }], render: () => assert.fail('不应打开页面') })
  await assert.rejects(expired.read(WEIBO_POST), error => reasonOf(error) === 'social_cookie_expired' && /未发送请求/.test(error.message) && /重新导出 Cookie 副本/.test(error.message))
  // 只有别的网站的 Cookie：对微博来说同样没有可用的。
  const other = setup({ cookies: NOTE_COOKIES, render: () => assert.fail('不应打开页面') })
  await assert.rejects(other.read(WEIBO_POST), error => reasonOf(error) === 'social_cookie_expired')
  const unreadable = setup({ readCookies: async () => { throw Error('ENOENT') }, render: () => assert.fail('不应打开页面') })
  await assert.rejects(unreadable.read(WEIBO_POST), error => reasonOf(error) === 'cookie_unreadable' && /Cookie 副本无法读取/.test(error.message))
  assert.equal(expired.renders.length + other.renders.length + unreadable.renders.length, 0)
})

test('开关关闭、没选这个网站或没登记 Cookie 副本：照常依次尝试其他读取方式，但不使用这两个网站的 Cookie 副本；失败提示带风险声明，写明由用户决定开不开', async () => {
  const shell = await fixture('blank-shell')
  for (const [social, cookieHosts, reason, cookieReason] of [
    [{ enabled: false, sites: ['weibo'] }, [['weibo.cn', 'weibo.com']], 'social_disabled', 'social_cookie_reserved'],
    [{ enabled: true, sites: ['xiaohongshu'] }, [['weibo.cn', 'weibo.com']], 'social_site_disabled', 'social_cookie_reserved'],
    [{ enabled: true, sites: ['weibo'] }, [['xiaohongshu.com']], 'social_no_cookie', 'no_cookie'],
  ]) {
    const s = setup({ social, cookieHosts, get: async url => ({ status: 200, url, contentType: 'text/html', body: Buffer.from(shell) }), render: (url, options) => {
      assert.equal(options.cookies, undefined)
      return page(shell, url)
    } })
    await assert.rejects(s.read(WEIBO_POST), error => {
      assert.deepEqual(error.attempts.map(attempt => [attempt.rung, attempt.reason]).slice(0, 5), [['weibo', reason], ['direct', 'too_short'], ['cookie', cookieReason], ['chrome', 'too_short'], ['chrome-cookie', cookieReason]])
      assert.match(error.message, /读取单条微博或小红书笔记需要开启 web\.social\.enabled/)
      assert.ok(error.message.includes(`风险声明：${SOCIAL_RISK}是否开启由用户决定，不要替用户修改配置。`), error.message)
      return true
    })
    assert.deepEqual(s.gets.map(item => [item.url, item.options.cookieHeader]), [[WEIBO_POST, undefined]])
    assert.deepEqual(s.renders.map(item => item.url), [WEIBO_POST])
  }
})

test('开关开着、选了这个网站时，网站一级的停止记录对这个网站的任何网址都有效：主页、搜索这类网址整条停下，哪一级都不跑', async () => {
  const busy = await fixture('weibo-busy')
  const store = new MemoryStore()
  const s = setup({ store, render: url => page(busy, url), get: async () => assert.fail('不应发出直接请求') })
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge')
  for (const url of ['https://weibo.com/u/1000000001', 'https://s.weibo.com/weibo?q=fixture', 'https://m.weibo.cn/detail/5200000000000002']) {
    await assert.rejects(s.read(url), error => error.socialSite === 'weibo' && reasonOf(error) === 'social_challenge' && error.attempts[0].remembered === true, url)
  }
  assert.equal(s.renders.length, 1)
  assert.equal(s.gets.length, 0)
  // 没选微博时这条记录不管其他读取方式：照常逐级读取（不带 Cookie）。
  const off = setup({ store, social: { enabled: true, sites: ['xiaohongshu'] }, render: url => page(busy, url), get: async url => ({ status: 403, url, contentType: 'text/html', body: Buffer.from('<html><body>Forbidden</body></html>') }) })
  await assert.rejects(off.read('https://weibo.com/u/1000000001'), error => !error.socialSite && error.attempts.some(attempt => attempt.rung === 'direct'))
  assert.equal(off.gets.length, 1)
})

test('这两个网站在其他读取方式里碰到验证页就停下，不再换无头 Chrome（开关关着也一样）；别的网站照旧换无头 Chrome', async () => {
  const challenge = await readFile(new URL('./fixtures/web/challenge.html', import.meta.url), 'utf8')
  for (const status of [200, 403]) {
    const s = setup({ social: { enabled: false }, get: async url => ({ status, url, contentType: 'text/html', body: Buffer.from(challenge) }), render: () => assert.fail('不应换无头 Chrome') })
    await assert.rejects(s.read(WEIBO_POST), error => {
      assert.equal(error.attempts.at(-1).rung, 'direct')
      assert.equal(error.attempts.at(-1).reason, 'challenge')
      assert.match(error.message, /微博、小红书返回验证页后不再尝试其他读取方式/)
      return true
    })
    assert.equal(s.renders.length, 0)
  }
  const article = setup({ social: { enabled: false }, get: async url => ({ status: 200, url, contentType: 'text/html', body: Buffer.from(challenge) }), render: url => page(`<html><head><title>文章</title></head><body><article><p>${'公开文章的正文。'.repeat(40)}</p></article></body></html>`, url) })
  assert.equal((await article.read('https://example.com/a')).rung, 'chrome')
})

test('其他读取方式照同一套规矩：任何一级经过登录页、访客页或删除提示，页面需要登录，或者小红书页面写着没有登录，就停下、不换下一级；无头 Chrome 在这些页发出之前就停下', async () => {
  const [shell, login, loggedOut, note] = await Promise.all([fixture('blank-shell'), fixture('weibo-login'), fixture('xiaohongshu-logged-out'), fixture('xiaohongshu-note')])
  const html = body => async url => ({ status: 200, url, contentType: 'text/html', body: Buffer.from(body) })
  const lastAttempt = error => [error.attempts.at(-1).rung, error.attempts.at(-1).reason]
  // 直接请求被跳到访客页：按需要登录停下，不打开无头 Chrome。
  const redirected = setup({ social: { enabled: false }, get: async () => ({ status: 200, url: VISITOR, redirects: [VISITOR], contentType: 'text/html', body: Buffer.from(shell) }), render: () => assert.fail('不应换无头 Chrome') })
  await assert.rejects(redirected.read(WEIBO_POST), error => {
    assert.deepEqual(lastAttempt(error), ['direct', 'login'])
    assert.match(error.message, /跳转到登录页或访客页、或者页面需要登录后，不再尝试其他读取方式/)
    return true
  })
  // 页面本身是登录页（有密码框）：同样停下。
  const signin = setup({ social: { enabled: false }, get: html(login), render: () => assert.fail('不应换无头 Chrome') })
  await assert.rejects(signin.read(WEIBO_POST), error => { assert.deepEqual(lastAttempt(error), ['direct', 'login']); return true })
  // 无头 Chrome（不带 Cookie）要跳到访客页：在发出之前停下，访客页不加载。
  const loaded = []
  const chrome = setup({ social: { enabled: false }, get: html(shell), render: travel([VISITOR, WEIBO_POST], url => page(shell, url), loaded) })
  await assert.rejects(chrome.read(WEIBO_POST), error => { assert.deepEqual(lastAttempt(error), ['chrome', 'login']); return true })
  assert.deepEqual(loaded, [WEIBO_POST])
  assert.equal(chrome.renders[0].options.cookies, undefined)
  for (const [hop, expected] of [[VISITOR, true], ['https://www.xiaohongshu.com/website-login/captcha', false], [WEIBO_POST, false], ['https://www.example.com/landing', false]]) {
    for (const mainFrame of [true, false]) assert.equal(chrome.renders[0].options.stopAt(hop, { mainFrame }), expected, `${hop} ${mainFrame}`)
  }
  // 小红书：页面数据写着没有登录（盖着登录墙）时不读；直接请求和无头 Chrome 都一样。这里的页面看不出登录提示、正文也够长，只能按页面数据判断。
  const walledPage = loggedOut.replace('<div class="login-modal"><p>登录后查看更多内容</p></div>', '').replace('今天记录了三次潮汐。</div>', `${'今天记录了三次潮汐，海水退得很远。'.repeat(20)}</div>`)
  const walled = setup({ social: { enabled: false }, get: html(walledPage), render: () => assert.fail('不应换无头 Chrome') })
  await assert.rejects(walled.read(NOTE_URL), error => { assert.deepEqual(lastAttempt(error), ['direct', 'login']); return true })
  const walledChrome = setup({ social: { enabled: false }, get: async url => ({ status: 503, url, contentType: 'text/html', body: Buffer.from('<html><body>忙</body></html>') }), render: url => page(walledPage, url) })
  await assert.rejects(walledChrome.read(NOTE_URL), error => { assert.deepEqual(lastAttempt(error), ['chrome', 'login']); return true })
  // 页面数据去掉「没有登录」以后，同一个页面照常读到：上面停下靠的是页面数据。
  const readable = setup({ social: { enabled: false }, get: html(walledPage.replace('"loggedIn":false', '"loggedIn":true')), render: () => assert.fail('不应换无头 Chrome') })
  assert.equal((await readable.read(NOTE_URL)).rung, 'direct')
  // 小红书跳到删除提示：停下。
  const gone = `https://www.xiaohongshu.com/404?error_code=300031&error_msg=${encodeURIComponent('当前笔记暂时无法浏览')}`
  const deleted = setup({ social: { enabled: false }, get: async () => ({ status: 200, url: gone, redirects: [gone], contentType: 'text/html', body: Buffer.from(shell) }), render: () => assert.fail('不应换无头 Chrome') })
  await assert.rejects(deleted.read(NOTE_URL), error => {
    assert.deepEqual(lastAttempt(error), ['direct', 'social_deleted'])
    assert.match(error.message, /提示内容已删除或无法浏览后，不再尝试其他读取方式/)
    return true
  })
  // 页面数据写着已登录的小红书页面不按需要登录停下；其他网站的登录页照旧换无头 Chrome，也不给 stopAt。
  const signedIn = setup({ social: { enabled: false }, get: html(note), render: url => page(note, url) })
  const attempts = await signedIn.read(NOTE_URL).then(record => record.attempts, error => error.attempts)
  assert.ok(attempts.some(attempt => attempt.rung === 'direct') && attempts.every(attempt => attempt.reason !== 'login'), JSON.stringify(attempts))
  const other = setup({ social: { enabled: false }, get: html(login), render: (url, options) => { assert.equal(options.stopAt, undefined); return page(`<html><head><title>文章</title></head><body><article><p>${'公开文章的正文。'.repeat(40)}</p></article></body></html>`, url) } })
  assert.equal((await other.read('https://example.com/a')).rung, 'chrome')
})

test('其他读取方式的状态码照带 Cookie 读取的规矩：401 需要登录，403、412、418、429、461、471 验证或风控，404、410 删除，都在这一级停下、不开无头 Chrome；其他状态码和其他网站照旧', async () => {
  const deleted = await fixture('weibo-deleted')
  const answer = (status, body = '') => async url => ({ status, url, contentType: 'text/html', body: Buffer.from(body) })
  for (const [url, status, body, reason] of [
    [NOTE_URL, 461, '', 'challenge'], [NOTE_URL, 471, '<html><body>请稍后再试</body></html>', 'challenge'],
    [WEIBO_POST, 418, '<html><body>418</body></html>', 'challenge'], [WEIBO_POST, 429, '', 'challenge'], [WEIBO_POST, 412, '', 'challenge'],
    [WEIBO_POST, 403, '<html><body>拒绝访问</body></html>', 'challenge'], [WEIBO_POST, 403, deleted, 'social_deleted'],
    [WEIBO_POST, 401, '', 'login'], [WEIBO_POST, 404, '<html><body>404</body></html>', 'social_deleted'], [NOTE_URL, 410, '', 'social_deleted'],
  ]) {
    const s = setup({ social: { enabled: false }, get: answer(status, body), render: () => assert.fail('不应换无头 Chrome') })
    await assert.rejects(s.read(url), error => {
      assert.deepEqual(error.attempts.at(-1), { rung: 'direct', ok: false, reason, status, ms: 0 }, `${url} ${status}`)
      return true
    })
    assert.equal(s.renders.length, 0, `${url} ${status}`)
  }
  // 无头 Chrome 那一级同样按状态码停下。
  const chrome = setup({ social: { enabled: false }, get: answer(500, '<html><body>服务器错误</body></html>'), render: url => page('<html><body></body></html>', url, 429) })
  await assert.rejects(chrome.read(WEIBO_POST), error => { assert.deepEqual(error.attempts.at(-1), { rung: 'chrome', ok: false, reason: 'challenge', status: 429, ms: 0 }); return true })
  // 开关开着、选了这个网站时，状态码判出的验证或风控也记在网站上。
  const recorded = setup({ get: answer(429), render: () => assert.fail('不应打开页面') })
  await assert.rejects(recorded.read('https://weibo.com/u/1000000001'), error => /已记下这个结果，7 天内不再请求该网站/.test(error.message))
  await assert.rejects(recorded.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && error.attempts[0].remembered === true)
  assert.equal(recorded.renders.length, 0)
  // 别的状态码照旧换下一级；其他网站的 429 也照旧换无头 Chrome。
  const shell = await fixture('blank-shell')
  const server = setup({ social: { enabled: false }, get: answer(500, '<html><body>服务器错误</body></html>'), render: url => page(shell, url) })
  await assert.rejects(server.read(WEIBO_POST), error => { assert.deepEqual(error.attempts.map(attempt => [attempt.rung, attempt.reason]).slice(1, 4), [['direct', 'http_500'], ['cookie', 'no_cookie'], ['chrome', 'too_short']]); return true })
  const other = setup({ social: { enabled: false }, get: answer(429), render: url => page(`<html><head><title>文章</title></head><body><article><p>${'公开文章的正文。'.repeat(40)}</p></article></body></html>`, url) })
  assert.equal((await other.read('https://example.com/a')).rung, 'chrome')
})

test('开关开着、选了这个网站时，不带 Cookie 的读取碰到验证页也记在网站上：之后带 Cookie 的单条读取同样先停下；没选这个网站时不记', async () => {
  const challenge = await readFile(new URL('./fixtures/web/challenge.html', import.meta.url), 'utf8')
  const get = async url => ({ status: 200, url, contentType: 'text/html', body: Buffer.from(challenge) })
  const s = setup({ get, render: () => assert.fail('不应打开页面') })
  await assert.rejects(s.read('https://weibo.com/u/1000000001'), error => /返回验证页后不再尝试其他读取方式。已记下这个结果，7 天内不再请求该网站。/.test(error.message))
  await assert.rejects(s.read(WEIBO_POST), error => error.socialSite === 'weibo' && reasonOf(error) === 'social_challenge' && error.attempts[0].remembered === true)
  assert.equal(s.renders.length, 0)
  assert.equal(s.gets.length, 1)
  const off = setup({ social: { enabled: true, sites: ['xiaohongshu'] }, get, render: () => assert.fail('不应打开页面') })
  await assert.rejects(off.read('https://weibo.com/u/1000000001'), error => !/已记下这个结果/.test(error.message))
  assert.ok(![...off.store.rows.keys()].some(key => key.startsWith('stop-')))
})

const EXAMPLE_COOKIE = { name: 'site', value: 'example-session', domain: 'example.com', path: '/', secure: true, httpOnly: false, expires: 0, hostOnly: false }
const ARTICLE = `<html><head><title>文章</title></head><body><article><p>${'这是一篇公开文章的正文。'.repeat(30)}</p></article></body></html>`

test('其他网站用 Cookie 副本请求时跳转到微博、小红书，跳过去的请求不带这两个网站的 Cookie 副本', async () => {
  const sent = []
  const s = setup({ cookieHosts: [['example.com'], ['weibo.cn', 'xiaohongshu.com']], cookies: [...WEIBO_COOKIES, ...NOTE_COOKIES, EXAMPLE_COOKIE], render: () => assert.fail('不应打开页面'),
    get: async (url, options) => {
      if (!options.cookieHeader) return { status: 403, url, contentType: 'text/html', body: Buffer.from('<html><body>Forbidden</body></html>') }
      // 请求器每跳一次都按新网址取 Cookie 头；这里替它取起始网址和两个跳转目标的。
      for (const next of [url, 'https://m.weibo.cn/detail/5200000000000001', 'https://www.xiaohongshu.com/explore/x']) sent.push(await options.cookieHeader(new URL(next)))
      return { status: 200, url, contentType: 'text/html', body: Buffer.from(ARTICLE) }
    } })
  assert.equal((await s.read('https://example.com/a')).rung, 'cookie')
  assert.deepEqual(sent, ['site=example-session', '', ''])
})

test('用 Cookie 副本读到的普通网页里，放在微博、小红书上的图片下载时不带这两个网站的 Cookie 副本', async () => {
  const dir = await realpath(await tempDir('media-look-social-image-'))
  const config = createConfig(Schema).resolveConfig({ deniedPaths: [], web: { cookies: [{ hosts: ['example.com'], file: '/fixture/example.cookies' }, { hosts: ['weibo.cn'], file: '/fixture/weibo.cookies' }] } })
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#336699' } }).png().toBuffer()
  const sent = []
  const article = { title: '文章', site: 'example.com', chars: 6, markdown: '正文', text: '正文', sections: [{ id: 'sec1', level: 0, heading: '正文', text: '正文', images: ['img1', 'img2'] }],
    images: [{ id: 'img1', src: 'https://example.com/a.png', alt: '', section: 'sec1' }, { id: 'img2', src: 'https://m.weibo.cn/fixture.png', alt: '', section: 'sec1' }] }
  const web = createWeb({ config, ladder: { async read(url) { return { kind: 'page', page: article, rung: 'cookie', attempts: [{ rung: 'cookie', ok: true, ms: 1 }], url, fetchedAt: Date.now(), warnings: [] } } },
    fetcher: { async get(url, options) { sent.push(await options.cookieHeader(new URL(url))); return { status: 200, url, contentType: 'image/png', body: png } } },
    cache: { async get() {}, async put() {} }, io: { root: dir }, sharp, run: async () => { throw Error('不应运行') }, tmpDir: join(dir, 'tmp'), readCookies: async () => [...WEIBO_COOKIES, EXAMPLE_COOKIE] })
  for (const at of ['img1', 'img2']) await web.zoom('https://example.com/a', parseAnchor(at), { target: 'https://example.com/a' }, {})
  assert.deepEqual(sent, ['site=example-session', ''])
})

test('同一网站每分钟最多 web.social.maxPerMinute 次，超过时等到最早一次满一分钟，等待写进说明；另一个网站不受影响', async () => {
  const note = await fixture('xiaohongshu-note')
  const s = setup({ social: { enabled: true, sites: ['weibo', 'xiaohongshu'], maxPerMinute: 2 }, render: url => (url.includes('weibo') ? weiboPage(url) : page(note, url)) })
  const start = s.now()
  await s.read('https://m.weibo.cn/detail/5200000000000001')
  s.advance(1000)
  await s.read('https://m.weibo.cn/detail/5200000000000002')
  await s.read(NOTE_URL)
  assert.deepEqual(s.sleeps, [])
  const third = await s.read('https://m.weibo.cn/detail/5200000000000003')
  assert.deepEqual(s.sleeps, [59000])
  assert.equal(s.renders.at(-1).at, start + 60000)
  assert.ok(third.warnings.includes('已按 web.social.maxPerMinute（每分钟 2 次）等待 59 秒后读取。'), third.warnings.join('\n'))
})

test('限速计数读不了或已损坏时从严：按这一分钟的额度已满等满 60 秒再读取', async () => {
  for (const broken of [async () => { throw Object.assign(Error('权限不够'), { code: 'EACCES' }) }, async () => '{ 不是 JSON']) {
    const store = new MemoryStore()
    const read = store.read.bind(store)
    store.read = async key => (key.startsWith('rate-') ? broken() : read(key))
    const s = setup({ store, render: weiboPage })
    const start = s.now()
    const record = await s.read(WEIBO_POST)
    assert.deepEqual(s.sleeps, [60000])
    assert.equal(s.renders[0].at, start + 60000)
    assert.ok(record.warnings.includes('限速计数无法读取，按这一分钟的额度已满处理，等待 60 秒后读取。'), record.warnings.join('\n'))
  }
})

test('同一网站同时只读取一条：并发的读取排队，前一条结束才打开下一页；排队中取消的不占位置；不同网站互不等待', async () => {
  const note = await fixture('xiaohongshu-note')
  const gates = [], opened = []
  let active = 0, most = 0
  const s = setup({ render: async url => {
    opened.push(url)
    active++; most = Math.max(most, active)
    const gate = deferred(); gates.push(gate)
    await gate.promise
    active--
    return url.includes('weibo') ? weiboPage(url) : page(note, url)
  } })
  const first = s.read('https://m.weibo.cn/detail/5200000000000001')
  const cancel = new AbortController()
  const second = s.read('https://m.weibo.cn/detail/5200000000000002', { signal: cancel.signal })
  const third = s.read('https://m.weibo.cn/detail/5200000000000003')
  const other = s.read(NOTE_URL)
  await until(() => opened.length >= 2)
  // 两个网站各打开了一页，先后不定；微博的第二、三条在排队。
  assert.deepEqual([...opened].sort(), ['https://m.weibo.cn/detail/5200000000000001', NOTE_URL].sort())
  cancel.abort(new Error('已取消'))
  await assert.rejects(second, /已取消/)
  gates[opened.indexOf(NOTE_URL)].resolve()
  await other
  gates[opened.indexOf('https://m.weibo.cn/detail/5200000000000001')].resolve()
  await first
  await until(() => opened.length >= 3)
  assert.deepEqual(opened.slice(2), ['https://m.weibo.cn/detail/5200000000000003'])
  gates[2].resolve()
  await third
  assert.equal(most, 2)
})

test('两个读取器（两个进程）共用数据目录里的记录和文件锁时，同一网站也不会同时读取两条', async () => {
  const dir = await realpath(await tempDir('media-look-social-lock-'))
  const config = createConfig(Schema).resolveConfig({ cache: { dir }, web: { social: { enabled: true, sites: ['weibo'] }, cookies: [{ hosts: ['weibo.cn'], file: '/fixture/weibo.cookies' }] } })
  let active = 0, most = 0
  const chrome = { async render(url) { active++; most = Math.max(most, active); await sleep(150); active--; return weiboPage(url) } }
  const readers = await Promise.all([1, 2].map(async () => {
    const io = createIo(config, { sharp })
    await io.initialize()
    return createSocial({ config, chrome, store: new FileStore(join(dir, 'web-social')), withLock: io.withLock, readCookies: async () => WEIBO_COOKIES, cookieVersion: async () => 'v1' })
  }))
  const plan = url => planSocial(config, new URL(url))
  const urls = ['https://m.weibo.cn/detail/5200000000000001', 'https://m.weibo.cn/detail/5200000000000002']
  const records = await Promise.all(readers.map((reader, index) => reader.read(new URL(urls[index]), plan(urls[index]))))
  assert.deepEqual(records.map(record => record.rung), ['weibo', 'weibo'])
  assert.equal(most, 1)
  const log = JSON.parse(await new FileStore(join(dir, 'web-social')).read('rate-weibo'))
  assert.equal(log.times.length, 2)
})

/** 网页层加假的读取阶梯，外面套上服务层：看风险声明、截图和导出。blocked 是假的网站一级停止记录查询，render 是截图用的假浏览器。 */
async function webSetup({ read, social = { enabled: true, sites: ['weibo'] }, get, blocked = async () => {}, challenged = async () => {}, render, waitMs = 30000, jobs = createJobs({ keepMs: 60000 }) } = {}) {
  const dir = await realpath(await tempDir('media-look-social-web-'))
  const config = createConfig(Schema).resolveConfig({ deniedPaths: [], web: { social, cookies: [{ hosts: ['weibo.cn'], file: '/fixture/weibo.cookies' }] } })
  const records = new Map(), reads = [], renders = [], checks = []
  const ladder = { async read(url, scope) { reads.push(url); return read(url, scope) } }
  const chrome = { async render(url, options) { renders.push({ url, options }); if (!render) throw Error('不应截图'); return render(url, options) } }
  const io = { root: dir, async saveArtifact(hash, name, bytes) { const path = join(dir, `${hash}-${name}`); await writeFile(path, bytes); return path } }
  const reader = { challenged, async blocked(site) { checks.push(site); return blocked(site) } }
  const web = createWeb({ config, ladder, fetcher: { async get(url, options) { if (!get) throw Error('不应请求'); return get(url, options) } }, chrome, social: reader, cache: { async get(key) { return records.get(key) }, async put(key, value) { records.set(key, structuredClone(value)) } }, io, sharp, run: async () => { throw Error('不应运行') }, tmpDir: join(dir, 'tmp') })
  const service = createLookService({ config, sharp, run: async () => { throw Error('不应运行') }, jobs, tmpDir: dir, waitMs, web })
  return { dir, config, web, service, reads, renders, checks, records }
}
const weiboRecord = () => {
  const url = `https://m.weibo.cn/status/${WEIBO_BID}`
  return { kind: 'page', page: socialPage('weibo', extractWeibo(WEIBO_BASE, { id: WEIBO_BID }), url), rung: 'weibo', attempts: [{ rung: 'weibo', ok: true, ms: 3 }], url, fetchedAt: Date.parse('2026-11-23T08:00:00Z'), warnings: [] }
}
const session = (id, more = {}) => ({ scope: { agent: { id }, ...more } })

test('风险声明：每个会话第一次交出微博、小红书的结果时随结果给一次，给模型和卡片各一份；MCP 入口没有会话，每个服务进程给一次', async () => {
  const record = weiboRecord()
  const s = await webSetup({ read: async () => record })
  const first = await s.service.look({ target: WEIBO_POST }, session('session-a'))
  assert.equal(first.lines[0], MODEL_RISK)
  assert.equal(first.ui.notes[0], CARD_RISK)
  assert.match(first.lines.join('\n'), /读取方式：微博移动页加 Cookie 副本/)
  // 网页层给结果做的标记不交出去。
  assert.equal(first.socialRisk, undefined)
  const again = await s.service.find({ target: WEIBO_POST, query: '潮汐' }, session('session-a'))
  assert.ok(!again.lines.includes(MODEL_RISK) && !again.ui.notes.includes(CARD_RISK))
  const other = await s.service.zoom({ target: WEIBO_POST, at: 'sec1' }, session('session-b'))
  assert.equal(other.lines[0], MODEL_RISK)
  const mcp = await s.service.look({ target: WEIBO_POST }, {})
  assert.equal(mcp.lines[0], MODEL_RISK)
  assert.ok(!(await s.service.look({ target: WEIBO_POST, about: '潮汐' }, {})).lines.includes(MODEL_RISK))
  // 普通网页不给声明。
  const plain = await webSetup({ read: async url => ({ ...record, rung: 'chrome', url }) })
  assert.ok(!(await plain.service.look({ target: 'https://example.com/a' }, session('session-a'))).lines.includes(MODEL_RISK))
})

test('读取失败也算第一次：结果的原因后面接风险声明，卡片同样显示；同一会话第二次失败不再给', async () => {
  const failure = () => Object.assign(new LookError('fetch_failed', '微博移动页加 Cookie 副本：需要登录。'), { attempts: [{ rung: 'weibo', ok: false, reason: 'social_login', ms: 0 }], socialSite: 'weibo' })
  const s = await webSetup({ read: async () => { throw failure() } })
  const result = await s.service.look({ target: WEIBO_POST }, session('session-c'))
  assert.equal(result.kind, 'error')
  assert.deepEqual(result.lines, ['微博移动页加 Cookie 副本：需要登录。', MODEL_RISK])
  assert.deepEqual(result.ui.notes, [CARD_RISK])
  assert.deepEqual(result.ui.steps, [{ rung: 'weibo', state: 'failed', reason: 'social_login', ms: 0 }])
  const again = await s.service.look({ target: WEIBO_POST, about: '潮汐' }, session('session-c'))
  assert.deepEqual(again.lines, ['微博移动页加 Cookie 副本：需要登录。'])
  assert.equal(again.ui.notes, undefined)
})

test('风险声明在交出结果或报错时才记成已给：第一次调用位置不存在或图片下载失败时，报错带上声明，之后同一会话不再给；调用已取消时不给', async () => {
  const record = weiboRecord()
  const s = await webSetup({ read: async () => record, get: async url => ({ status: 403, url, contentType: 'text/html', body: Buffer.from('forbidden') }) })
  const missing = await s.service.zoom({ target: WEIBO_POST, at: 'img9' }, session('session-anchor'))
  assert.equal(missing.code, 'bad_anchor')
  assert.equal(missing.lines.at(-1), MODEL_RISK)
  assert.deepEqual(missing.ui.notes, [CARD_RISK])
  assert.ok(!(await s.service.look({ target: WEIBO_POST }, session('session-anchor'))).lines.includes(MODEL_RISK))
  const image = await s.service.zoom({ target: WEIBO_POST, at: 'img1' }, session('session-image'))
  assert.equal(image.code, 'fetch_failed')
  assert.match(image.lines[0], /HTTP 403/)
  assert.equal(image.lines.at(-1), MODEL_RISK)
  assert.ok(!(await s.service.look({ target: WEIBO_POST }, session('session-image'))).lines.includes(MODEL_RISK))
  // 调用已经取消时不给，也不记成已给。
  const cancelled = new AbortController(); cancelled.abort(new Error('已取消'))
  const stopped = await s.service.zoom({ target: WEIBO_POST, at: 'img9' }, session('session-cancel', { signal: cancelled.signal }))
  assert.equal(stopped.kind, 'error')
  assert.ok(!stopped.lines.includes(MODEL_RISK))
  assert.equal((await s.service.look({ target: WEIBO_POST }, session('session-cancel'))).lines[0], MODEL_RISK)
})

test('「进行中」时每次都给风险声明、不记成已给：后台做完以后，同一会话第一次交出的完成结果仍然带声明，之后不再给', async () => {
  const record = weiboRecord()
  const gate = deferred()
  // 前两次调用只等 20 毫秒就回「进行中」；后台做完以后的调用要读到完成的结果，改为等到做完。
  const jobs = createJobs({ keepMs: 60000 })
  let waitMs = 20
  const s = await webSetup({ read: async () => { await gate.promise; return record }, jobs: { ...jobs, run: (key, task, options) => jobs.run(key, task, { ...options, waitMs }) } })
  for (let round = 0; round < 2; round++) {
    const waiting = await s.service.look({ target: WEIBO_POST }, session('session-pending'))
    assert.equal(waiting.kind, 'pending')
    assert.equal(waiting.lines[0], MODEL_RISK)
    assert.deepEqual(waiting.ui.notes, [CARD_RISK])
  }
  gate.resolve()
  await until(() => !jobs.busy())
  waitMs = 60000
  // 任务键不同的调用读到后台做完的结果：这是第一次交出完成的结果，带声明。
  const about = await s.service.look({ target: WEIBO_POST, about: '潮汐' }, session('session-pending'))
  assert.equal(about.kind, 'web')
  assert.equal(about.lines[0], MODEL_RISK)
  // 原来那个任务的结果交出时不再带。
  const done = await s.service.look({ target: WEIBO_POST }, session('session-pending'))
  assert.equal(done.kind, 'web')
  assert.ok(!done.lines.includes(MODEL_RISK))
  // 不会改用微博、小红书读取的网址，「进行中」时不给。
  const plainGate = deferred()
  const plain = await webSetup({ read: async url => { await plainGate.promise; return { ...record, rung: 'chrome', url } }, waitMs: 20 })
  const plainWaiting = await plain.service.look({ target: 'https://example.com/a' }, session('session-pending'))
  assert.equal(plainWaiting.kind, 'pending')
  assert.ok(!plainWaiting.lines.includes(MODEL_RISK))
  plainGate.resolve()
})

test('带 Cookie 打开过页面之后报 too_large、blocked_url 的报错也带风险声明', async () => {
  for (const code of ['too_large', 'blocked_url']) {
    const s = setup({ render: () => { throw new LookError(code, code === 'too_large' ? '渲染后的网页超过 web.maxPageMB，未读取正文' : '安全限制：网页目标地址或端口不允许访问') } })
    const dir = await realpath(await tempDir('media-look-social-limit-'))
    const web = createWeb({ config: s.config, ladder: { read: (url, scope) => s.read(url, scope) }, social: s.social, fetcher: { async get() { throw Error('不应请求') } }, cache: { async get() {}, async put() {} }, io: { root: dir }, sharp, run: async () => { throw Error('不应运行') }, tmpDir: join(dir, 'tmp') })
    const service = createLookService({ config: s.config, sharp, run: async () => { throw Error('不应运行') }, jobs: createJobs({ keepMs: 1000 }), tmpDir: dir, waitMs: 30000, web })
    const result = await service.look({ target: WEIBO_POST }, session(`session-${code}`))
    assert.equal(result.code, code)
    assert.equal(result.lines.at(-1), MODEL_RISK)
    assert.equal(s.renders.length, 1)
  }
})

test('开关开着、选了这个网站时，截图和下载请求这两个网站之前先查网站一级的停止记录；截图时登录页、访客页在发出之前就停下', async () => {
  const target = 'https://weibo.com/u/1000000001'
  const anonymous = { kind: 'page', rung: 'chrome', attempts: [{ rung: 'chrome', ok: true, ms: 1 }], url: target, fetchedAt: Date.now(), warnings: [],
    page: { title: '微博', site: 'weibo.com', chars: 2, markdown: '正文', text: '正文', sections: [{ id: 'sec1', level: 0, heading: '正文', text: '正文', images: ['img1'] }], images: [{ id: 'img1', src: 'https://m.weibo.cn/fixture.png', alt: '', section: 'sec1' }] } }
  const whole = { kind: 'whole', region: { x: 0, y: 0, w: 1, h: 0.3 } }
  const stop = () => Object.assign(new LookError('fetch_failed', '微博移动页加 Cookie 副本：出现验证页或风控页，已停止，不绕过。'), { attempts: [{ rung: 'weibo', ok: false, reason: 'social_challenge', ms: 0, remembered: true }], socialSite: 'weibo' })
  const s = await webSetup({ read: async () => anonymous, blocked: async () => { throw stop() }, get: async () => assert.fail('不应下载'), render: () => assert.fail('不应截图') })
  await assert.rejects(s.web.zoom(target, whole, { target }, {}), error => error.socialSite === 'weibo' && /出现验证页或风控页/.test(error.message))
  await assert.rejects(s.web.zoom(target, parseAnchor('img1'), { target }, {}), error => error.socialSite === 'weibo')
  const fetched = await s.web.fetch(target, { target }, {})
  assert.match(fetched.lines.join('\n'), /截图未获取，Markdown 已保留。微博移动页加 Cookie 副本：出现验证页或风控页/)
  assert.deepEqual(s.checks, ['weibo', 'weibo', 'weibo'])
  assert.equal(s.renders.length, 0)
  // 开关关着时不查停止记录；截图照样给 stopAt，要跳到访客页时在发出之前停下。
  const loaded = []
  const off = await webSetup({ social: { enabled: false }, read: async () => anonymous, render: travel([VISITOR], url => page('<html><body>不应加载</body></html>', url), loaded) })
  await assert.rejects(off.web.zoom(target, whole, { target }, {}), error => error.code === 'fetch_failed' && /未获取网页截图/.test(error.message))
  assert.match((await off.web.fetch(target, { target }, {})).lines.join('\n'), /截图未获取：页面需要登录，Markdown 已保留。/)
  assert.deepEqual(off.checks, [])
  assert.deepEqual(loaded, [target, target])
  assert.equal(typeof off.renders[0].options.stopAt, 'function')
})

test('微博、小红书的结果不截取网页：look_zoom 的 @x,y,w,h 直接说明且不先读页面，look_fetch 只保存 Markdown', async () => {
  const record = weiboRecord()
  const s = await webSetup({ read: async () => record })
  await assert.rejects(s.web.zoom(WEIBO_POST, { kind: 'whole', region: { x: 0, y: 0, w: 1, h: 0.3 } }, { target: WEIBO_POST }, {}), error => error.code === 'not_yet' && /不截取网页/.test(error.message))
  assert.deepEqual(s.reads, [])
  // 开关关掉以后，缓存里的微博结果同样不截图。
  const off = await webSetup({ read: async () => record, social: { enabled: false } })
  await off.web.look(WEIBO_POST, { target: WEIBO_POST }, {})
  await assert.rejects(off.web.zoom(WEIBO_POST, { kind: 'whole', region: { x: 0, y: 0, w: 1, h: 0.3 } }, { target: WEIBO_POST }, {}), error => error.code === 'not_yet')
  const saved = join(s.dir, 'weibo.md')
  const result = await s.web.fetch(WEIBO_POST, { target: WEIBO_POST, saveTo: saved, guardWrite: async path => path }, {})
  assert.deepEqual(result.ui.files.map(file => file.role), ['markdown'])
  assert.match(result.lines.join('\n'), /未截图：微博、小红书只读取正文和图片，不截取网页。/)
  assert.match(await readFile(saved, 'utf8'), /^# 海边记录者的微博\n/)
  assert.deepEqual(s.renders, [])
})

test('仅探测写明会不会改用微博、小红书读取，不发请求', async () => {
  const lines = async (social, url = WEIBO_POST) => (await (await webSetup({ read: async () => assert.fail('不应读取'), social })).web.look(url, { target: url, dryRun: true }, {})).lines.join('\n')
  assert.match(await lines({ enabled: true, sites: ['weibo'] }), /读取时使用微博移动页加 Cookie 副本：同一网站每分钟最多 6 次/)
  assert.match(await lines({ enabled: false }), /未开启微博、小红书读取（web\.social\.enabled）；读取时按其他读取方式依次尝试，不使用 Cookie 副本/)
  assert.match(await lines({ enabled: true, sites: ['weibo'] }, 'https://weibo.com/u/1000000001'), /微博只支持读取单条内容/)
  assert.doesNotMatch(await lines({ enabled: true, sites: ['weibo'] }, 'https://example.com/a'), /微博/)
})

test('两个入口共用的网页运行时：真的 Cookie 副本文件和无头 Chrome 读取逻辑，假的浏览器进程；不解析域名，记录和锁放在数据目录，结果带风险声明和读取方式', async () => {
  const dir = await realpath(await tempDir('media-look-social-runtime-'))
  const cookieFile = join(dir, 'weibo.cookies.txt')
  await writeFile(cookieFile, '# Netscape HTTP Cookie File\n.weibo.cn\tTRUE\t/\tTRUE\t0\tSUB\tfixture-session-value\n', { mode: 0o600 })
  const pages = { post: WEIBO_BASE, login: await fixture('weibo-login') }
  const dataDir = join(dir, 'data'), cacheDir = join(dir, 'cache')
  const config = { ...createConfig(Schema).resolveConfig({ cache: { dir: cacheDir }, deniedPaths: [], web: { chrome: { path: '/fixture/Google Chrome' }, social: { enabled: true, sites: ['weibo'] }, cookies: [{ hosts: ['weibo.cn'], file: cookieFile }] } }), dataDir }
  const io = createIo(config, { sharp })
  await io.initialize()
  const cache = new Cache({ store: new FileStore(join(cacheDir, 'entries')), now: Date.now, ttlMs: 86400000, maxBytes: 1e8 })
  const visits = [], installed = []
  const launch = async () => ({ process: () => null, async close() {}, async newPage() {
    let current
    const html = () => current.includes('5200000000000009') ? pages.login : pages.post
    return { on() {}, isClosed: () => false, async setViewport() {}, async setBypassServiceWorker() {}, async setRequestInterception() {},
      async setCookie(...cookies) { installed.push(...cookies) },
      async goto(url) { visits.push(url); current = url; return { status: () => 200, headers: () => ({}) } },
      async evaluate() { return html().length }, async content() { return html() }, async title() { return '' },
      url: () => current.includes('5200000000000009') ? 'https://passport.weibo.cn/signin/login' : current }
  } })
  const web = createWebRuntime({ config, cache, io, sharp, run: async () => { throw Error('不应运行') }, tmpDir: join(dir, 'tmp'), lookup: () => { throw Error('不应解析域名') }, launch })
  const service = createLookService({ config, sharp, run: async () => { throw Error('不应运行') }, jobs: createJobs({ keepMs: 1000 }), tmpDir: dir, waitMs: 30000, web })
  try {
    const result = await service.look({ target: WEIBO_POST }, { scope: { agent: { id: 'session-e2e' } } })
    assert.equal(result.kind, 'web', result.lines.join('\n'))
    assert.equal(result.lines[0], MODEL_RISK)
    assert.match(result.lines.join('\n'), /读取方式：微博移动页加 Cookie 副本/)
    assert.match(result.material.join('\n'), /作者：海边记录者[\s\S]*发布时间：2026-11-22T20:15:00\+08:00[\s\S]*今天去海边记录了潮汐/)
    assert.deepEqual(visits, [`https://m.weibo.cn/status/${WEIBO_BID}`])
    assert.deepEqual(installed, [{ name: 'SUB', value: 'fixture-session-value', path: '/', secure: true, httpOnly: false, domain: '.weibo.cn' }])
    assert.ok(!JSON.stringify(result).includes('fixture-session-value'))
    const cached = await service.find({ target: WEIBO_POST, query: '潮汐' }, { scope: { agent: { id: 'session-e2e' } } })
    assert.ok(!cached.lines.includes(MODEL_RISK))
    assert.equal(visits.length, 1)
    const failed = await service.look({ target: 'https://m.weibo.cn/detail/5200000000000009' }, { scope: { agent: { id: 'session-e2e-2' } } })
    assert.equal(failed.kind, 'error')
    assert.equal(failed.code, 'fetch_failed')
    assert.match(failed.lines[0], /需要登录/)
    assert.equal(failed.lines.at(-1), MODEL_RISK)
    // 停止记录、限速计数和锁都在数据目录，缓存目录里没有。
    const kept = await readdir(join(dataDir, 'web-social'))
    assert.ok(kept.includes('rate-weibo.json') && kept.some(name => name.startsWith('stop-')), kept.join(' '))
    assert.ok((await readdir(join(dataDir, 'locks'))).includes('web-social-weibo.sqlite'))
    assert.ok(!(await readdir(cacheDir)).includes('web-social'))
  } finally { await web.close() }
})

test('笔记分享参数只用于打开页面，不进入网页记录、下一步或 Markdown', async () => {
  const html = await fixture('xiaohongshu-note')
  for (const url of ['https://xhslink.com/a/AbC123', NOTE_URL]) {
    const s = setup({ render: address => page(html, address), get: async () => ({ status: 302, location: NOTE_URL }) })
    const w = await webSetup({ read: async address => ({ ...await s.read(address), fetchedAt: Date.now() }) })
    w.config.web = s.config.web
    const look = await w.web.look(url)
    const saved = await w.web.fetch(url)
    const markdown = await readFile(saved.ui.files[0].path, 'utf8')
    assert.deepEqual(s.renders.map(render => render.url), [NOTE_URL])
    assert.ok(markdown.includes(NOTE_ID))
    assert.doesNotMatch(JSON.stringify([look, saved, ...w.records.values(), markdown]), /fixture-token|xsec_source/)
    const next = await w.web.zoom(look.next[0].match(/target='([^']+)'/)[1], parseAnchor('sec1'))
    assert.ok(next.ui.cache.hit)
  }
})

for (const stage of ['预检', '预检异常', '正文异常', '正文超限', '短链', '短链异常']) {
  test(stage + ' 已收到 HTTP 429 时停止并记住整个网站', async () => {
    const short = stage.startsWith('短链')
    const target = short ? 'https://xhslink.com/a/AbC123' : 'https://weibo.com/u/1000000001'
    const s = setup({ get: async () => {
      if (stage === '正文超限') throw Object.assign(new LookError('too_large', '响应超限'), { httpStatus: 429 })
      if (stage.endsWith('异常')) throw Object.assign(Error('timeout'), { httpStatus: 429, webReason: 'timeout' })
      return { status: 429 }
    }, render: weiboPage })
    if (stage.startsWith('预检')) await s.siteMemory.remember('weibo.com', 'chrome')
    await assert.rejects(s.read(target), error => {
      assert.ok(error.attempts, error.message)
      const failure = error.attempts.at(-1)
      assert.equal(failure.reason, short ? 'social_challenge' : 'challenge')
      assert.equal(failure.status, 429)
      return true
    })
    await assert.rejects(s.read(short ? NOTE_URL : WEIBO_POST), error => error.attempts[0].remembered === true)
    assert.equal(s.renders.length, 0)
    assert.equal(s.gets.length, 1)
  })
}

test('限速排队期间记下网站停读，等候结束不再请求', async () => {
  const s = setup({ social: { enabled: true, sites: ['weibo'], maxPerMinute: 1 }, render: weiboPage,
    onSleep: () => s.social.challenged('weibo') })
  await s.read(WEIBO_POST)
  await assert.rejects(s.read(WEIBO_POST), error => reasonOf(error) === 'social_challenge' && error.attempts[0].remembered)
  assert.deepEqual(s.sleeps, [60000])
  assert.equal(s.renders.length, 1)
})

test('短链解析期间网站停读，解析后不打开笔记', async () => {
  const html = await fixture('xiaohongshu-note')
  const s = setup({ render: url => page(html, url), get: async () => {
    await s.social.challenged('xiaohongshu')
    return { status: 302, location: NOTE_URL }
  } })
  await assert.rejects(s.read('https://xhslink.com/a/AbC123'), error => reasonOf(error) === 'social_challenge')
  assert.equal(s.renders.length, 0)
})

test('笔记正文中的 undefined 和转义引号保持原样，兼容字符串外的未定义值', async () => {
  const original = await fixture('xiaohongshu-note')
  const text = '引号 " 和反斜杠 \\ 后,undefined,正文不能改'
  for (const html of [original, original.replaceAll(':undefined', ':null')]) {
    const input = html.replace('"desc":"今天记录了三次潮汐。', '"desc":' + JSON.stringify(text).slice(0, -1))
    const note = extractXiaohongshu(input, { id: NOTE_ID, url: NOTE_URL })
    assert.equal(note.text.split('\n')[0], text)
  }
})

test('HTTP 500 登录提示临界长度保留空节点和隐藏节点的分隔空格', async () => {
  for (const [prefix, count, expected] of [['', 197, 1], ['', 196, 0], ['<span hidden>不计入</span>', 196, 1], ['<i></i>', 195, 0]]) {
    const text = '<html><head></head><body>' + prefix + '登录' + '字'.repeat(count) + '</body></html>'
    const s = setup({ social: { enabled: false }, get: async () => ({ status: 500, text }),
      render: url => page('<html><body>登录</body></html>', url) })
    await assert.rejects(s.read('https://weibo.com/u/1000000001'), { code: 'fetch_failed' })
    assert.equal(s.renders.length, expected)
  }
})

test('笔记慢任务各入口的进行中提示不回显分享参数', async () => {
  const gate = deferred()
  const w = await webSetup({ waitMs: 2, read: async () => { await gate.promise; return weiboRecord() } })
  const keep = setTimeout(() => gate.resolve(), 20000)
  try {
    for (const [op, args] of [['look', {}], ['zoom', { at: 'sec1' }], ['find', { query: '记录' }], ['fetch', {}]]) {
      const result = await w.service[op]({ target: NOTE_URL, ...args })
      assert.equal(result.kind, 'pending')
      assert.doesNotMatch(JSON.stringify(result), /fixture-token|xsec_source/)
    }
  } finally { clearTimeout(keep); gate.resolve() }
})

test('普通读取笔记只向请求器提供分享参数，缓存与导出使用公开地址', async () => {
  const html = '<html><head><title>公开正文</title></head><body><article><p>' + '普通正文。'.repeat(180) + '</p></article></body></html>'
  const s = setup({ social: { enabled: false }, get: async url => page(html, url) })
  const w = await webSetup({ read: async address => ({ ...await s.read(address), fetchedAt: Date.now() }) })
  w.config.web = s.config.web
  const look = await w.web.look(NOTE_URL)
  const saved = await w.web.fetch(NOTE_URL)
  const markdown = await readFile(saved.ui.files[0].path, 'utf8')
  assert.deepEqual(s.gets.map(g => g.url), [NOTE_URL])
  assert.match(markdown, /普通正文/)
  assert.doesNotMatch(JSON.stringify([look, saved, ...w.records.values(), markdown]), /fixture-token|xsec_source/)
  assert.equal((await w.web.find(NOTE_URL.split('?')[0], '普通')).ui.cache.hit, true)
})

test('关闭专用读取、撤销选站、撤销或改换副本后不复用原专用缓存，反向也隔离', async () => {
  const html = await fixture('xiaohongshu-note')
  const s = setup({ render: address => page(html, address) })
  const w = await webSetup({ read: async address => ({ ...await s.read(address), fetchedAt: Date.now() }) })
  w.config.web = s.config.web
  await w.web.look(NOTE_URL)
  const bare = NOTE_URL.split('?')[0]
  for (const drop of ['enabled', 'sites', 'cookies', 'newCopy']) {
    const other = await webSetup({ read: async address => ({ ...weiboRecord(), url: address, rung: 'direct', fetchedAt: Date.now() }) })
    other.config.web = structuredClone(s.config.web)
    if (drop === 'cookies') other.config.web.cookies = []
    else if (drop === 'newCopy') other.config.web.cookies[1].file = '/fixture/another-copy'
    else other.config.web.social[drop] = drop === 'enabled' ? false : []
    for (const [key, value] of w.records) other.records.set(key, value)
    const plain = await other.web.look(bare)
    assert.equal(plain.ui.cache.hit, false, drop)
    assert.equal(other.reads.length, 1)
    other.config.web = s.config.web
    assert.equal((await other.web.look(bare)).ui.cache.hit, true)
    assert.equal(other.reads.length, 1)
  }
})

for (const direct of [true, false]) test('多跳短链停读作用于中间地址，先从' + (direct ? '中间' : '起始') + '链接读取', async () => {
  const a = 'https://xhslink.com/a/Alpha', b = 'https://xhslink.com/a/Beta'
  const c = 'https://xhslink.com/a/Gamma'
  const s = setup({ get: async url => {
    if (url === a) return { status: 302, location: c }
    if (url === c) return { status: 302, location: b + '?from=test' }
    return { status: 404 }
  } })
  await assert.rejects(s.read(direct ? b : a), e => reasonOf(e) === 'social_deleted')
  await assert.rejects(s.read(direct ? a : b), e => reasonOf(e) === 'social_deleted' && e.attempts[0].remembered === true)
  assert.deepEqual(s.gets.map(r => r.url), direct ? [b, a, c] : [a, c, b + '?from=test'])
  assert.equal(s.renders.length, 0)
})

for (const kind of ['截图', '图片']) for (const large of [false, true]) {
  test(kind + '收到 429 后网站停读，超过上限=' + large, async () => {
    const target = 'https://weibo.com/u/1000000001'
    const record = { ...weiboRecord(), rung: 'chrome', url: target, fetchedAt: Date.now() }
    record.page.images[0].src = 'https://m.weibo.cn/fixture.png'
    const { social } = setup()
    let sent = 0
    const limited = async () => {
      sent++
      if (large) throw Object.assign(new LookError('too_large', '超限'), { httpStatus: 429 })
      return { status: 429 }
    }
    const w = await webSetup({ read: async () => record, blocked: social.blocked, challenged: social.challenged, get: limited, render: limited })
    const anchor = parseAnchor(kind === '截图' ? '@0,0,1,1' : 'img1')
    await assert.rejects(w.web.zoom(target, anchor))
    await assert.rejects(w.web.zoom(target, anchor), e => e.attempts?.[0]?.remembered === true)
    assert.equal(sent, 1)
  })
}
