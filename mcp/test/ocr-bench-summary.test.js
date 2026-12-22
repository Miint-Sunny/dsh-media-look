import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from '../../test/support/temp-dir.js'

async function fixture(groups) {
  const home = await tempDir('look-bench-')
  const bench = join(home, '.media-look', 'ocr', 'bench')
  const results = join(bench, 'paddleocr-vl-18-daily-results')
  await mkdir(results, { recursive: true })
  for (const group of groups) {
    const row = { group, id: 'sample', metrics: { text: { errors: 1, characters: 24 } } }
    await writeFile(join(results, group + '-sample.json'), JSON.stringify(row))
  }
  const script = fileURLToPath(new URL('../../scripts/ocr-bench.mjs', import.meta.url))
  const summary = () => JSON.parse(execFileSync(process.execPath, [script, '--summary', '--engine', 'paddle-vl-18-daily'],
    { env: { HOME: home }, encoding: 'utf8', stdio: 'pipe' }))
  return { summary, baseline: join(bench, 'lighton-08b-results') }
}

test('普通汇总计入 zh 和 en 的单遍结果', async () => {
  const { summary, baseline } = await fixture(['zh', 'en'])
  await mkdir(baseline)
  const { groups } = summary()
  for (const group of ['zh', 'en']) {
    assert.equal(groups[group]?.pages, 1)
    assert.equal(groups[group].text.characters, 24)
  }
})

test('缺少可选 LightOn 目录仍汇总候选引擎，损坏的对照数据仍报错', async () => {
  const { summary, baseline } = await fixture(['public'])
  const result = summary()
  assert.equal(result.groups.public.pages, 1)
  assert.equal(result.lighton, null)
  assert.match(result.baselineNote, /LightOn/)
  await mkdir(baseline)
  await writeFile(join(baseline, 'public-broken.json'), '{')
  assert.throws(summary, /JSON/)
})

test('多轮汇总拒绝同编号不同图，并按当前标注重算两侧指标', async () => {
  const home = await tempDir('look-rounds-')
  const bench = join(home, '.media-look/ocr/bench'), rounds = join(bench, 'rounds')
  const tools = join(bench, 'tools/node_modules/katex')
  await mkdir(tools, { recursive: true })
  await writeFile(join(tools, 'index.js'), "exports.version='0.19.1'")
  await mkdir(join(bench, 'public-zh'))
  const sample = { id: 'omz-1', inputSha256: 'a'.repeat(64), truth: { text: 'new' }, pageAttributes: {} }
  await writeFile(join(bench, 'public-zh/manifest.json'), JSON.stringify({ samples: [sample] }))
  const row = async (name, sha256) => {
    const dir = join(rounds, name, 'r1')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'zh-omz-1.json'), JSON.stringify({ id: sample.id, sha256, wallMs: 10,
      metrics: { text: { errors: 0, characters: 3 } }, output: { blocks: [{ type: 'text', text: 'old' }] } }))
  }
  await row('paddle-vl-daily', sample.inputSha256)
  await row('lighton', 'b'.repeat(64))
  const script = fileURLToPath(new URL('../../scripts/ocr-bench.mjs', import.meta.url))
  const compare = () => execFileSync(process.execPath, [script, '--rounds-summary', 'zh'], { env: { HOME: home }, stdio: 'pipe' })
  assert.throws(compare, /配对|哈希/)
  await row('lighton', sample.inputSha256)
  compare()
  const result = JSON.parse(await readFile(join(rounds, 'summary.json')))
  for (const name of ['paddle-vl-daily','lighton']) assert.equal(result.totals[name].all.rounds[0].cer, 1)
})
