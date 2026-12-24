import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { resolveLookConfig } from '../../lib/look/config.js'

// 回归 #87：时间码印字在每个新进程里第一次都要重扫系统字体（约 19 秒），并把 fontconfig 缓存反复写进 ~/.cache。
// 这里在子进程里把 XDG_CACHE_HOME 指到临时目录，渲染一张带时间码的宫格：第一次渲染要快，临时目录里不能有新写的缓存。
const mcpPackage = fileURLToPath(new URL('../package.json', import.meta.url))
const gridsUrl = new URL('../../lib/grids.js', import.meta.url).href
const frames = createConfig(Schema).resolveConfig({}).frames

const CHILD = `
import { createRequire } from 'node:module'
const { config, gridsUrl, mcpPackage } = JSON.parse(process.argv[1])
const sharp = createRequire(mcpPackage)('sharp')
const { renderGrid } = await import(gridsUrl)
const base = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#336699' } }).jpeg().toBuffer()
const sample = Array.from({ length: 9 }, (_, i) => ({ base64: base.toString('base64'), width: 640, height: 360, time: i * 61.5 }))
const started = performance.now()
const jpeg = await renderGrid(sample, config, sharp)
process.stdout.write(JSON.stringify({ ms: performance.now() - started, bytes: jpeg.length }))
`

test('兼容已移除的 frames.font，提示未知字段并拒绝与现有字段近似的拼写', () => {
  const { Config, resolveConfig } = createConfig(Schema)
  // schemastery 对多出来的键原样保留、不报错；所以要靠 upgradeLegacyConfig 丢掉 frames.font。
  assert.equal(Config({ frames: { font: 'x' } }).frames.font, 'x')
  const resolve = raw => resolveLookConfig(raw, { Schema, home: '/fixture', dataDir: '/fixture/data', file: '/fixture/config.json' })
  const legacy = { frames: { font: '/System/Library/Fonts/Supplemental/Arial.ttf', labelFontSize: 18 } }
  assert.equal(resolveConfig(legacy).frames.labelFontSize, 18)
  assert.equal(Object.hasOwn(resolveConfig(legacy).frames, 'font'), false)
  const mcp = resolve(legacy)
  assert.equal(mcp.frames.labelFontSize, 18)
  assert.equal(Object.hasOwn(mcp.frames, 'font'), false)
  assert.deepEqual(mcp.ignoredFields, [])
  // font 在检查拼写前已移除。近似字段按当前配置中的 labelFontSize 判断。
  const unknown = resolve({ frames: { fonts: 'x' } })
  assert.deepEqual(unknown.ignoredFields, ['frames.fonts'])
  assert.equal(Object.hasOwn(unknown.frames, 'fonts'), false)
  assert.throws(() => resolve({ frames: { labelFontSizes: 18 } }),
    error => error.code === 'bad_config' && error.message.includes('frames.labelFontSizes'))
})

async function listFiles(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath ?? entry.path, entry.name))
}

test('带时间码的宫格在新进程里第一次渲染要快，且不往 XDG 缓存目录写 fontconfig 缓存', async () => {
  const cache = await mkdtemp(join(tmpdir(), 'media-look-xdg-'))
  try {
    const payload = JSON.stringify({ config: frames, gridsUrl, mcpPackage })
    const stdout = await new Promise((resolve, reject) => execFile(
      process.execPath, ['--input-type=module', '-e', CHILD, payload],
      { env: { ...process.env, XDG_CACHE_HOME: cache }, timeout: 60000, maxBuffer: 1 << 20 },
      (error, out) => error ? reject(error) : resolve(out),
    ))
    const { ms, bytes } = JSON.parse(stdout)
    const written = await listFiles(cache)
    assert.ok(bytes > 0)
    assert.ok(ms < 5000, `第一张宫格用时 ${Math.round(ms)} ms（临时 XDG 缓存里写入 ${written.length} 个文件）`)
    assert.deepEqual(written.map(file => file.slice(cache.length + 1)), [], 'fontconfig 往临时 XDG 缓存目录写了文件')
  } finally {
    await rm(cache, { recursive: true, force: true })
  }
})
