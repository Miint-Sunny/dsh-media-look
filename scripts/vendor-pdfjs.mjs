/** 从已批准的本地 npm tarball 提取 PDF.js 的文字层读取文件。 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, cp, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import manifest from '../lib/vendor/pdfjs/manifest.json' with { type: 'json' }

const archive = process.argv[2]
if (!archive) throw Error('用法：node scripts/vendor-pdfjs.mjs <pdfjs-dist 的本地 tarball>')
const source = resolve(archive)
const integrity = 'sha512-' + createHash('sha512').update(await readFile(source)).digest('base64')
if (integrity !== manifest.integrity) throw Error('PDF.js tarball 的 SHA-512 与 manifest.json 不一致。')

const scratch = await mkdtemp(join(tmpdir(), 'media-look-vendor-pdfjs-'))
const dest = fileURLToPath(new URL('../lib/vendor/pdfjs/', import.meta.url))
const modules = ['pdf.min.mjs', 'pdf.worker.min.mjs']
const assets = ['cmaps', 'standard_fonts']
try {
  execFileSync('tar', ['-xzf', source, '-C', scratch, 'package/package.json', 'package/LICENSE',
    ...modules.map(name => 'package/legacy/build/' + name), ...assets.map(name => 'package/' + name)])
  const pkg = join(scratch, 'package')
  const { name, version } = JSON.parse(await readFile(join(pkg, 'package.json'), 'utf8'))
  if (name !== manifest.name || version !== manifest.version) throw Error('PDF.js 的包名或版本与 manifest.json 不一致。')
  await copyFile(join(pkg, 'LICENSE'), join(dest, 'LICENSE'))
  for (const module of modules) await copyFile(join(pkg, 'legacy', 'build', module), join(dest, module))
  for (const asset of assets) {
    await rm(join(dest, asset), { recursive: true, force: true })
    const from = join(pkg, asset)
    const filter = asset === 'standard_fonts' ? path => path === from || /\.pfb$|^LICENSE_FOXIT$/.test(basename(path)) : undefined
    await cp(from, join(dest, asset), { recursive: true, filter })
  }
} finally {
  await rm(scratch, { recursive: true, force: true })
}
