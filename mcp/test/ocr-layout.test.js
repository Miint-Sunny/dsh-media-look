import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bytecodePython, bytecodeVenv, pycache } from './fixtures/bytecode-venv.mjs'

test('文字、行间公式、图表和续段保留阅读顺序，原图坐标能生成页和插图位置',async()=>{
  const {parseGrounding}=await import('../../lib/look/ocr/layout.js')
  const blocks=parseGrounding('![title](0,0,1000,100)\n中文\n![formula](10,120,600,250)\n\\$\\$a+b\\$\\$\n![chart](200,300,800,600)\n<table><tr><td>9</td></tr></table>\n![text+](0,700,800,800)\nSuite.\n![image](100,850,900,980)\nPhoto',{width:200,height:100,page:3,firstFigure:5})
  assert.deepEqual(blocks.map(b=>b.type),['text','formula','figure','text','figure'])
  assert.equal(blocks[1].latex,'a+b')
  assert.equal(blocks[2].id,'img5')
  assert.equal(blocks[4].id,'img6')
  assert.deepEqual(blocks[2].area,[0.2,0.3,0.6,0.3])
  assert.deepEqual(blocks[2].box,[40,30,160,30,160,60,40,60])
  assert.equal(blocks[2].anchor,'p3@0.2,0.3,0.6,0.3')
  assert.equal(blocks[3].continues,true)
})

test('假worker进程按JSONL串行返回页、块和内存，拒绝无效的框和未支持提示词',async t=>{
  const {createLayoutCandidate,parseGrounding}=await import('../../lib/look/ocr/layout.js')
  assert.equal(parseGrounding('![image](0,0,2000,400)\nx',{width:20,height:10}).length,0)
  const dir=await mkdtemp(join(tmpdir(),'layout-test-')); t.after(()=>rm(dir,{recursive:true,force:true}))
  const png=join(dir,'x.png');await writeFile(png,'test')
  const fake='require("node:readline").createInterface({input:process.stdin}).on("line",s=>{const r=JSON.parse(s);console.log(JSON.stringify({id:r.id,width:30,height:20,text:"![text](0,0,1000,1000)\\nbonjour",ms:2,peakRssBytes:900,cold:false,tokens:7}))})'
  const candidate=createLayoutCandidate({python:process.execPath,modelsDir:dir,spawn:(cmd,args,opts)=>{
    assert.equal(cmd,'/usr/bin/sandbox-exec');assert.match(args[1],/deny network/);assert.equal(opts.env.HF_HUB_OFFLINE,'1')
    return spawn(process.execPath,['-e',fake],opts)
  }})
  t.after(()=>candidate.close())
  const r=await candidate.recognize(png,{mode:'grounding',page:5})
  assert.equal(r.blocks[0].anchor,'p5@0,0,1,1');assert.equal(r.peakRssBytes,900)
  await assert.rejects(candidate.recognize(png,{mode:'caption'}),/提示|模式/)
})

test('评分分清漏图、多图、缺失标注；公式渲染成功单独计数',async()=>{
  const {score}=await import('../../scripts/ocr-bench.mjs')
  const truth={text:'café',latex:['x^{2}'],figureBoxes:[[0,0,0.5,0.5],[0.5,0.5,0.4,0.4]],tables:[{rows:2,cols:2}]}
  const output={text:'',blocks:[{type:'text',text:'cafe'},{type:'formula',latex:'x^2'},{type:'figure',area:[0,0,0.5,0.5]},{type:'figure',area:[0.6,0,0.2,0.1]},{type:'table',markdown:'<table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>'}]}
  const s=score(truth,output,()=>true)
  assert.equal(s.text.errors,1);assert.equal(s.text.characters,4)
  assert.equal(s.figures.matched,1);assert.equal(s.figures.missed,1);assert.equal(s.figures.extra,1)
  assert.equal(s.formula.rendered,1);assert.equal(s.table.correct,1)
  assert.equal(score({},output,()=>false).text,undefined)
})

test('图表数据点只有在正确行列标签交点才算命中，公式探针可在更长的公式中匹配',async()=>{
  const {score}=await import('../../scripts/ocr-bench.mjs')
  const truth={latex:['a+b'],probes:true,chartRules:[{labels:['China','2010'],value:'0.25',normalize_numbers:true},
    {labels:['Japan','2010'],value:'0.25',normalize_numbers:true}]}
  const output={blocks:[{type:'formula',latex:'y=a+b+c'},{type:'figure',label:'chart',markdown:'<table><tr><th>Region</th><th>2010</th></tr><tr><td>China</td><td>25%</td></tr><tr><td>Japan</td><td>12%</td></tr></table>'}]}
  const s=score(truth,output,()=>true)
  assert.equal(s.formula.edits,0)
  assert.deepEqual(s.chart,{count:2,matched:1})
})

test('数学分隔符修复保留一行中两个独立金额的美元符号',async()=>{
  const {mathDelimiters}=await import('../../lib/look/ocr/layout.js')
  const money=String.raw`Between \$5 and \$10.`
  assert.equal(mathDelimiters(money),money)
  assert.equal(mathDelimiters(String.raw`Then \$x+2\$.`),'Then $x+2$.')
})

test('同一图框内的两条行间公式分别评分并能各自渲染',async()=>{
  const {parseGrounding}=await import('../../lib/look/ocr/layout.js')
  const {score}=await import('../../scripts/ocr-bench.mjs')
  const text='![formula](10,10,90,90) $$\na+b\n$$\n\n$$\nc^2\n$$'
  const blocks=parseGrounding(text,{width:100,height:100})
  const measured=score({latex:['a+b','c^{2}']},{text,blocks},v=>['a+b','c^2'].includes(v.trim()))
  assert.equal(blocks.length,1)
  assert.equal(measured.formula.outputs,2)
  assert.equal(measured.formula.edits,0)
  assert.equal(measured.formula.rendered,2)
})

test('HTML 和标准管线表以相同行列与数据点规则评分，转义竖线不产生额外列',async()=>{
  const {score}=await import('../../scripts/ocr-bench.mjs')
  const truth={tables:[{rows:3,cols:2}],chartRules:[{labels:['North | Hill','Count'],value:'5'}]}
  const html='<table><tr><th>Place</th><th>Count</th></tr><tr><td>North | Hill</td><td>5</td></tr><tr><td>South</td><td>7</td></tr></table>'
  const markdown='| Place | Count |\n|:---|---:|\n| North \\| Hill | 5 |\n| South | 7 |'
  const scores=[html,markdown].map(content=>score(truth,{blocks:[{type:'table',markdown:content}]},()=>true))
  assert.deepEqual(scores[0],scores[1])
  assert.equal(scores[1].chart.matched,1)
  assert.equal(scores[1].table.correct,1)
})

test('云端 figure 与本地 chart 只对几何一致且有框的图形计命中',async()=>{
  const {score}=await import('../../scripts/ocr-bench.mjs')
  const truth={figureBoxes:[[0.1,0.2,0.5,0.4]]},a=[0.1,0.2,0.5,0.4]
  const local=score(truth,{blocks:[{type:'figure',label:'chart',area:a}]},()=>true)
  const cloud=score(truth,{blocks:[{type:'figure',area:a},{type:'figure'},{type:'text',area:a}]},()=>true)
  assert.deepEqual(cloud.figures,local.figures)
})

// 下面的进程经真的 /usr/bin/sandbox-exec 启动，Python 用会写字节码的那一个；两样缺一样就跳过。
const sandboxed=process.platform==='darwin' && spawnSync('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)','/usr/bin/true']).status===0
const writer=bytecodePython()
const bytecodeSkip=!sandboxed?'无法运行 /usr/bin/sandbox-exec，例如测试本身在沙箱里，sandbox-exec 不能嵌套':!writer?'没有在 -I 下默认写字节码的 Python（macOS 自带的 /usr/bin/python3 不写），测不出 -B':false

test('LightOnOCR-3 的 Python 带 -B 启动：解析过一页后 venv 里没有 __pycache__',{skip:bytecodeSkip,timeout:60000},async t=>{
  const {createLayoutCandidate}=await import('../../lib/look/ocr/layout.js')
  const dir=await mkdtemp(join(tmpdir(),'layout-bytecode-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  // worker 第一页先导入 mlx.core；假的 mlx 是空包，找不到 core 时报错，在这之前 mlx 已经编译过一次。
  const venv=await bytecodeVenv(writer,dir,['mlx'])
  assert.notDeepEqual(await venv.control(),[],'对照：不带 -B 时这个 Python 会往 venv 里写字节码')
  await mkdir(join(dir,'models'))
  const warnings=[]
  const candidate=createLayoutCandidate({python:venv.python,modelsDir:join(dir,'models','LightOnOCR-3-0.8B'),timeoutSeconds:30,logger:{warn:message=>warnings.push(message)}})
  t.after(()=>candidate.close())
  const png=join(dir,'page.png');await writeFile(png,'page')
  // 真的 worker 把报错写成「异常类型: 原文」，错误说明只取类型，原文进日志。
  await assert.rejects(candidate.recognize(png,{mode:'grounding'}),{message:'解析出错（ModuleNotFoundError）'})
  assert.ok(warnings.some(line=>line.startsWith('LightOnOCR-3 解析出错（ModuleNotFoundError）：ModuleNotFoundError: ') && line.includes('mlx')),warnings.join('\n'))
  await candidate.close()
  assert.deepEqual(await pycache(venv.venv),[])
})

test('LightOnOCR-3 的 worker 协议（系统 python3 -I，不装 mlx）：单页报错写成「异常类型: 原文」，之后继续响应，stdin 关闭时退出',async()=>{
  const child=spawn('python3',['-I',fileURLToPath(new URL('../../lib/look/ocr/layout_worker.py',import.meta.url)),'/nonexistent/LightOnOCR-3-0.8B'],{stdio:['pipe','pipe','pipe'],env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin'}})
  let output=''
  child.stdout.on('data',chunk=>{output+=chunk})
  const closed=new Promise(resolve=>child.once('close',resolve))
  child.stdin.end(JSON.stringify({id:'relative',image:'page.png',mode:'grounding'})+'\n'+JSON.stringify({id:'mode',image:'/nonexistent/page.png',mode:'caption'})+'\n')
  assert.equal(await closed,0)
  const replies=output.trim().split('\n').map(line=>JSON.parse(line))
  assert.deepEqual(replies.map(r=>r.id),['relative','mode'])
  for(const r of replies) assert.match(r.error,/^ValueError: /)
})
