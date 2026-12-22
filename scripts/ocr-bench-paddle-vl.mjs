/** PaddleOCR-VL 对照候选：mlx_vlm.server 与 PaddleX worker 都用 env -i 起，各自在只放行本机一个端口的 sandbox-exec 里。只用于基准，不进插件。 */
import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { paddleBlocks, truncated } from '../lib/look/ocr/paddle-vl.js'

const worker=fileURLToPath(new URL('./ocr-bench-paddle-vl.py',import.meta.url))
const deny='(version 1)(allow default)(deny network*)'
const loopback=port=>`(local ip "localhost:${port}")`

function launch(args,env,profile,log) {
  const child=spawn('/usr/bin/env',['-i',...Object.entries(env).map(([k,v])=>k+'='+v),'/usr/bin/sandbox-exec','-p',profile,...args],{stdio:['pipe','pipe','pipe']})
  const state={child,tail:'',closed:new Promise(ok=>child.once('close',code=>{state.code=code;ok()}))}
  const keep=buf=>{state.tail=(state.tail+buf).slice(-4000);log?.write(buf)}
  child.stderr.on('data',keep)
  if(log) child.stdout.on('data',keep)
  child.once('error',e=>{state.error=e})
  return state
}

/**
 * 创建串行候选。第一次 recognize 依次起服务进程（预加载本地 bf16 权重）和 worker，冷启动耗时算在第一页里。
 * recognize 返回原始块、换算后的块、VLM 调用记录、两个进程的内存计数；close 先停 worker 再停服务并等两者退出。
 * serverArgs 追加到 mlx_vlm.server 命令行，例如 `--max-num-seqs 4` 限制同时解码的块数。killGraceMs 是关闭 worker 的 stdin 后等它自己退出的毫秒数。
 * pipelineVersion 和 layoutModel 是 PaddleOCRVL 的 pipeline_version 和 layout_detection_model_name，layoutDir 里要是这个版面模型。
 */
export function createPaddleVlCandidate({serverPython,python,layoutDir,modelDir,port,chart,serverLog,serverArgs=[],pipelineVersion='v1.6',layoutModel='PP-DocLayoutV3',
  timeoutSeconds=600,readySeconds=300,killGraceMs=10000}) {
  const url=`http://127.0.0.1:${port}/v1`
  const shutdown=new AbortController()
  let state,queue=Promise.resolve(),closed=false
  async function start() {
    const scratch=await mkdtemp(join(tmpdir(),'ocr-paddle-vl-'))
    const base={PATH:'/usr/bin:/bin:/usr/sbin',LANG:'en_US.UTF-8',NO_PROXY:'127.0.0.1,localhost',no_proxy:'127.0.0.1,localhost',
      HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',DO_NOT_TRACK:'1'}
    const log=serverLog?createWriteStream(serverLog,{flags:'a',mode:0o600}):undefined
    const server=launch([serverPython,'-I','-B','-m','mlx_vlm.server','--host','127.0.0.1','--port',String(port),'--model',modelDir,...serverArgs],
      {...base,HOME:join(scratch,'server'),HF_HOME:join(scratch,'server','hf'),PYTHONDONTWRITEBYTECODE:'1'},
      `${deny}(allow network-bind ${loopback(port)})(allow network-inbound ${loopback(port)})`,log)
    const active={scratch,server,log,pending:null}
    state=active
    const signal=AbortSignal.any([shutdown.signal,AbortSignal.timeout(Math.max(1,Math.ceil(readySeconds*1000)))])
    const check=()=>{
      if(closed) throw Error('候选已关闭')
      if(signal.aborted) throw Error('mlx_vlm.server 启动超时')
    }
    for(;;) {
      if(server.code!==undefined || server.error) throw Error('mlx_vlm.server 已退出：'+server.tail.slice(-500))
      check()
      let ready=false
      try {ready=(await fetch(`http://127.0.0.1:${port}/health`,{signal})).ok} catch {check()}
      check()
      if(ready) break
      try {await delay(250,undefined,{signal})} catch {check()}
    }
    active.worker=launch([python,'-I',worker,layoutDir,modelDir,url,String(server.child.pid),scratch,pipelineVersion,layoutModel],
      {...base,HOME:join(scratch,'worker'),PADDLE_PDX_CACHE_HOME:join(scratch,'worker','paddlex'),PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK:'True'},
      `${deny}(allow network-outbound (remote ip "localhost:${port}"))`)
    const fail=e=>active.pending?.reject(e)
    active.worker.closed.then(()=>fail(Error('PaddleOCR-VL worker 已退出：'+active.worker.tail.slice(-500))))
    server.closed.then(()=>fail(Error('mlx_vlm.server 已退出：'+server.tail.slice(-500))))
    createInterface({input:active.worker.child.stdout}).on('line',line=>{
      try {
        const r=JSON.parse(line),pending=active.pending
        if(!pending || pending.id!==r.id) throw Error('worker 响应编号不匹配')
        if(r.error) throw Error('PaddleOCR-VL 解析失败：'+r.error)
        pending.resolve(r)
      } catch(e) {fail(e)}
    })
    return active
  }
  /**
   * 不发 SIGTERM：PaddlePaddle 装的崩溃信号处理（glog 的 FailureSignalHandler）会接住它，打印堆栈时自己触发 SIGSEGV，
   * 在用户的诊断报告目录留下 Python 崩溃报告。worker 在 stdin 读到结束时退出，killGraceMs 后还在就 SIGKILL；
   * 这里的 mlx_vlm.server 不读 stdin，worker 退出后直接 SIGKILL。
   */
  async function stop() {
    const s=state;state=undefined
    if(!s) return
    if(s.worker && s.worker.code===undefined) {
      s.worker.child.stdin.end()
      const timer=setTimeout(()=>s.worker.child.kill('SIGKILL'),killGraceMs)
      await s.worker.closed;clearTimeout(timer)
    }
    if(s.server.code===undefined) s.server.child.kill('SIGKILL')
    await s.server.closed
    s.log?.end()
    await rm(s.scratch,{recursive:true,force:true})
  }
  async function recognize(image) {
    if(closed) throw Error('候选已关闭')
    const started=state?undefined:performance.now()
    let timer
    try {
      const active=state??await start(),id=randomUUID()
      const r=await new Promise((resolve,reject)=>{
        active.pending={id,resolve,reject}
        timer=setTimeout(()=>reject(Error('PaddleOCR-VL 解析超时')),timeoutSeconds*1000)
        active.worker.child.stdin.write(JSON.stringify({id,image,chart})+'\n')
      })
      const tokens=r.calls.map(c=>c.tokens??0)
      return {...r,cold:r.cold,startupMs:started===undefined?0:Math.round(performance.now()-started)-r.ms,
        tokens:tokens.reduce((a,b)=>a+b,0),maxBlockTokens:Math.max(0,...tokens),vlmCalls:r.calls.length,
        truncated:truncated(r.calls),workerPeakFootprintBytes:r.worker?.lifetimeMaxFootprint,
        serverPeakFootprintBytes:r.server?.lifetimeMaxFootprint,blocks:paddleBlocks(r)}
    } catch(e) {await stop();throw e}
    finally {clearTimeout(timer);if(state) state.pending=null}
  }
  return {recognize(image){const result=queue.then(()=>recognize(image));queue=result.catch(()=>{});return result},
    async close(){closed=true;shutdown.abort();await queue;await stop()}}
}
