/** 缺本机程序或模型时，写给模型看的安装办法：给出能直接运行的命令，由模型征得用户同意后运行。不写本机路径。 */
import pkg from '../../package.json' with { type: 'json' }

/** 下载默认转写模型的命令。media look 调用 speech 时禁用网络，模型要先在终端下载；转写一段系统提示音就会触发下载。 */
export const speechModelCommand = (engine = '--engine moss --backend mlx') => `speech transcribe /System/Library/Sounds/Glass.aiff ${engine}`

/** 缺转写模型时的安装办法。
 * @param {string} engine speech 的引擎参数。
 * @param {string} size 下载量。
 * @returns {string} 接在“缺少哪个文件”后面的一句。
 */
export function speechInstall(engine, size) {
  return `需经用户批准后运行 brew install speech && ${speechModelCommand(engine)} 下载模型（约 ${size}），再用相同参数调用。`
}

/** 本机文字识别的安装命令：MCP 包有自己的命令，DSH 插件运行目录里的脚本。
 * @param {string} flags 安装脚本的参数。
 * @returns {string} 一句安装办法，末尾不带句号。
 */
export function ocrInstall(flags) {
  return pkg.name === 'media-look-mcp' ? `需经用户批准后运行 media-look-mcp install-ocr ${flags}` : `需经用户批准后，按插件 README 的“本机 OCR 和版面解析”一节，在插件目录中运行 scripts/install-ocr.mjs ${flags}`
}
