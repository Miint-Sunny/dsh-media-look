/** 检查 media look 卡片用的脚本模型：不联网、不要密钥。最后一条用户消息里的 [[名字]] 选脚本，
 * 每次模型调用依次给出下一步的工具调用，脚本走完后回一句话；标题这类辅助请求只回文字。
 * 子智能体收到的任务也是一条用户消息，写上 [[名字]] 就按那个脚本走；没有 [[名字]] 的系统通知（比如子智能体做完的通知）只回文字。
 * 由 scripts/ui-check.sh 装进临时 profile。 */
export const name = 'look-fixture'
export const inject = ['llm']

const dir = () => process.env.LOOK_FIXTURE_DIR
const SCRIPTS = {
  real: () => [
    { name: 'look', args: { target: `${dir()}/photo.png` } },
    { name: 'look_zoom', args: { target: `${dir()}/photo.png`, at: '@0.5,0,0.5,0.5' } },
    { name: 'look', args: { target: `${dir()}/report.pdf` } },
    { name: 'look_find', args: { target: `${dir()}/report.pdf`, query: '违约金' } },
    { name: 'look_zoom', args: { target: `${dir()}/report.pdf`, at: 'p2' } },
    { name: 'look_fetch', args: { target: `${dir()}/report.pdf` } },
    { name: 'look', args: { target: `${dir()}/speech.m4a` } },
    { name: 'look', args: { target: `${dir()}/missing.png` } },
    { name: 'look', args: { target: 'http://192.168.1.1/' } },
  ],
  stub: () => [
    { name: 'look', args: { target: 'https://example.com/articles/demo' } },
    { name: 'look_find', args: { target: 'https://example.com/articles/demo', query: 'WebDav' } },
    { name: 'look_fetch', args: { target: 'https://example.com/articles/demo', saveTo: '~/Documents/notes/demo-article.md' } },
    { name: 'look', args: { target: 'https://www.bilibili.com/video/BV1AbCdEf123' } },
    { name: 'look_find', args: { target: '~/Downloads/合同.pdf', query: '违约金' } },
    { name: 'look', args: { target: 'https://example.com/restricted/demo' } },
    { name: 'look', args: { target: '~/Documents/季度汇报.key' } },
    { name: 'look_find', args: { target: '~/Downloads/扫描件.pdf', query: '发票号' } },
  ],
  slow: () => [{ name: 'look', args: { target: '~/Movies/long-talk.mov' } }],
  audio: () => [{ name: 'look', args: { target: `${dir()}/long.m4a` } }],
  // 主会话派一个子智能体，子智能体自己调 look：看子智能体能不能用 media look 的工具、拿不拿得到图。
  sub: () => [{ name: 'subagent', args: { description: '看样本图片', prompt: '[[childlook]] 看一下样本图片，说出尺寸。' } }],
  childlook: () => [{ name: 'look', args: { target: `${dir()}/photo.png` } }],
  // 版面解析：要求云端时只使用云端（地址指到抓包服务时看用的是哪把 key）；先本机时本机未安装就改用云端。
  cloudpage: () => [{ name: 'look_zoom', args: { target: `${dir()}/report.pdf`, at: 'p2', assist: 'cloud' } }],
  layoutpage: () => [{ name: 'look_zoom', args: { target: `${dir()}/report.pdf`, at: 'p2', assist: 'layout' } }],
}

const textOf = message => (message?.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n')

export async function apply(ctx) {
  const { LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const info = (provider, id = 'scripted') => ({ provider, id, name: 'Scripted (no model)', inputModalities: ['text', 'image'], context: { contextWindow: 128000 }, defaultMaxTokens: 4096 })
  const adapter = new (class extends LlmAdapter {
    async listModels(provider) { return [info(provider)] }
    async resolveModel(provider, id) { return info(provider, id) }
    async *stream(options) {
      const messages = options.messages
      // 只认用户发的消息和带 [[名字]] 的消息；DSH 塞进来的上下文和系统通知不算。
      const tagOf = message => /\[\[([\w-]+)\]\]/.exec(textOf(message))?.[1]
      let lastUser = -1
      messages.forEach((message, index) => { if (message.role === 'user' && (message.source?.kind === 'user' || tagOf(message))) lastUser = index })
      const done = messages.slice(lastUser + 1).filter(message => message.role === 'tool').length
      const chosen = lastUser < 0 ? undefined : tagOf(messages[lastUser]) ?? 'real'
      const steps = chosen === undefined ? [] : (SCRIPTS[chosen] ?? SCRIPTS.real)()
      const call = options.purpose === undefined ? steps[done] : undefined
      if (!call) {
        const text = options.purpose === undefined ? '脚本结束。' : 'media look 卡片检查'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const id = `fixture-${lastUser}-${done}`
      const args = JSON.stringify(call.args)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: call.name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call.name, arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    }
  })()
  ctx.effect(() => ctx.llm.registerAdapter(['look-fixture'], adapter), 'look-fixture: scripted model')
}
