/** 供 ocr-local.test.js 和 ocr-layout.test.js 查 Python 会不会往 venv 里写字节码：建一个只有空假包的 venv，worker 导入假包时，不带 -B 的 Python 会写 __pycache__。 */
import { spawnSync } from 'node:child_process'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// 安装脚本只支持 Homebrew Python 3.13，先用它；macOS 自带的 /usr/bin/python3 编译时就关了字节码，查不出 -B。
const candidates = ['/opt/homebrew/opt/python@3.13/bin/python3.13', '/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3']
const env = { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }

/** 第一个在 -I 下默认写字节码的 Python；都没有时返回 undefined。 */
export function bytecodePython() {
  if (process.platform === 'win32') return
  for (const python of candidates) {
    const probe = spawnSync(python, ['-I', '-c', 'import sys;print(sys.flags.dont_write_bytecode)'], { encoding: 'utf8', timeout: 20000, env })
    if (probe.status === 0 && probe.stdout.trim() === '0') return python
  }
}

/** 在 dir/venv 建 venv，site-packages 里放 packages 列出的空包。
 * @returns {Promise<{venv:string,python:string,control:()=>Promise<string[]>}>} control 用同一个 Python 不带 -B 导入这些包，返回写出的 __pycache__，再删掉它们。
 */
export async function bytecodeVenv(python, dir, packages) {
  const venv = join(dir, 'venv')
  const made = spawnSync(python, ['-I', '-B', '-m', 'venv', '--without-pip', venv], { encoding: 'utf8', timeout: 60000, env })
  if (made.status !== 0) throw Error('无法建 venv：' + made.stderr)
  const bin = join(venv, 'bin', 'python')
  const site = spawnSync(bin, ['-I', '-B', '-c', 'import sysconfig;print(sysconfig.get_paths()["purelib"])'], { encoding: 'utf8', env }).stdout.trim()
  for (const name of packages) {
    await mkdir(join(site, name), { recursive: true })
    await writeFile(join(site, name, '__init__.py'), '')
  }
  return {
    venv, python: bin,
    async control() {
      spawnSync(bin, ['-I', '-c', packages.map(name => 'import ' + name).join(';')], { env })
      const written = await pycache(venv)
      for (const path of written) await rm(join(venv, path), { recursive: true, force: true })
      return written
    },
  }
}

/** venv 里所有 __pycache__ 目录（相对路径）。 */
export async function pycache(venv) {
  return (await readdir(venv, { recursive: true })).filter(path => path.split('/').at(-1) === '__pycache__').sort()
}
