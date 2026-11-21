/** 由临时 DSH profile 加载；不调用模型、不读真实凭据。检查四个 look 工具都注册、旧的 media_* 已去掉、仅探测和不支持图片输入时的降级都走得通。 */
import assert from 'node:assert/strict'

export const inject = ['tools', 'mediaLens']
export async function apply(ctx) {
  try {
    for (const name of ['look', 'look_zoom', 'look_find', 'look_fetch']) assert.ok(ctx.tools.get(name), `${name} 必须实际注册`)
    for (const name of ['media_probe', 'media_overview', 'media_zoom', 'media_ask', 'media_download']) assert.equal(ctx.tools.get(name), undefined, `${name} 应该已经去掉`)
    const exec = { signal: new AbortController().signal }
    const look = ctx.tools.get('look')
    const probe = await look.execute({ target: process.env.MEDIA_LOOK_SMOKE_FILE, dryRun: true }, exec)
    assert.equal(probe.kind, 'probe')
    assert.match(probe.title, /【视频】/)
    assert.equal(look.output.render({}, probe)[0].type, 'text')
    const image = await look.execute({ target: process.env.MEDIA_LOOK_SMOKE_IMAGE }, exec)
    assert.equal(image.images.length, 0)
    assert.ok(image.lines.some(line => line.includes('不支持图片输入')))
    await assert.rejects(look.execute({ target: '/etc/hosts' }, exec), /不在允许读取的目录里/)
    console.log('MEDIA_LOOK_HOST_OK ' + JSON.stringify({ tools: 4, probe: probe.title, textOnly: true }))
    process.exit(0)
  } catch (error) {
    console.error(error)
    process.exit(1)
  }
}
