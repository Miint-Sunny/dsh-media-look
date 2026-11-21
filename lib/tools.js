/** DSH 入口的四个工具：说明和参数来自 lib/look/tool-text.js；图片以 DSH 附件交给模型。
 * 结果另附 meta.look 给卡片读（见 lib/look/meta.js）。出错的结果先照常返回，再由 tools/execute 转成工具错误：
 * 模型看到的仍是「Error: 正文」，卡片也能拿到这次失败的 meta.look 和错误码。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { lookMeta } from './look/meta.js'
import { resultText, toDshFailure } from './look/render.js'
import { ASSISTS, ENGINES, FOCUS, TOOL_TEXT } from './look/tool-text.js'

const TYPES = {
  target: { type: 'string', required: true }, about: { type: 'string' }, dryRun: { type: 'boolean' }, language: { type: 'string' },
  engine: { type: 'string', enum: ENGINES }, at: { type: 'string', required: true }, query: { type: 'string', required: true },
  assist: { type: 'string', enum: ASSISTS }, saveTo: { type: 'string' }, focus: { type: 'string', enum: FOCUS },
}
const METHODS = { look: 'look', look_zoom: 'zoom', look_find: 'find', look_fetch: 'fetch' }

/** 注册四个工具。
 * @param {object} ctx DSH 上下文。
 * @param {{service:object,config:object,contextFor:(exec:object)=>Promise<object>}} options look 服务、完整配置，以及按每次调用建上下文的函数（路径检查、能不能看图、附件转换、进度登记）。
 * @returns {void}
 */
export function registerTools(ctx, { service, config, contextFor }) {
  for (const [name, method] of Object.entries(METHODS)) {
    const text = TOOL_TEXT[name]
    const parameters = Object.fromEntries(Object.entries(text.params).map(([key, description]) => [key, { ...TYPES[key], description }]))
    ctx.effect(() => ctx.tools.register(defineTool({
      name, description: text.description, parameters, timeoutMs: config.timeoutSeconds * 1000,
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: resultText(value) }, ...value.images.map(image => ({ type: 'image', attachment: image.attachment }))],
        presentationMeta: (_args, value) => lookMeta(value),
      },
      async execute(args, exec) {
        const context = await contextFor(exec)
        try {
          return await context.finish(await service[method](args, context))
        } finally {
          context.release()
        }
      },
    })))
  }
  ctx.on('tools/execute', async (exec, next) => (Object.hasOwn(METHODS, exec.name) ? toDshFailure(await next()) : next()))
}
