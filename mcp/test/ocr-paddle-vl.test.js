import test from 'node:test'
import assert from 'node:assert/strict'
import { chartTable, cleanFormula, paddleBlocks, truncated } from '../../lib/look/ocr/paddle-vl.js'

/** 原图 3000×2000，送进管线时缩成 1500×1000；block_bbox 是送进管线的图上的像素。 */
const page=parsing=>({width:3000,height:2000,inputWidth:1500,inputHeight:1000,parsing})
const block=(block_label,block_content,block_bbox)=>({block_label,block_content,block_bbox})

test('image、chart、header_image、footer_image 算插图，编号接着 firstFigure 往下排；宽或高为 0 的框跳过、不占编号；块按 parsing_res_list 的顺序排列',()=>{
  const blocks=paddleBlocks(page([
    block('header_image','',[0,0,1500,60]),
    block('text','左栏末段',[100,700,700,900]),
    block('chart','',[300,100,300,200]),
    block('text','右栏首段',[800,100,1400,300]),
    block('image','',[600,400,900,500]),
    block('header_image','',[0,500,1500,500]),
    block('chart','',[200,300,700,600]),
    block('footer_image','',[0,950,1500,1000]),
  ]),{firstFigure:4})
  assert.deepEqual(blocks.map(b=>b.label),['header_image','text','text','image','chart','footer_image'])
  assert.deepEqual(blocks.map(b=>b.type),['figure','text','text','figure','figure','figure'])
  assert.deepEqual(blocks.map(b=>b.id),['img4',undefined,undefined,'img5','img6','img7'])
  assert.deepEqual(blocks.slice(1,3).map(b=>b.text),['左栏末段','右栏首段'])
  assert.equal(blocks[4].markdown,undefined)
})

test('area 按送进管线的图归一化，box 换回原图像素',()=>{
  const [title]=paddleBlocks(page([block('doc_title','  标题  ',[150,100,450,300])]))
  assert.deepEqual(title.area,[0.1,0.1,0.2,0.2])
  assert.deepEqual(title.box,[300,200,900,200,900,600,300,600])
  assert.equal(title.text,'标题')
})

test('名字含 formula 的块算公式，formula_number 算正文，table 算表格；一块里有两条公式时给 markdown',()=>{
  const table='<table><tr><td>年份</td><td>收入</td></tr><tr><td>2024</td><td>7</td></tr></table>'
  const blocks=paddleBlocks(page([
    block('display_formula','$$E=mc^2$$',[0,0,500,50]),
    block('formula_number','(1)',[600,0,700,50]),
    block('inline_formula',String.raw`\(a+b\)`,[0,100,200,150]),
    block('display_formula','$$a+b$$\n$$c^2$$',[0,200,500,300]),
    block('display_formula',String.raw`\frac{a}{b}=c \]`,[0,400,500,500]),
    block('table',`\n${table}  `,[0,600,1500,900]),
  ]))
  assert.deepEqual(blocks.map(b=>b.type),['formula','text','formula','formula','formula','table'])
  assert.equal(blocks[0].latex,'E=mc^2')
  assert.equal(blocks[1].text,'(1)')
  assert.equal(blocks[2].latex,'a+b')
  assert.equal(blocks[3].markdown,'$$a+b$$\n$$c^2$$')
  assert.equal(blocks[3].latex,undefined)
  assert.equal(cleanFormula(blocks[4].latex),String.raw`\frac{a}{b}=c`)
  assert.equal(blocks[5].markdown,table)
  assert.equal(blocks[5].text,undefined)
})

test('公式清理删除残留的 \\[、\\]、\\(、\\)，保留 \\\\[2pt]、\\left[、\\right]',()=>{
  assert.equal(cleanFormula(String.raw`x^2+y^2=1 \]`),'x^2+y^2=1')
  assert.equal(cleanFormula(String.raw`\[ x^2`),'x^2')
  assert.equal(cleanFormula(String.raw` \(x_1+x_2\) `),'x_1+x_2')
  for(const kept of [String.raw`a=1 \\[2pt] b=2`,String.raw`\left[ x \right]`,String.raw`\left( x \right)`]) assert.equal(cleanFormula(kept),kept)
  assert.equal(cleanFormula(String.raw`a=1 \\\]`),String.raw`a=1 \\`)
  assert.equal(cleanFormula(String.raw`a=1 \\\[ b`),String.raw`a=1 \\ b`)
})

test('逐行的图表输出转成管线表，HTML 表、标准管线表和只有一行的输出原样返回',()=>{
  assert.equal(chartTable('年份 | 收入 | 支出\n2023 | 5 | 3\n2024 | 7'),'| 年份 | 收入 | 支出 |\n| --- | --- | --- |\n| 2023 | 5 | 3 |\n| 2024 | 7 |  |')
  assert.equal(chartTable('| 年份 | 收入 |\n| 2024 | 7 |'),'| 年份 | 收入 |\n| --- | --- |\n| 2024 | 7 |')
  for(const kept of ['<table><tr><td>7</td></tr></table>','| 年份 | 收入 |\n|---|---:|\n| 2024 | 7 |','收入 | 7']) assert.equal(chartTable(kept),kept)
  const [chart]=paddleBlocks(page([block('chart','年份 | 收入\n2024 | 7',[0,0,750,500])]))
  assert.equal(chart.markdown,'| 年份 | 收入 |\n| --- | --- |\n| 2024 | 7 |')
})

test('任一块请求因达到输出上限结束时本页算截断',()=>{
  assert.equal(truncated([{finish:'stop',tokens:120},{finish:'length',tokens:4096}]),true)
  assert.equal(truncated([{finish:'stop',tokens:120},{finish:'stop',tokens:30}]),false)
  assert.equal(truncated([]),false)
})
