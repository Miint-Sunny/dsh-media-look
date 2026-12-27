/** 工作表按实际存储的格子读取；范围预览另受输出预算约束。文件在解析线程里读取。 */
import { constants as bufferLimits } from 'node:buffer'
import { basename, extname, posix } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { LookError } from '../errors.js'
import { parse } from '../parse-pool.js'
import { decodeText, readTextBytes } from './text.js'
import { openZip, resolveZipTarget } from './zip.js'
import { children, element, elements, localName, relationships } from './xml.js'

const MAX_ROW = 1048576, MAX_COL = 16384
function coordinate(text) {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(text)
  if (m) {
    let col = 0
    for (const char of m[1].toUpperCase()) col = col * 26 + char.charCodeAt(0) - 64
    const row = Number(m[2])
    if (col <= MAX_COL && row <= MAX_ROW) return {row,col}
  }
  throw new LookError('bad_anchor','单元格位置超出 A1:XFD1048576。')
}
function colName(n) {
  let text = ''
  while (n) { n--; text = String.fromCharCode(65 + n % 26) + text; n = Math.floor(n / 26) }
  return text
}
function rect(range) {
  const bounds = range.split(':')
  if (bounds.length > 2) throw new LookError('bad_anchor','请给出单元格或矩形范围。')
  const a = coordinate(bounds[0]), b = coordinate(bounds[1] ?? bounds[0])
  if (b.row < a.row || b.col < a.col) throw new LookError('bad_anchor','范围终点必须位于起点的右下方。')
  return [a,b]
}
function a1(r1,c1,r2,c2) {
  const first = colName(c1)+r1, last = colName(c2)+r2
  return first === last ? first : first+':'+last
}
function cellText(s) { return String(s).replaceAll('\\','\\\\').replaceAll('|','\\|').replace(/\r\n?|\n/g,'<br>') }

function rangeBudget(config) {
  return Math.max(1,Math.min(config.doc.maxCells, Math.floor((config.maxTextChars??12000)/4)))
}
function clipRange(a,b,budget) {
  const width=Math.min(b.col-a.col+1,budget)
  return {width,rowEnd:Math.min(b.row,a.row+Math.floor(budget/width)-1),colEnd:a.col+width-1}
}

/** 取一个矩形范围的 Markdown 表。格子数受 rangeBudget 限制；文字按 maxChars 截：先截长格子，再按行停下，没放进来的范围进 remaining。 */
export function sheetRange(doc, name, range, {maxCells = doc.meta.rangeBudget, maxChars = doc.meta.rangeChars} = {}) {
  const sheet = doc.meta.sheets.find(s=>s.name === name)
  if (!sheet) throw new LookError('bad_anchor','没有工作表「'+name+'」。')
  const [a,b] = rect(range)
  const budget = Math.max(1,Math.min(Number.isSafeInteger(maxCells) ? maxCells : 1, doc.meta.rangeBudget))
  const {width,rowEnd:lastRow,colEnd}=clipRange(a,b,budget)
  const columns = Array.from({length:width},(_,i)=>colName(a.col+i))
  const rows = ['| 行 | '+columns.join(' | ')+' |','| --- | '+columns.map(()=>'---').join(' | ')+' |']
  const cellChars = Math.max(100,Math.floor(maxChars/width)), clip = text => text.length>cellChars ? text.slice(0,cellChars)+'…' : text
  let length = rows.join('\n').length, rowEnd = a.row-1
  for (let row=a.row; row<=lastRow; row++) {
    const line = '| '+row+' | '+columns.map(c=>cellText(clip(String(sheet.cells[c+row] ?? '')))).join(' | ')+' |'
    if (row>a.row && length+1+line.length>maxChars) break
    rows.push(line); length+=1+line.length; rowEnd=row
  }
  const remaining = []
  if (colEnd < b.col) remaining.push(name+'!'+a1(a.row,colEnd+1,rowEnd,b.col))
  if (rowEnd < b.row) remaining.push(name+'!'+a1(rowEnd+1,a.col,b.row,b.col))
  return {anchor:name+'!'+a1(a.row,a.col,rowEnd,colEnd),text:rows.join('\n'),next:remaining[0],remaining}
}

function* workbookMarkdownParts(doc,title) {
  yield '# '+title
  for (const warning of doc.warnings) {yield '\n\n';yield warning}
  for (const [i,sheet] of doc.meta.sheets.entries()) {
    const {anchor,label}=doc.parts[i]
    yield '\n\n## ';yield anchor;yield ' ';yield label;yield '\n\n'
    let separator=''
    for (const address in sheet.cells) {
      yield separator
      yield sheet.name;yield '!';yield address;yield ' ';yield sheet.cells[address]
      separator='\n'
    }
    if (sheet.merges.length) {
      yield '\n合并单元格：'
      for (const [j,merge] of sheet.merges.entries()) {if(j) yield '、';yield merge}
    }
  }
  yield '\n'
}

/** 全工作簿的 Markdown（含标题、警告、合并范围）按展开后的 UTF-8 字节计入 doc.maxUnzippedMB。 */
export function workbookMarkdown(doc,title,maxUnzippedMB) {
  const limit=Math.min(bufferLimits.MAX_LENGTH,maxUnzippedMB*1e6)
  let length=0
  for (const part of workbookMarkdownParts(doc,title)) {
    length+=Buffer.byteLength(part)
    if (length>limit) throw new LookError('too_large','工作簿完整 Markdown 超过 doc.maxUnzippedMB 的 UTF-8 输出上限，请缩小工作簿或按工作表范围查看。')
  }
  const bytes=Buffer.alloc(length)
  let offset=0
  for (const part of workbookMarkdownParts(doc,title)) offset+=bytes.write(part,offset)
  return bytes
}

export function findCells(doc, query, {limit=50} = {}) {
  const needle = query.toLowerCase(), hits = []
  if (!needle || limit <= 0) return hits
  for (const sheet of doc.meta.sheets) {
    for (const key in sheet.cells) {
      const value=sheet.cells[key]
      if (!value.toLowerCase().includes(needle)) continue
      const {row,col}=coordinate(key), context=[]
      for (let c=Math.max(1,col-2);c<=Math.min(MAX_COL,col+2);c++) {
        const k=colName(c)+row
        if (Object.hasOwn(sheet.cells,k)) context.push(k+' '+sheet.cells[k])
      }
      hits.push({anchor:sheet.name+'!'+key,text:context.join(' | ')})
      if (hits.length>=limit) return hits
    }
  }
  return hits
}

function delimiter(text, ext) {
  const counts = new Map((ext === '.tsv' ? ['\t',',',';'] : [',','\t',';']).map(s=>[s,0]))
  let quoted=false
  for (const c of text) {
    if (c==='"') quoted=!quoted
    else if (!quoted && (c==='\n'||c==='\r')) break
    else if (!quoted && counts.has(c)) counts.set(c,counts.get(c)+1)
  }
  return [...counts].sort((a,b)=>b[1]-a[1])[0][0]
}

function* delimited(text, sep) {
  let row=1,col=1,quoted=false,field=''
  for (let i=0;i<text.length;i++) {
    const c=text[i]
    if (c==='"' && (quoted || !field)) {
      if (quoted && text[i+1]==='"') {field+='"';i++} else quoted=!quoted
    } else if (!quoted && (c===sep || c==='\r' || c==='\n')) {
      yield {row,col,value:field}; field=''
      if (c===sep) col++
      else {row++;col=1;if(c==='\r'&&text[i+1]==='\n') i++}
    } else field+=c
  }
  if (field || col>1 || (text.length && !/[\r\n]$/.test(text))) yield {row,col,value:field}
}

function richText(node) {
  if (!node) return ''
  return children(node).flatMap(c=>localName(c)==='t' ? [c.textContent] : localName(c)==='r' ? children(c,'t').map(t=>t.textContent) : []).join('')
}
/** 每个单元格样式的数字格式属于哪类：date、time、datetime、duration、auto，或 false（不是日期时间）。
 * 内置格式 14–17 日期，18–21、45、47 时刻，22 日期加时刻，46 时长；27–36、50–58 是中日韩的日期或时刻，各地区不同，按值判断（auto）。
 */
function dates(styles) {
  if (!styles) return []
  const custom = new Map(elements(styles,'numFmt').map(x=>[x.getAttribute('numFmtId'),x.getAttribute('formatCode') ?? '']))
  const xfs=element(styles,'cellXfs')
  return (xfs ? children(xfs,'xf') : []).map(xf=>{
    const id=xf.getAttribute('numFmtId'), n=Number(id)
    if (n>=14&&n<=17) return 'date'
    if ((n>=18&&n<=21)||n===45||n===47) return 'time'
    if (n===22) return 'datetime'
    if (n===46) return 'duration'
    if ((n>=27&&n<=36)||(n>=50&&n<=58)) return 'auto'
    const format=(custom.get(id)??'').replace(/"[^"]*"|\\.|_.|\*./g,'')
    if (/\[(?:h+|m+|s+)\]/i.test(format)) return 'duration'
    const plain=format.replace(/\[[^\]]*\]/g,''), date=/[yd]/i.test(plain)||/^m+$/i.test(plain.trim()), time=/[hs]/i.test(plain)
    return date&&time ? 'datetime' : date ? 'date' : time ? 'time' : false
  })
}
const pad=n=>String(n).padStart(2,'0')
function clock(seconds, withSeconds) { return pad(Math.floor(seconds/3600))+':'+pad(Math.floor(seconds%3600/60))+(withSeconds?':'+pad(seconds%60):'') }
function dateValue(raw, date1904, kind) {
  const serial=Number(raw)
  if (!Number.isFinite(serial)) return raw
  if (kind==='duration') {const total=Math.round(serial*86400);return Math.floor(total/3600)+':'+pad(Math.floor(total%3600/60))+':'+pad(total%60)}
  if (kind==='auto') kind=serial<1 ? 'time' : Number.isInteger(serial) ? 'date' : 'datetime'
  let day=Math.floor(serial), seconds=Math.round((serial-day)*86400)
  if (seconds===86400) {day++;seconds=0}
  const time=clock(seconds,seconds%60!==0)
  if (kind==='time') return time
  if (!date1904 && day===60) return kind==='datetime' ? '1900-02-29 '+time : '1900-02-29'
  const date=new Date((date1904 ? Date.UTC(1904,0,1) : Date.UTC(1899,11,31))+(day-(!date1904 && day>60?1:0))*86400000)
  if (!Number.isFinite(date.getTime())) return raw
  return kind==='datetime' ? date.toISOString().slice(0,10)+' '+time : date.toISOString().slice(0,10)
}
function cellValue(cell, strings, styles, date1904) {
  const type=cell.getAttribute('t'), value=children(cell,'v')[0]?.textContent
  if (type==='inlineStr') return richText(children(cell,'is')[0])
  if (value===undefined || value==='') return ''
  if (type==='s') return strings[Number(value)] ?? ''
  if (type==='b') return value==='1'||value==='true' ? 'TRUE' : 'FALSE'
  const kind=styles[Number(cell.getAttribute('s')??0)]
  if ((!type || type==='n') && kind) return dateValue(value,date1904,kind)
  return value
}
function emptySheet(name) {
  return {name,firstRow:MAX_ROW,firstCol:MAX_COL,rows:0,cols:0,cells:Object.create(null),merges:[],truncated:false}
}
function extend(sheet,row,col) {
  sheet.firstRow=Math.min(sheet.firstRow,row)
  sheet.firstCol=Math.min(sheet.firstCol,col)
  sheet.rows=Math.max(sheet.rows,row)
  sheet.cols=Math.max(sheet.cols,col)
}

/** 文件内的参考范围只是提示，写坏时仍可读其余内容。 */
function storedRange(value) {
  if (!value) return
  try { return rect(value) } catch (error) { if (error.code!=='bad_anchor') throw error }
}

/** 一批传递的格数。单元格分批交给主线程，几十万格的工作簿不会让主线程停顿。 */
const CELLS_AT_ONCE=5000
function packCells(cells) {
  const entries=Object.entries(cells), batches=[]
  for (let i=0;i<entries.length;i+=CELLS_AT_ONCE) batches.push(JSON.stringify(entries.slice(i,i+CELLS_AT_ONCE)))
  return batches
}
async function unpackCells(batches, signal) {
  const cells=Object.create(null)
  for (const batch of batches) {
    for (const [address,value] of JSON.parse(batch)) cells[address]=value
    await nextTurn(undefined,{signal})
  }
  return cells
}

async function readXlsx(path, limits) {
  const zip=await openZip(path,{limits})
  const book='xl/workbook.xml', xml=await zip.xml(book)
  const rels=relationships(await zip.xml(posix.join('xl','_rels','workbook.xml.rels')))
  const lookup=async type=>{
    const rel=[...rels.values()].find(r=>!r.external && r.type.endsWith('/'+type))
    return rel && await zip.xml(resolveZipTarget(book,rel.target))
  }
  const ss=await lookup('sharedStrings'), strings=ss ? elements(ss,'si').map(richText) : []
  const styles=dates(await lookup('styles'))
  const date1904=['1','true'].includes(element(xml,'workbookPr')?.getAttribute('date1904'))
  // 每张表最多 doc.maxCells 格，整个工作簿最多 doc.maxWorkbookCells 格：多张表指向同一个部件时也读不出更多。
  const sheets=[], warnings=[], index=elements(xml,'sheet')
  let total=0
  for (const item of index.slice(0,limits.maxPages)) {
    const rid=[...item.attributes].find(a=>a.name.endsWith(':id'))?.value
    const rel=rels.get(rid)
    if (!rel || rel.external) throw new LookError('unsupported','工作表引用无效或位于外部。')
    if (!rel.type.endsWith('/worksheet')) {warnings.push('跳过非单元格工作表「'+item.getAttribute('name')+'」。');continue}
    const page=await zip.xml(resolveZipTarget(book,rel.target)), sheet=emptySheet(item.getAttribute('name'))
    let badMerges=0
    for (const merge of elements(page,'mergeCell')) {
      const ref=merge.getAttribute('ref'), bounds=storedRange(ref)
      if (!bounds) {badMerges++;continue}
      sheet.merges.push(ref)
      for (const corner of bounds) extend(sheet,corner.row,corner.col)
    }
    if (badMerges) warnings.push('工作表「'+sheet.name+'」有 '+badMerges+' 个无效的合并范围，已忽略。')
    let count=0,lastRow=0
    const data=element(page,'sheetData')
    outer: for (const row of data ? children(data,'row') : []) {
      const rowNumber=Number(row.getAttribute('r') ?? lastRow+1)
      lastRow=rowNumber
      let lastCol=0
      for (const cell of children(row,'c')) {
        if (count++>=limits.maxCells || total++>=limits.maxWorkbookCells) {sheet.truncated=true;break outer}
        const key=cell.getAttribute('r') ?? colName(lastCol+1)+rowNumber
        let pos
        try { pos=coordinate(key) } catch (error) {
          if (error.code!=='bad_anchor') throw error
          throw new LookError('unsupported','工作表「'+sheet.name+'」含无效的单元格地址，无法读取。')
        }
        lastCol=pos.col
        extend(sheet,pos.row,pos.col)
        sheet.cells[key.toUpperCase()]=cellValue(cell,strings,styles,date1904)
      }
    }
    const dimension=element(page,'dimension')
    if (dimension) {
      const bounds=storedRange(dimension.getAttribute('ref'))
      if (!bounds || (!sheet.truncated && sheet.rows &&
        (bounds[0].row!==sheet.firstRow || bounds[0].col!==sheet.firstCol || bounds[1].row!==sheet.rows || bounds[1].col!==sheet.cols))) {
        warnings.push('工作表「'+sheet.name+'」的声明范围与实际单元格不符，已按实际内容读取。')
      }
    }
    sheets.push(sheet)
  }
  if (index.length>limits.maxPages) warnings.push('另有 '+(index.length-limits.maxPages)+' 张工作表未读取。')
  return {sheets,warnings}
}

async function readDelimited(path, ext, limits) {
  const {text,encoding,warnings}=decodeText(await readTextBytes(path,{doc:limits}),{config:{doc:limits}})
  const sheet=emptySheet('Sheet1'), cap=Math.min(limits.maxCells,limits.maxWorkbookCells)
  let count=0
  for (const {row,col,value} of delimited(text,delimiter(text,ext))) {
    if (row>MAX_ROW || col>MAX_COL || count++>=cap) {sheet.truncated=true;break}
    sheet.cells[colName(col)+row]=value;extend(sheet,row,col)
  }
  return {sheets:[sheet],warnings,encoding}
}

/** 读取 .xlsx、.csv 或 .tsv 的单元格、合并范围和说明，各表的 cells 是 packCells 的结果。在解析线程里运行。 */
export async function readSheets(path, limits) {
  const ext=extname(path).toLowerCase()
  const book=await (['.csv','.tsv'].includes(ext) ? readDelimited(path,ext,limits) : readXlsx(path,limits))
  return {...book,sheets:book.sheets.map(sheet=>({...sheet,cells:packCells(sheet.cells)}))}
}

/** 打开 CSV/TSV 或工作簿。数值与公式缓存直接来自文件。 */
export function createSheets({config,office}) {
  const converted=new Map()
  async function input(file,options) {
    const path=typeof file==='string'?file:file.realPath, ext=extname(path).toLowerCase()
    if (['.xlsx','.csv','.tsv'].includes(ext)) return path
    const key=typeof file==='string'?undefined:JSON.stringify([path,file.size,file.mtimeMs])
    if (key && converted.has(key)) return converted.get(key)
    const to=ext==='.numbers' ? await office.exportWithApp('Numbers',path,'xlsx',options) : await office.convert(path,'xlsx',options)
    if (key) converted.set(key,to)
    return to
  }
  async function open(file,options={}) {
    const path=typeof file==='string'?file:file.realPath
    const {sheets,warnings,encoding}=await parse('sheets',{path:await input(file,options),limits:config.doc},options)
    for (const sheet of sheets) sheet.cells=await unpackCells(sheet.cells,options.signal)
    const doc={kind:'sheets',title:basename(path),meta:{sheets,encoding,rangeBudget:rangeBudget(config),rangeChars:Math.min(config.maxTextChars??12000,config.look?.budget?.textChars??6000)},outline:[],parts:[],warnings}
    for (const sheet of sheets) {
      const firstRow=sheet.rows ? sheet.firstRow : 1, firstCol=sheet.cols ? sheet.firstCol : 1
      const lastRow=Math.max(1,sheet.rows), lastCol=Math.max(1,sheet.cols)
      const range=a1(firstRow,firstCol,lastRow,lastCol)
      const anchor=sheet.name+'!'+range, label=sheet.name+'：'+range+'，'+(sheet.rows-firstRow+1)+' 行 '+(sheet.cols-firstCol+1)+' 列'
      if (sheet.truncated) warnings.push('工作表「'+sheet.name+'」超出单元格预算（每张表 '+config.doc.maxCells+' 格，整个工作簿 '+config.doc.maxWorkbookCells+' 格），只读取了前面的单元格。')
      doc.outline.push({anchor,label,level:1})
      let text=''
      if (options.preview!==false) {
        text=sheetRange(doc,sheet.name,a1(firstRow,firstCol,Math.min(lastRow,firstRow+config.doc.sheetPreviewRows-1),lastCol)).text
        if (sheet.merges.length) text+='\n合并单元格：'+sheet.merges.join('、')
      }
      doc.parts.push({anchor,label,text})
    }
    return doc
  }
  async function renderRange(file,sheet,range,options={}) {
    const [a,b]=rect(range), {rowEnd,colEnd}=clipRange(a,b,rangeBudget(config))
    const selected=a1(a.row,a.col,rowEnd,colEnd)
    const manifest=await office.renderImages(await input(file,options),{...options,sheet,range:selected})
    const image=manifest.images[0]?.path
    if (!image) throw new LookError('unavailable','工作表范围没有可用的图像。')
    return image
  }
  return {open,renderRange}
}
