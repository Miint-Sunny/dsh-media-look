/** 离线核对「复用 DSH 模型页的 key」能不能走通，只在临时 profile 里用，结果写进 LOOK_PROBE_OUT：
 * 1. 照模型页的做法把假 key 存进 DSH 的凭据库（凭据名按提供方生成，如 google → GOOGLE_API_KEY），再从这个插件读回来；
 * 2. 看 google、openai、xiaomi 三家路由在不在，它们的模型有没有声明图片输入；
 * 3. 经 DSH 的模型服务带一张图调用这三家。reuse.patch.yml 把接口地址指向本机的抓包服务，请求不出网，
 *    抓包只记请求里有没有图、key 头是不是刚存的假值，不记请求体。之后每抓到一个请求都重写一次结果文件，
 *    media look 自己发的云端请求（地址指到这里时）也记进去。 */
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { deflateSync, crc32 } from 'node:zlib'

export const name = 'probe-reuse'
export const inject = ['llm', 'credentials', 'attachments']

const PORT = 3197
const PROVIDERS = { google: 'GOOGLE_API_KEY', openai: 'OPENAI_API_KEY', xiaomi: 'XIAOMI_API_KEY' }

/** 8×8 的纯色 PNG，只用来让请求里带一张图。 */
function tinyPng() {
  const rows = Buffer.alloc((8 * 3 + 1) * 8)
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) rows.set([200, 80, 40], y * 25 + 1 + x * 3)
  const chunk = (tag, data) => {
    const body = Buffer.concat([Buffer.from(tag), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(8, 0); header.writeUInt32BE(8, 4); header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

export async function apply(ctx) {
  const { credentialRef, credentialKey } = await import('@deepseek-ai/dsh-credentials')
  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
  const captured = []
  const out = { providers: [], credentials: {}, record: null, models: {}, calls: {}, captured }
  const save = () => writeFile(process.env.LOOK_PROBE_OUT, JSON.stringify(out, null, 2) + '\n')
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const key = req.headers['x-goog-api-key'] ?? String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
      captured.push({ method: req.method, path: req.url.split('?')[0], keyIsFixture: /^fixture-/.test(key), hasImage: /inlineData|inline_data|image_url|input_image|data:image\/png;base64/.test(body), bodyBytes: body.length })
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end('{"error":{"message":"probe capture only","code":400}}')
      void save()
    })
  })
  await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve))
  ctx.effect(() => () => { server.close() })

  // 等模型路由注册完再查。
  setTimeout(async () => {
    try {
      out.providers = ctx.llm.listProviders().map(provider => provider.id)
      for (const [provider, ref] of Object.entries(PROVIDERS)) {
        await ctx.credentials.set(credentialRef(ref), `fixture-${provider}-key`)
        const hit = await ctx.credentials.resolve(credentialRef(ref))
        const info = await ctx.credentials.describe(credentialRef(ref))
        out.credentials[ref] = { readBack: hit?.value === `fixture-${provider}-key`, source: hit?.source ?? null, configured: info.configured, writable: info.writable }
      }
      try { out.record = { value: (await ctx.credentials.readRecord(credentialKey('llm-pi-ai', 'google'))) ?? null } }
      catch (error) { out.record = { error: error.code ?? error.message } }
      const [ref] = await ctx.attachments.saveImages([{ data: new Uint8Array(tinyPng()), mediaType: 'image/png', name: 'probe.png' }])
      for (const provider of Object.keys(PROVIDERS)) {
        try {
          const models = await ctx.llm.listModels(provider)
          const vision = models.filter(model => model.inputModalities?.includes('image'))
          out.models[provider] = { total: models.length, withImage: vision.length, ids: vision.map(model => model.id) }
          const pick = vision.find(model => /flash|mini|lite|omni|vl/i.test(model.id)) ?? vision[0]
          if (!pick) { out.calls[provider] = { skipped: '没有声明图片输入的模型' }; continue }
          const signal = AbortSignal.timeout(20000)
          const call = await ctx.llm.prepareCall({ provider, model: pick.id, maxTokens: 64 }, signal)
          const messages = [createUserMessage({ content: [{ type: 'text', text: '读出这张图的颜色。' }, { type: 'image', attachment: ref }], source: { kind: 'probe-reuse' } })]
          try {
            for await (const chunk of call.stream({ ...call.config, messages, purpose: 'probe-reuse', signal })) if (chunk.type === 'finish') out.calls[provider] = { model: pick.id, finish: chunk.reason?.kind }
          } catch (error) { out.calls[provider] = { model: pick.id, error: error.code ?? error.name, message: String(error.message).slice(0, 160) } }
          out.calls[provider] ??= { model: pick.id, finish: 'none' }
        } catch (error) { out.calls[provider] = { error: error.code ?? error.name, message: String(error.message).slice(0, 160) } }
      }
    } catch (error) { out.fatal = String(error.stack ?? error).slice(0, 400) }
    await save()
  }, 4000).unref()
}
