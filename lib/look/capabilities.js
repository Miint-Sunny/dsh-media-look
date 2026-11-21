/** 本机功能的平台支持情况，用于配置页和工具错误。 */
import { LookError } from './errors.js'

/** 只表示平台支持情况。安装状态、系统权限和设置开关分别检查。
 * localLayout 另看处理器：两个本机版面引擎依赖的 mlx 和 PaddlePaddle 的 macOS wheel 只支持 Apple 芯片，Intel Mac 和 Windows 一样只用云端版面解析。
 * App 经 Rosetta 运行时 process.arch 是 x64，也按不支持处理。
 * @param {string} [platform] process.platform 的取值。
 * @param {string} [arch] process.arch 的取值。
 * @returns {{screen:boolean,localAsr:boolean,localOcr:boolean,localLayout:boolean,iWork:boolean,pdf:boolean}} 各项功能在这台机器上有没有本机实现。
 */
export function hostCapabilities(platform = process.platform, arch = process.arch) {
  const mac = platform === 'darwin'
  return { screen: mac, localAsr: mac, localOcr: mac, localLayout: mac && arch === 'arm64', iWork: mac, pdf: mac || platform === 'win32' }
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

/** 对当前系统缺少实现的功能返回带替代输入或运行位置的错误。
 * @param {string} platform process.platform 的取值。
 * @param {keyof typeof features} feature 缺少的功能。
 * @param {string} [arch] process.arch 的取值；macOS 上不是 arm64 时说明里写 Intel Mac。
 * @returns {LookError} 代码为 unsupported 的错误。
 */
export function platformError(platform, feature, arch = process.arch) {
  const system = platform === 'win32' ? 'Windows 版' : platform === 'darwin' && arch !== 'arm64' ? 'Intel Mac ' : '当前系统'
  return new LookError('unsupported', system + '不支持' + features[feature])
}
