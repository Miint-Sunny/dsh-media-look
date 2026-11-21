/** 仅由临时 DSH profile 运行：公开文章经注册工具返回正文和小节，不调用模型。 */
import assert from 'node:assert/strict'
export const inject = ['tools', 'mediaLens']
export async function apply(ctx) {
  try {
    const target = process.env.MEDIA_LOOK_SMOKE_URL
    assert.ok(target, '需要 MEDIA_LOOK_SMOKE_URL')
    const exec = { signal: new AbortController().signal }
    for (const name of ['look','look_zoom','look_find','look_fetch']) assert.ok(ctx.tools.get(name))
    const tool = ctx.tools.get('look')
    const result = await tool.execute({ target }, exec)
    assert.equal(result.kind, 'web'); assert.match(result.title, /【网页】/)
    assert.ok(result.material.some(line => line.includes('sec2')))
    assert.equal(result.images.length, 0)
    const content = tool.output.render({}, result)
    assert.ok(content.some(block => block.type === 'text' && block.text.includes('<media_material>')))
    const zoom = await ctx.tools.get('look_zoom').execute({ target, at: 'sec2' }, exec)
    assert.equal(zoom.kind, 'web'); assert.ok(zoom.material.some(line => line.includes('sec2')))
    if (process.env.MEDIA_LOOK_SMOKE_QUERY) {
      const found = await ctx.tools.get('look_find').execute({ target, query: process.env.MEDIA_LOOK_SMOKE_QUERY }, exec)
      assert.equal(found.kind, 'web'); assert.ok(found.material.some(line => line.includes('sec2')))
    }
    const saved = await ctx.tools.get('look_fetch').execute({ target }, exec)
    assert.equal(saved.kind, 'web'); assert.ok(saved.lines.some(line => line.includes('Markdown')))
    console.log('MEDIA_LOOK_WEB_HOST_OK ' + JSON.stringify({ title: result.title, route: result.lines[0], anchor: 'sec2', imageCount: result.images.length, exportedMarkdown: true, exportedScreenshot: saved.lines.some(line => line.includes('截图存在缓存')), exportNotes: saved.lines.filter(line => line.includes('缓存') || line.includes('截图未获取')) }))
    process.exit(0)
  } catch (error) { console.error(error); process.exit(1) }
}
