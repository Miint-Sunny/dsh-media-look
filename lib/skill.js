/** DSH 入口：把使用说明（lib/look/guide.js）登记成 skill「media-look」。MCP 入口改用服务器说明，见 mcp/server.js。 */
import { GUIDE, GUIDE_DESCRIPTION, GUIDE_NAME, GUIDE_WHEN } from './look/guide.js'

/** 登记 skill，模型和用户都能调用；插件卸载时随 effect 撤回。没有 skills 服务的 DSH 不登记。
 * @param {object} ctx DSH 上下文。
 * @returns {void}
 */
export function registerGuide(ctx) {
  ctx.inject(['skills'], scope => {
    scope.effect(() => scope.skills.register({ name: GUIDE_NAME, description: GUIDE_DESCRIPTION, whenToUse: GUIDE_WHEN, source: 'runtime', content: GUIDE }))
  })
}
