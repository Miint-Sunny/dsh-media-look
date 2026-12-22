import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stringLiterals } from './support/string-literals.js'

/** 卡片、配置页和给模型的提示里不用的口语词，以及该改用的规范用语。每条规则同时列出推荐用语。 */
const BANNED = [
  [/按名字|名字包含/, '按名称、名称包含'],
  [/是空的/, '为空'],
  [/运行命令行的客户端/, '启动 MCP 客户端的应用，例如终端'],
  [/不发送到任何服务|不向任何服务发送/, '写明返回给谁（例如「返回给当前会话的模型」）；结果会发给会话模型'],
  [/能看图|看不了图|不能看图|看不到图/, '支持图片输入、不支持图片输入'],
  [/读不准|读不出来|读不到/, '识别结果不准确、解析失败、无法读取'],
  [/重读/, '重新识别、重新查看'],
  [/差不多|比你强|比你弱|比它强|比它弱|比主模型强/, '能力高于、相当于、低于当前模型'],
  [/难的|一般的|简单的/, '高难度、中等难度、低难度'],
  [/仅影响新会话/, '修改会立即对所有会话生效（DSH 0.3.0-rc.1 原文）'],
  [/\u4e3b\u4eba/, '用户'],
  [/走云端|走本机|走本地/, '使用云端、使用本机'],
  [/用电池|接电|接上电源|没网(?![页站址])|(?<![只没])有网(?![页站址])|断网(?![页站址])|连不上网/, '电池供电、电源供电、在线、离线'],
  [/照抄/, '直接使用、可直接复制'],
  [/交出去|交出画面|交图/, '提供给模型'],
  [/还在处理/, '后台运行中'],
  [/没看成/, '查看失败'],
  [/再调一次/, '再次调用'],
  [/拿到|拿不到/, '获取、无法获取'],
  [/删掉/, '删除、移除'],
  [/有 key|没有 key|没 key/, '已配置、未配置 API 密钥'],
  [/一本账/, '用量记录'],
  [/(?<!查)看媒体/, '查看媒体'],
  [/配了|要配|没配/, '已登记、需要使用、未登记'],
  [/挑模型|挑一个/, '选择模型'],
  [/派一个|派你|派子智能体/, '启动子智能体'],
  [/重活/, '高耗电任务'],
  [/铺白底/, '填充白色背景'],
  [/点名/, '指定'],
  [/开始看|(?<!查)看(?=图|那段|这个|某一|全图|细节|画面)|看不出/, '查看、无法识别'],
  [/没找到|找不了/, '未找到、无法搜索'],
  [/换个/, '改用其他'],
  [/试探/, '仅探测'],
  [/花费/, '费用'],
  [/放了前面|没放/, '只返回了前面部分、未返回'],
  [/读不了|转不了|没法/, '无法读取、无法转换、无法'],
  [/(?<!需)要登录/, '需要登录'],
  [/被拦/, '被拦截、返回验证页'],
  [/不认识/, '无法识别'],
  [/下载并看/, '下载并查看'],
  [/(?<!保)存到/, '保存到'],
  [/用不上|直接给/, '不适用、直接返回'],
  [/拼宫格/, '拼接宫格'],
  [/外壳/, '框架'],
  [/地址守卫/, '地址校验'],
  [/印着/, '标注'],
  [/没做完|做完的/, '尚未完成、已完成'],
  [/页图/, '页面图'],
  [/版面辅助|请求辅助/, '版面解析、传 assist'],
  [/用哪家|哪一家/, '使用的提供方'],
  [/算变了|变了的|这么多个|几张图|几倍/, '视为变化、此值、图片数、倍数'],
  [/看不懂|认不准/, '无法识别、无法确定'],
  [/没有查询|没有重试|没写上|没建/, '未查询、未重试、未能写入、尚未创建'],
  [/升档|重认/, '升级识别模型、重新识别'],
  [/修好/, '修复'],
  [/有错：/, '有误：'],
  // 12-05 chore#285 一批（使用说明、上限报错、续读、说话人、只下载音频）里的口语写法。
  [/等一会儿/, '稍后'],
  [/照着做/, '按报错中的下一步操作'],
  [/绕开/, '写清不做的操作，例如「不要改用其他工具下载同一文件」'],
  [/只要对白/, '仅需语音内容'],
  [/接着读/, '继续读取'],
  [/另算/, '单独设置'],
  [/要改的地方/, '修改项'],
  [/不一定是同一个人/, '不表示同一说话人'],
  [/没有读出/, '未检测到'],
  [/关不掉/, '无法关闭'],
  [/只有音频/, '仅音频'],
  [/结果说/, '结果提示'],
  [/没有返回完/, '未全部返回'],
  [/重跑/, '重新转写、重新运行'],
  [/这段音频|这次的下载/, '已下载的音频、复用缓存'],
  [/(?:look_fetch|look) 加 /, '调用 look_fetch 并设置 focus=…'],
]

/** 不检查的文件：常用字表是数据；locate.js、probe.js 改写自他人项目 dsh-video-lens（见 NOTICE），保留上游的文字。 */
const SKIP = new Set(['lib/look/doc/common-chars.js', 'lib/locate.js', 'lib/probe.js'])

const root = fileURLToPath(new URL('..', import.meta.url))
function sources(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sources(path) : name.endsWith('.js') ? [path] : []
  })
}

test('卡片、配置页和给模型的提示不用已纠正过的口语词', () => {
  const found = []
  for (const path of sources(join(root, 'lib'))) {
    const file = relative(root, path)
    if (SKIP.has(file)) continue
    for (const { text, line } of stringLiterals(readFileSync(path, 'utf8'))) {
      for (const [pattern, use] of BANNED) {
        const hit = text.match(pattern)
        if (hit) found.push(`${file}:${line}「${hit[0]}」→ 改用「${use}」：${text.slice(0, 80)}`)
      }
    }
  }
  assert.deepEqual(found, [], '\n' + found.join('\n'))
})

test('「判断网站」不算「断网」，「断网时」照报', () => {
  const hits = text => BANNED.filter(([pattern]) => pattern.test(text))
  assert.deepEqual(hits('无法判断网站上的登录是否已失效'), [], '「判断网站」跨词命中「断网」分支，属于误报')
  assert.ok(hits('断网时无法下载').length > 0, '「断网时无法下载」应照报')
})

test('验收脚本从 tool-text.js 导入等待标题，不写字面量', () => {
  // 标题在 11-04 改过一次，写死旧标题的脚本把未完成的结果当成了最终结果。
  for (const name of readdirSync(join(root, 'scripts')).filter(name => name.endsWith('.mjs'))) {
    assert.doesNotMatch(readFileSync(join(root, 'scripts', name), 'utf8'), /【后台运行中】|【还在处理】/, `scripts/${name} 写死了等待标题；改为 import { PENDING_TITLE } from '../lib/look/tool-text.js'`)
  }
})

test('插件说明在 package.json、locale 和配置页里一致', () => {
  // 同一句说明有 6 份；改动范围变了要一起改，漏改一处这里报错。
  const json = file => JSON.parse(readFileSync(join(root, file), 'utf8'))
  const [zh, en] = [...readFileSync(join(root, 'lib/client.js'), 'utf8').matchAll(/'plugin\.summary': '([^']*)'/g)].map(match => match[1])
  assert.equal(json('locale/zh.json').meta.description, zh, 'locale/zh.json 和 lib/client.js 中文的 plugin.summary 不一致')
  assert.equal(json('locale/en.json').meta.description, en, 'locale/en.json 和 lib/client.js 英文的 plugin.summary 不一致')
  // npm 的搜索结果和包页面显示 description，中英文各一句。
  assert.equal(json('package.json').description, `${en}. ${zh}。`, 'package.json 的 description 应为英文加中文的 plugin.summary')
  assert.equal(json('mcp/package.json').description, `media look for Claude Code, Codex and other MCP clients. ${en}. ${zh}。`, 'mcp/package.json 的 description 应为 MCP 的一句说明加英文、中文的 plugin.summary')
})
