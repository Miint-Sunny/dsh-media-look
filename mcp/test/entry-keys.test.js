import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp,realpath,writeFile,rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn,execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const ffmpeg='/opt/homebrew/bin/ffmpeg',ffprobe='/opt/homebrew/bin/ffprobe'
const TITLES={MCP:'MCP 入口只用 keysFile 里的凭据',DSH:'DSH 入口默认只用 DSH「模型」页的凭据，不读 keysFile','DSH-file':'DSH 入口的 dsh.keySource 为 file 时和 MCP 入口一样，只用 keysFile 里的凭据和配置里的 API 地址，不读模型页'}
for(const entry of ['MCP','DSH','DSH-file'])test(TITLES[entry]+'，同一进程里换了 key，下次上传就用新值',{skip:!existsSync(ffmpeg)||!existsSync(ffprobe)},async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'look-entry-keys-')));t.after(()=>rm(dir,{recursive:true,force:true}))
  const auth=[],urls=[],server=createServer(async(req,res)=>{
    if(req.method==='HEAD'){res.end();return}
    for await(const part of req) void part
    urls.push(req.url)
    auth.push(req.headers.authorization);res.setHeader('content-type','application/json')
    res.end(JSON.stringify({choices:[{message:{content:'offline-fixture-text'},finish_reason:'stop'}]}))
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>new Promise(done=>{server.closeAllConnections();server.close(done)}))
  const port=server.address().port
  for(const i of [0,1])execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-f','lavfi','-i','sine=duration=0.3:frequency='+(440+i*90),join(dir,i+'.wav')])
  const file=join(dir,'test-keys.env')
  await writeFile(file,'MIMO_API_KEY=file-first')
  await writeFile(join(dir,'config.json'),JSON.stringify({keysFile:file,allowedRoots:[dir],mcp:{allowedRoots:[dir]},router:{power:'ac'},asr:{mimo:{baseURL:'http://127.0.0.1:'+port+'/v1'}},...(entry==='DSH-file'?{dsh:{keySource:'file'}}:{})}))
  const script=entry==='MCP'?new URL('../server.js',import.meta.url):new URL('./fixtures/ocr-keys-dsh.mjs',import.meta.url)
  const child=spawn(process.execPath,[fileURLToPath(script)],{cwd:dir,timeout:20000,killSignal:'SIGKILL',stdio:['pipe','pipe','pipe'],env:{HOME:dir,PATH:'/usr/bin:/bin',DSH_HOME:join(dir,'dsh'),MEDIA_LOOK_HOME:dir,MIMO_API_KEY:'environment-fake-key',DSH_MODELS_PORT:String(port)}})
  const exited=once(child,'close');let stderr='';child.stderr.on('data',b=>stderr+=b)
  t.after(async()=>{if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');await exited})
  if(entry==='MCP'){
    const stdout=createInterface({input:child.stdout})[Symbol.asyncIterator]()
    const send=(method,params,id)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
    async function reply(id){
      for(;;){const {value,done}=await stdout.next();if(done)throw Error('MCP 已结束：'+stderr);const r=JSON.parse(value);if(r.id===id)return r}
    }
    send('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}},1)
    assert.ok((await reply(1)).result)
    send('notifications/initialized',{})
    for(const [i,value] of ['file-first','file-second'].entries()){
      await writeFile(file,'MIMO_API_KEY='+value)
      send('tools/call',{name:'look',arguments:{target:join(dir,i+'.wav'),engine:'mimo'}},i+2)
      assert.match((await reply(i+2)).result.content[0].text,/offline-fixture-text/)
    }
    child.stdin.end()
  }
  const [code]=await exited;assert.equal(code,0,stderr)
  assert.deepEqual(auth,{MCP:['Bearer file-first','Bearer file-second'],DSH:['Bearer host-first','Bearer host-second'],'DSH-file':['Bearer file-0','Bearer file-1']}[entry])
  assert.deepEqual(urls,entry==='DSH'?['/models-p1/v1/chat/completions','/models-p2/v1/chat/completions']:['/v1/chat/completions','/v1/chat/completions'])
})
