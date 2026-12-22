/** media look 给调用方看的错误；code 决定结果里的说明，message 是给模型看的中文。 */

/** 带错误码的 media look 错误。
 * 常用 code：bad_anchor、not_found、outside_roots、denied、not_file、too_large、unsupported、unavailable、not_yet、bad_config、conflict、encrypted、needs_permission、blocked_url、fetch_failed。
 */
export class LookError extends Error {
  /**
   * @param {string} code 错误码。
   * @param {string} message 给模型看的说明。
   */
  constructor(code, message) {
    super(message)
    this.name = 'LookError'
    this.code = code
  }
}

/** 子进程未启动，因为找不到可执行文件。 */
export function missingExecutable(error) {
  return !error.interruption && (error.code === 'ENOENT' || error.cause?.code === 'ENOENT')
}

/** 缺少媒体程序时写出安装办法和对应配置。
 * @param {string} program 程序名。
 * @param {string} field 填写路径的配置项。
 * @param {string} [command] 安装命令；没有时提示加入 PATH。
 * @returns {LookError} 错误码为 unavailable。
 */
export function executableError(program, field, command) {
  const install = command ? `需经用户批准后运行 ${command}` : '请安装并将其加入 PATH'
  return new LookError('unavailable', `未找到 ${program}。${install}，或在 ${field} 中填写可执行文件的绝对路径。`)
}
