import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { extractPage, classifyPage } from '../../lib/look/web/extract.js'

const url = 'https://example.com/notes/coast.html'
const fixture = name => readFile(new URL(`./fixtures/web/${name}.html`, import.meta.url), 'utf8')
const htmlPage = (body, title = '观察手记') => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`

test('文章保留元数据，按标题层级编号，图片归到实际所在的小节', async () => {
  const page = await extractPage(await fixture('article'), url)
  assert.equal(page.title, '海边的观察笔记')
  assert.equal(page.byline, '示例作者')
  assert.equal(page.published, '2026-11-03T08:00:00+08:00')
  assert.equal(page.site, '沿岸笔记')
  assert.equal(page.lang, 'zh-CN')
  assert.deepEqual(page.sections.map(({ id, level, heading, images }) => ({ id, level, heading, images })), [
    { id: 'sec1', level: 2, heading: '潮汐', images: [] },
    { id: 'sec1.1', level: 3, heading: '低潮时的岩石', images: ['img1'] },
    { id: 'sec1.2', level: 3, heading: '记录方法', images: [] },
    { id: 'sec2', level: 2, heading: '沿岸植物', images: ['img2'] },
  ])
  assert.match(page.sections[0].text, /清晨的海湾/)
  assert.doesNotMatch(page.sections[0].text, /深色部分|每一次记录/)
  assert.match(page.sections[1].text, /深色部分/)
  assert.match(page.sections[3].text, /岸边的植物样线/)
  assert.deepEqual(page.images, [
    { id: 'img1', src: 'https://example.com/images/rocks.jpg', alt: '低潮露出的岩石', section: 'sec1.1' },
    { id: 'img2', src: 'https://images.example.com/coast.jpg', alt: '沿岸植物', section: 'sec2' },
  ])
  assert.doesNotMatch(page.text, /导航里的无关文字|页脚里的无关文字|关于我们|使用条款/)
  assert.doesNotMatch(page.markdown, /导航里的无关文字|页脚里的无关文字/)
  assert.equal(page.chars, page.text.length)
  assert.ok(page.chars > 200)
})

test('没有标题的文章只有正文一节，段落与图片都留在其中', async () => {
  const page = await extractPage(await fixture('no-headings'), url)
  assert.equal(page.sections.length, 1)
  assert.equal(page.sections[0].id, 'sec1')
  assert.equal(page.sections[0].heading, '正文')
  assert.equal(page.sections[0].level, 0)
  assert.match(page.sections[0].text, /正文从第一段开始/)
  assert.match(page.sections[0].text, /第二段继续讲述/)
  assert.deepEqual(page.sections[0].images, ['img1'])
  assert.equal(page.images[0].section, 'sec1')
})

test('Markdown 保留正文标题层级，图片使用绝对地址', async () => {
  const page = await extractPage(await fixture('article'), url)
  assert.match(page.markdown, /^## 潮汐$/m)
  assert.match(page.markdown, /^### 低潮时的岩石$/m)
  assert.match(page.markdown, /^### 记录方法$/m)
  assert.match(page.markdown, /^## 沿岸植物$/m)
  assert.match(page.markdown, /!\[低潮露出的岩石\]\(https:\/\/example\.com\/images\/rocks\.jpg\)/)
  assert.match(page.markdown, /!\[沿岸植物\]\(https:\/\/images\.example\.com\/coast\.jpg\)/)
})

test('标题跳级时按实际父标题编号，不产生不存在的小节', async () => {
  const html = htmlPage('<article><h2>第一章</h2><p>第一章的介绍。</p><h4>细节甲</h4><p>甲的内容。</p><h3>细节乙</h3><p>乙的内容。</p><h2>第二章</h2><p>第二章的内容。</p></article>')
  const page = await extractPage(html, url)
  assert.deepEqual(page.sections.map(section => [section.id, section.level]), [['sec1', 2], ['sec1.1', 4], ['sec1.2', 3], ['sec2', 2]])
})

test('标题之前的导言有独立位置，内联文字与相邻段落不丢失', async () => {
  const html = htmlPage('<article><p>导言包含<strong>加粗文字</strong>与最后一句。</p><h2>正文部分</h2><p>第一段。</p><p>第二段。</p></article>')
  const page = await extractPage(html, url)
  assert.deepEqual(page.sections.map(section => [section.id, section.heading]), [['sec1', '正文'], ['sec2', '正文部分']])
  assert.match(page.sections[0].text, /^导言包含\s*加粗文字\s*与最后一句。$/)
  assert.equal(page.sections[1].text, '第一段。\n第二段。')
})

test('提取只使用提供的 HTML，不请求远程资源也不执行脚本', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('提取不应联网') })
  const html = htmlPage('<article><h2>本地正文</h2><p>从提供的 HTML 读取正文。</p><img src="https://images.example.com/a.png" width="600" height="400"></article><script>globalThis.__webExtractExecuted = true</script><script src="https://scripts.example.com/remote.js"></script>')
  const page = await extractPage(html, url)
  assert.match(page.text, /从提供的 HTML 读取正文/)
  await extractPage(html, 'https://www.youtube.com/watch?v=offline')
  assert.equal(fetch.mock.callCount(), 0)
  assert.equal(globalThis.__webExtractExecuted, undefined)
})

for (const [name, reason] of [['login', 'login'], ['challenge', 'challenge'], ['spa-shell', 'too_short']]) {
  test(`${name} 页面不能当成文章交回`, async () => {
    const html = await fixture(name)
    const page = await extractPage(html, url)
    assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: 200 }), { ok: false, reason })
  })
}

test('403 和其他失败状态码优先于文章内容', async () => {
  const html = await fixture('article')
  const page = await extractPage(html, url)
  for (const status of [400, 401, 403, 404, 412, 429, 500, 503, 599]) {
    assert.deepEqual(classifyPage({ status, html, page, minTextChars: 200 }), { ok: false, reason: `http_${status}` })
  }
  assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: 200 }), { ok: true })
})

test('短登录提示即使没有密码框也会被识别', async () => {
  for (const text of ['请登录后继续', '請登入', 'Log in to continue', 'Sign in to continue']) {
    const html = htmlPage(`<main><p>${text}</p></main>`, text)
    const page = await extractPage(html, url)
    assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: 200 }), { ok: false, reason: 'login' })
  }
})

test('可见密码框说明需要登录，隐藏的密码框不阻止读取文章', async () => {
  const article = await fixture('article')
  const page = await extractPage(article, url)
  assert.deepEqual(classifyPage({ status: 200, html: article.replace('</body>', '<input type="password"></body>'), page, minTextChars: 200 }), { ok: false, reason: 'login' })
  for (const form of ['<div hidden><input type="password"></div>', '<input type="password" hidden>', '<div style="display: none"><input type="password"></div>', '<input type="password" style="visibility: hidden">', '<div aria-hidden="true"><input type="password"></div>']) {
    assert.deepEqual(classifyPage({ status: 200, html: article.replace('</body>', `${form}</body>`), page, minTextChars: 200 }), { ok: true })
  }
})

test('验证提示和实际挑战标记会阻止把拦截页当成正文', async () => {
  for (const text of ['验证码', '安全验证', '人机验证', 'Are you a robot?', 'Complete the CAPTCHA']) {
    const html = htmlPage(`<main><p>${text}</p></main>`, '请稍候')
    const page = await extractPage(html, url)
    assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: 200 }), { ok: false, reason: 'challenge' })
  }
  const html = htmlPage('<div id="cf-chl-widget"></div><script src="/cdn-cgi/challenge-platform/check.js"></script>')
  const page = await extractPage(html, url)
  assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: 200 }), { ok: false, reason: 'challenge' })
})

test('正常文章谈论验证码、登录与挑战技术时仍可读取', async () => {
  const html = (await fixture('article')).replace('海边的观察笔记', '验证码与 sign in 的研究').replace('<h2>潮汐</h2>', '<h2 id="captcha-guide">验证码、安全验证与人机验证</h2>').replace('清晨的海湾', '本文讨论 captcha、cf-chl 和 challenge-platform 的原理。Are you a robot 是一个常见提示。清晨的海湾')
  const page = await extractPage(html, url)
  assert.match(page.text, /captcha、cf-chl 和 challenge-platform/)
  assert.ok(page.chars >= 200)
  assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: 200 }), { ok: true })
})

test('正文长度刚好达到配置阈值时通过，少一个字时继续升级', async () => {
  const html = htmlPage('<article><p>足够阅读的正文。</p></article>')
  const page = await extractPage(html, url)
  assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: page.chars }), { ok: true })
  assert.deepEqual(classifyPage({ status: 200, html, page, minTextChars: page.chars + 1 }), { ok: false, reason: 'too_short' })
})
