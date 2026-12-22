/** 媒体执行预览：未知价格不伪装成免费。 */
import { asrYuanPerMinute, languageKey } from './config.js'
import { speakerOverlap } from './speakers.js'

/** 估计段数、帧数和云端数据目的地，不执行识别或抽帧。
 * 首选引擎标注说话人时分段之间重叠（audio.speakerOverlapSeconds），第二段起每段多转写的部分算进段数、耗时和费用。
 * @param {object} metadata 媒体摘要。
 * @param {object} config 完整配置。
 * @param {object} request 概览细节和引擎选择；speakersOf(engine) 说明已登记的引擎是否标注说话人，不传时按不标注算。
 * @returns {object} 执行计划。
 */
export function planMedia(metadata, config, request = {}) {
  const detail = request.detail ?? 'standard'
  const budgets = { text: 0, brief: config.frames.briefGrids, standard: config.frames.standardGrids, dense: config.frames.denseGrids }
  if (!(detail in budgets)) throw Error('detail 必须是 text、brief、standard 或 dense')
  const engine = request.engine ?? config.languageDefaults[languageKey(request.language)] ?? config.defaultAsr
  const asr = config.asr[engine]
  if (!asr) throw Error('未知语音引擎')
  const grids = metadata.hasVideo ? Math.min(budgets[detail], config.look.budget.lookImages) : 0
  const local = ['moss', 'parakeet'].includes(engine)
  const chunkSeconds = Math.min(asr.chunkSeconds, ...config.fallback.map(id => config.asr[id].chunkSeconds))
  const overlap = speakerOverlap(Boolean(request.speakersOf?.(engine)), chunkSeconds, config.audio.speakerOverlapSeconds)
  const chunks = metadata.durationSec == null ? null : Math.ceil(metadata.durationSec / (chunkSeconds - overlap))
  // 分段按 chunkSeconds - overlap 切，第二段起每段多转写 overlap 秒。
  const audioSeconds = chunks == null ? null : metadata.durationSec + (chunks - 1) * overlap
  const visionId=request.vision??config.vision.default, visual=config.vision[visionId]
  if(!visual)throw Error('未知视觉引擎')
  const inputTokens=grids*visual.tokensPerImage+grids*config.cloud.promptOverheadTokens+config.maxTextChars*4
  const maxOutputTokens=grids*visual.maxTokens
  const visualYuan=visual.yuanPerMillionInputTokens==null||visual.yuanPerMillionOutputTokens==null?null:(inputTokens*visual.yuanPerMillionInputTokens+maxOutputTokens*visual.yuanPerMillionOutputTokens)/1e6
  const rate = local ? 0 : asrYuanPerMinute(asr)
  return {
    detail, frames: grids * 9, grids, maxImages: grids,
    transcript: { engine, fallback: config.fallback, location: local ? 'local' : 'cloud', destination: local ? '本机' : new URL(asr.baseURL).hostname, chunkSeconds, chunks, estimatedSeconds: audioSeconds==null||!asr.estimatedRealtimeFactor?null:audioSeconds*asr.estimatedRealtimeFactor, yuan: local ? 0 : rate > 0 && audioSeconds != null ? audioSeconds / 60 * rate : null },
    vision: grids ? { engine: visionId, model: visual.model, location: 'cloud', destination: visionId==='dsh'?'DeepSeek（DSH 配置路由）':new URL(visual.baseURL).hostname, imageTokens: grids*visual.tokensPerImage, inputTokens, maxOutputTokens, yuan: visualYuan, estimateBasis:'配置的保守 token 预算，实际用量以响应为准' } : null,
    warnings: ['耗时需以本机基准为准；未知报价显示为 null，不能视为免费。'],
  }
}
