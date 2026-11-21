/** 真的 DSH、附件、ffmpeg、Sharp 和 MOSS 流程；调用模型只用来声明是否支持图片输入，由本进程内的假提供方代替，不消费真实 API。 */
import assert from 'node:assert/strict'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const inject = ['llm', 'attachments', 'tools', 'mediaLens', 'workingDirectory']

class FixtureModels extends LlmAdapter {
  async resolveModel(provider, model) { return { provider, id: model, name: model, inputModalities: model === 'text-only' ? ['text'] : ['text', 'image'], defaultMaxTokens: 2048 } }
  async *stream() { throw Error('look 不应该调用视觉模型') }
}

export async function apply(ctx) {
  try {
    ctx.effect(() => ctx.llm.registerAdapter(['media-look-fixture'], new FixtureModels()))
    // 假 agent 没有真 Agent 的内部字段，工作区服务认不出；只在这个临时 profile 里，把假 agent 的工作区指到样本目录，其余照原样。
    const ensure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
    ctx.workingDirectory.ensure = async (agent, signal) => agent?.options?.provider === 'media-look-fixture' ? process.env.MEDIA_LOOK_SMOKE_CWD : ensure(agent, signal)
    const session = Session.create(SessionId('media-look-visual-smoke'))
    const exec = model => ({ agent: { session, options: { provider: 'media-look-fixture', model } }, signal: new AbortController().signal })
    const look = ctx.tools.get('look'), zoom = ctx.tools.get('look_zoom'), find = ctx.tools.get('look_find')
    const video = process.env.MEDIA_LOOK_SMOKE_FILE, image = process.env.MEDIA_LOOK_SMOKE_IMAGE
    const seen = await look.execute({ target: video, about: '测试推迟' }, exec('image-model'))
    assert.ok(seen.images.length >= 1, '支持图片输入的模型应收到宫格')
    assert.ok(seen.images.every(item => item.attachment && !item.data && !item.base64), '图片只留 DSH 附件引用')
    assert.ok(seen.material.some(line => line.includes('推迟')), '对白里要有「推迟」')
    const blocks = look.output.render({}, seen)
    assert.equal(blocks.filter(block => block.type === 'image').length, seen.images.length)
    const frames = await zoom.execute({ target: video, at: '0:00-0:10' }, exec('image-model'))
    assert.ok(frames.images.length >= 2)
    const picture = await look.execute({ target: image }, exec('image-model'))
    assert.equal(picture.images.length, 1)
    const textOnly = await look.execute({ target: video }, exec('text-only'))
    assert.equal(textOnly.images.length, 0)
    assert.ok(textOnly.lines.some(line => line.includes('不支持图片输入')))
    const found = await find.execute({ target: video, query: '预算' }, exec('text-only'))
    assert.ok(found.lines.some(line => line.includes('找到')))
    console.log('MEDIA_LOOK_VISUAL_HOST_OK ' + JSON.stringify({ grids: seen.images.length, zoomFrames: frames.images.length, picture: picture.images.length, textOnlyImages: textOnly.images.length, found: found.lines[0] }))
    process.exit(0)
  } catch (error) {
    console.error(error)
    process.exit(1)
  }
}
