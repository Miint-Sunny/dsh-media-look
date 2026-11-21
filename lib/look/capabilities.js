/** 本机功能的平台支持情况，用于配置页和工具错误。 */
import { LookError } from './errors.js'

/** 只表示平台支持情况。安装状态、系统权限和设置开关分别检查。 */
export function hostCapabilities(platform = process.platform) {
  const mac = platform === 'darwin'
  return { screen: mac, localAsr: mac, localOcr: mac, iWork: mac, pdf: mac || platform === 'win32' }
}

const features = {
  screen: '截取屏幕或查看窗口。可以提供截图文件。',
  heic: '读取 HEIC 图片。请转换为 PNG 或 JPEG 后重试。',
  image: '读取此图片格式。请转换为 PNG 或 JPEG 后重试。',
  asr: '本机语音转写。请配置云端语音引擎并选择允许云端的运行位置。',
  ocr: '本机文字识别。请配置云端文字识别并选择允许云端的运行位置。',
  layout: '本机版面解析。请配置云端版面解析并选择允许云端的运行位置。',
  iWork: '读取 iWork 文档。请另存为对应的 Office 格式后重试。',
  pdf: '读取 PDF。可以提供纯文本、Office 文档或页面图片。',
  rtf: '读取 RTF。请另存为 DOCX 或纯文本后重试。',
}

/** 对当前系统缺少实现的功能返回带替代输入或运行位置的错误。 */
export function platformError(platform, feature) {
  const system = platform === 'win32' ? 'Windows 版' : '当前系统'
  return new LookError('unsupported', system + '不支持' + features[feature])
}
