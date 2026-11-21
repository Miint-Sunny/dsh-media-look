/** PaddleOCR-VL-1.6 的块结果：把 PaddleX 的 parsing_res_list 换成与 LightOn 相同的块，删除公式里残留的数学分隔符，按块请求的结束原因判断截断。 */
import { mathSpans } from './layout.js'

const figures=new Set(['image','chart','header_image','footer_image'])

/** PaddleOCR-VL 的图表输出是逐行的 `a | b`，转成带对齐行的 Markdown 管线表；已是 HTML 或标准管线表时原样返回。 */
export function chartTable(content) {
  if(/<table\b/i.test(content) || /^\s*\|?\s*:?-{3,}/m.test(content)) return content
  const rows=content.split(/\r?\n/).filter(line=>line.includes('|')).map(line=>line.split('|').map(cell=>cell.trim()))
    .map(cells=>cells.length>1 && !cells[0] && !cells.at(-1)?cells.slice(1,-1):cells)
  if(rows.length<2) return content
  const cols=Math.max(...rows.map(r=>r.length)),line=r=>'| '+Array.from({length:cols},(_,i)=>r[i]??'').join(' | ')+' |'
  return [line(rows[0]),'|'+' --- |'.repeat(cols),...rows.slice(1).map(line)].join('\n')
}

/** 把 parsing_res_list 换成与 LightOn 相同的块：阅读顺序取列表顺序，area 按送进管线的图归一化，box 换回原图像素。 */
export function paddleBlocks(raw,{firstFigure=1}={}) {
  const blocks=[]
  let figure=firstFigure
  for(const b of raw.parsing) {
    const [x1,y1,x2,y2]=b.block_bbox,label=b.block_label,content=(b.block_content??'').trim()
    if(!(x2>x1 && y2>y1)) continue
    const area=[x1/raw.inputWidth,y1/raw.inputHeight,(x2-x1)/raw.inputWidth,(y2-y1)/raw.inputHeight]
    const [x,y,r,d]=[area[0]*raw.width,area[1]*raw.height,(area[0]+area[2])*raw.width,(area[1]+area[3])*raw.height].map(Math.round)
    const type=figures.has(label)?'figure':label.includes('formula') && label!=='formula_number'?'formula':label==='table'?'table':'text'
    const block={type,label,area,box:[x,y,r,y,r,d,x,d]}
    if(type==='figure'){block.id='img'+figure++;block.text=content;if(label==='chart' && content) block.markdown=chartTable(content)}
    else if(type==='formula'){const spans=mathSpans(content);if(spans.length>1) block.markdown=content;else block.latex=spans[0]??content}
    else if(type==='table') block.markdown=content
    else block.text=content
    blocks.push(block)
  }
  return blocks
}

/**
 * 删除公式 LaTeX 里残留的 `\[`、`\]`、`\(`、`\)`，再去掉首尾空白。只用于单条公式的 `latex`：`markdown` 里有多条公式，分隔符用来分开各条。
 * 紧挨括号的反斜杠为奇数个时，最后一个反斜杠和括号是分隔符；为偶数个时都是换行 `\\`，`\\[2pt]` 保持原样。`\left[`、`\right]` 的括号前不是反斜杠，不受影响。
 */
export function cleanFormula(latex) {
  return latex.replace(/(\\+)([[\]()])/g,(match,slashes)=>slashes.length%2?slashes.slice(1):match).trim()
}

/** 任一块请求的 finish_reason 是 length 时，本页算截断。calls 是 worker 记下的每个块请求。 */
export function truncated(calls) {
  return calls.some(call=>call.finish==='length')
}
