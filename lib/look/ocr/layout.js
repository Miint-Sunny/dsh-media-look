/** LightOnOCR-3-0.8B 候选。只从指定的本地目录加载权重，调用者选择是否启用。 */
import { spawn as spawnProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { formatRegion } from '../anchor.js'
import { ocrInstall } from '../install-hints.js'

const worker=fileURLToPath(new URL('./layout_worker.py',import.meta.url))
const figures=new Set(['image','chart','header_image','footer_image'])
// 默认安装不带 LightOnOCR-3 的权重，要加 --with-lighton。
const install=ocrInstall('--install --with-lighton')

/** 只修复成对的转义数学分隔符，单独出现的货币符保留。 */
export function mathDelimiters(text) {
  return text.replace(/\\\$\\\$([\s\S]*?)\\\$\\\$/g,(_,x)=>'$$'+x+'$$')
    .replace(/\\\$([^$\n]+?)\\\$/g,(match,x,offset,source)=>{
      if (/^\d/.test(x) && /^\d/.test(source.slice(offset+match.length))) return match
      return '$'+x+'$'
    })
}

/** worker 报错开头的 Python 异常类型名，例如「ModuleNotFoundError: …」里的 ModuleNotFoundError；开头不是类型名时返回 undefined。
 * 给模型的说明只写这个类型，报错原文可能带本机路径。 */
export function errorType(text) {
  return /^([A-Za-z_][\w.]*)(?::|$)/.exec(text)?.[1]
}

/** 取正文中成对的行内或行间 LaTeX。一个检测框可能包含多条各自闭合的公式。 */
export function mathSpans(text) {
  return Array.from(text.matchAll(/\$\$([\s\S]+?)\$\$|(?<!\\)\$([^$\n]+?)\$|\\\[([\s\S]+?)\\\]|\\\((.*?)\\\)/g),
    match=>match.slice(1).find(value=>value!==undefined).trim())
}

/** 从 grounding 标记恢复阅读顺序、原图像素框和归一化区域。 */
export function parseGrounding(raw,{width,height,page=1,firstFigure=1}) {
  const text=mathDelimiters(raw)
  const markers=[...text.matchAll(/^\s*!\[([\w]+)(\+?)\]\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/gm)]
  const blocks=[]
  let figure=firstFigure
  for(let i=0;i<markers.length;i++) {
    const m=markers[i],label=m[1]
    const [l,t,r,b]=m.slice(3).map(Number)
    if(l>=r || t>=b || r>1000 || b>1000) continue
    const content=text.slice(m.index+m[0].length,markers[i+1]?.index??text.length).trim()
    const area=[l/1000,t/1000,(r-l)/1000,(b-t)/1000]
    const [x,y,x2,y2]=[l*width/1000,t*height/1000,r*width/1000,b*height/1000].map(Math.round)
    const block={type:figures.has(label)?'figure':label==='formula'?'formula':label==='table'?'table':'text',label,
      continues:!!m[2],area,box:[x,y,x2,y,x2,y2,x,y2],anchor:'p'+page+formatRegion({x:area[0],y:area[1],w:area[2],h:area[3]})}
    if(block.type==='figure') {block.id='img'+figure++;block.text=content;if(label==='chart') block.markdown=content}
    else if(block.type==='formula') {
      const spans=mathSpans(content)
      if(spans.length>1) block.markdown=content
      else block.latex=spans[0]??content
    }
    else if(block.type==='table') block.markdown=content
    else block.text=content
    blocks.push(block)
  }
  return blocks
}

/** 创建串行候选进程。recognize 返回原文、块、每页耗时、进程峰值 RSS 与 MLX 页内峰值。
 * available 不起进程，只查 Python 能否执行、模型目录里有没有 config.json 和 model.safetensors；缺的项写进原因，原因里不写本机路径。
 * 进程不是因超时、取消或 close 结束时，错误说明只写退出码或信号；worker 对某一页回报错时，错误说明只写异常类型。
 * stderr 的末尾和报错原文里可能有带用户名的路径，只经 logger.warn 写进插件日志。
 * Python 带 -I -B 启动：-I 让它忽略 PYTHONDONTWRITEBYTECODE，不往 venv 里写字节码靠 -B。 */
export function createLayoutCandidate({python,modelsDir,timeoutSeconds=240,maxTokens=3072,temperature=0.2,topP=0.9,logger,spawn=spawnProcess}) {
  let state, queue=Promise.resolve(), closed=false
  async function available() {
    const missing=[]
    try {await access(python,constants.X_OK)} catch {missing.push('ocr.layout.lighton.python 指向的 Python')}
    for(const file of ['config.json','model.safetensors']) {
      try {
        const info=await stat(join(modelsDir,file))
        if(!info.isFile() || !info.size) throw Error('空文件')
      } catch {missing.push('LightOnOCR-3-0.8B 的 '+file)}
    }
    return missing.length?{ok:false,reason:'LightOnOCR-3 未安装（缺 '+missing.join('、')+'）。'+install}:{ok:true}
  }
  function start() {
    const child=spawn('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny network*)',python,'-I','-B',worker,modelsDir],
      {stdio:['pipe','pipe','pipe'],cwd:dirname(modelsDir),env:{PATH:'/usr/bin:/bin',HOME:dirname(modelsDir),LANG:'en_US.UTF-8',
        HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',DO_NOT_TRACK:'1'}})
    const active={child,pending:null,stderr:'',killed:false}
    const fail=e=>{active.pending?.reject(e);if(state===active) state=undefined}
    active.kill=()=>{active.killed=true;child.kill('SIGKILL')}
    active.done=new Promise(ok=>child.once('close',(code,signal)=>{
      const message='版面解析进程已退出（'+(code!==null?'退出码 '+code:signal?'信号 '+signal:'无法启动')+'）'
      if(!active.killed) logger?.warn('LightOnOCR-3 '+message+'。进程输出末尾：'+(active.stderr.trim().slice(-1500)||'（无）'))
      fail(Error(message));ok()
    }))
    child.once('error',fail)
    child.stderr.on('data',buf=>{active.stderr=(active.stderr+buf).slice(-2000)})
    child.stdin.on('error',fail)
    createInterface({input:child.stdout}).on('line',line=>{
      try {
        const r=JSON.parse(line), pending=active.pending
        if(!pending || pending.id!==r.id) throw Error('版面解析 worker 的响应编号不匹配')
        if(r.error) {
          const message='解析出错（'+(errorType(r.error)??'未知错误')+'）'
          logger?.warn('LightOnOCR-3 '+message+'：'+r.error)
          throw Error(message)
        }
        if(typeof r.text!=='string' || !(r.width>0 && r.height>0 && Number.isFinite(r.ms))) throw Error('版面解析 worker 的响应无效')
        pending.resolve(r)
      } catch(e) {active.pending?.reject(e)}
    })
    state=active
    return active
  }
  async function recognize(image,{page=1,firstFigure=1,mode='grounding',signal}={}) {
    if(closed) throw Error('版面解析已关闭')
    if(!isAbsolute(image) || !['grounding','plain'].includes(mode)) throw Error('本机图像和提示模式无效')
    signal?.throwIfAborted()
    const active=state??start(),id=randomUUID()
    let timer,aborted
    try {
      const r=await new Promise((resolve,reject)=>{
        active.pending={id,resolve,reject}
        const stop=e=>{reject(e);active.kill()}
        aborted=()=>stop(signal.reason)
        signal?.addEventListener('abort',aborted,{once:true})
        timer=setTimeout(()=>stop(Error('版面解析超时')),timeoutSeconds*1000)
        active.child.stdin.write(JSON.stringify({id,image,mode,maxTokens,temperature,topP})+'\n')
      })
      const {id:unused,...rest}=r
      return {...rest,truncated:r.tokens>=maxTokens,text:mathDelimiters(r.text),blocks:mode==='grounding'?parseGrounding(r.text,{...r,page,firstFigure}):[]}
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',aborted);active.pending=null}
  }
  return {available,recognize(image,options){const result=queue.then(()=>recognize(image,options));queue=result.catch(()=>{});return result},
    async close(){closed=true;if(state){const s=state;s.kill();await s.done}await queue}}
}
