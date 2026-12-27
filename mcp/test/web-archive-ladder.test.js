import test from 'node:test'
import assert from 'node:assert/strict'
import Schema from '@deepseek-ai/schemastery'
import {createConfig} from '../../lib/config.js'
import {createLadder} from '../../lib/look/web/ladder.js'
import {createArchive} from '../../lib/look/web/archive.js'
import {createSiteMemory} from '../../lib/look/web/sites.js'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {createFetcher} from '../../lib/look/web/fetch.js'
import {createLookup} from '../../lib/look/web/address.js'
const url='https://example.com/gone#part'
const now=()=>Date.parse('2026-11-03T00:00:00Z')
const html='<html><head><title>历史文章</title></head><body><article><h2>旧版</h2><p>'+'旧版网页有完整的历史正文。'.repeat(30)+'</p></article></body></html>'
function setup({enabled=true,status=503,body='<html><body>not found</body></html>',failure,chromeFailure=failure,snapshotHtml=html}={}){
 const config=createConfig(Schema).resolveConfig({web:{archive:{enabled}}}), calls=[],logs=[],records=new Map(),renders=[]
 const store={read:async key=>records.get(key),write:async(key,value)=>records.set(key,value)}
 const fetcher={async get(target,options){calls.push({target,options});const parsed=new URL(target)
  if(parsed.hostname==='archive.org')return{status:200,url:target,contentType:'application/json',body:Buffer.from(JSON.stringify({archived_snapshots:{closest:{available:true,timestamp:'20200102030405',status:'200',url:'https://untrusted.example/'}}}))}
  if(parsed.hostname==='web.archive.org')return{status:200,url:target,contentType:'text/html',body:Buffer.from(snapshotHtml)}
  if(failure)throw failure
  return{status,url:target,contentType:'text/html',body:Buffer.from(body)}
 }}
 const chrome={async render(target){renders.push(target);if(chromeFailure)throw chromeFailure;return {status,url:target,html:body}}}
 const siteMemory=createSiteMemory({store,now,days:7})
 const archive=createArchive({config,lookup:(_host,_options,done)=>done(null,[{address:"93.184.216.34",family:4}]),fetcher,store,now,log:entry=>logs.push(entry)})
 const ladder=createLadder({config,fetcher,chrome,ego:{usable:()=>false},siteMemory,archive,now})
 return{ladder,calls,logs,renders,siteMemory,external:()=>calls.filter(c=>['archive.org','web.archive.org'].includes(new URL(c.target).hostname))}
}
test('默认关闭时失败网页不查询存档',async()=>{
 const s=setup({enabled:false});await assert.rejects(s.ladder.read(url),{code:'fetch_failed'});assert.equal(s.external().length,0)
})
test('503 后只查已有 HTML 快照，保留日期/地址且不记为下次正文起点',async()=>{
 const s=setup();const result=await s.ladder.read(url)
 assert.equal(result.rung,'archive');assert.equal(result.archive.timestamp,'20200102030405');assert.equal(result.archive.snapshotUrl,'https://web.archive.org/web/20200102030405id_/https://example.com/gone')
 assert.match(result.page.text,/历史正文/);assert.equal(result.attempts.at(-1).rung,'archive')
 assert.equal(await s.siteMemory.startRung('example.com'),undefined);assert.equal(s.external().length,2);assert.equal(s.logs.length,2)
})
test('权限、限流或付费状态失败不能转存档',async()=>{
 for(const status of [401,402,403,404,410,429]){const s=setup({status});await assert.rejects(s.ladder.read(url));assert.equal(s.external().length,0)}
})
test('即使HTTP503，登录、验证和付费墙正文也禁止存档',async()=>{
 for(const [body,label] of [
  ['<html><body><input type="password"></body></html>','登录'],
  ['<html><body><div id="cf-chl-widget">verify</div></body></html>','验证'],
  ['<html><body><div class="paywall">订阅后继续阅读</div></body></html>','付费'],
 ]){const s=setup({status:503,body});await assert.rejects(s.ladder.read(url),e=>e.code==='fetch_failed'&&e.message.includes(label));assert.equal(s.external().length,0)}
})
test('超时可以查询存档，域名解析失败和其他网络错误不外发',async()=>{
 const timed=setup({failure:Object.assign(Error('读取超时'),{code:'fetch_failed',webReason:'timeout'})})
 assert.equal((await timed.ladder.read(url)).rung,'archive')
 const dns=setup({failure:Object.assign(Error('域名解析失败'),{code:'fetch_failed',webReason:'network_error'})});await assert.rejects(dns.ladder.read(url));assert.equal(dns.external().length,0)
 const s=setup({failure:Error('未知解析错误')});await assert.rejects(s.ladder.read(url));assert.equal(s.external().length,0)
})
test('存档返回登录页面不当作成功正文',async()=>{
 const s=setup({snapshotHtml:'<html><body><input type="password">登录</body></html>'})
 await assert.rejects(s.ladder.read(url),e=>e.code==='fetch_failed'&&/登录/.test(e.message));assert.equal(s.external().length,2)
})
test('识别出付费墙后不再用匿名Chrome尝试读取',async()=>{
 const s=setup({status:200,body:'<html><body><div class="paywall">订阅后继续阅读</div></body></html>'})
 await assert.rejects(s.ladder.read(url));assert.equal(s.renders.length,0);assert.equal(s.external().length,0)
})
test('较长的503验证页仍阻止存档，不能因文字多而当作普通服务错误',async()=>{
 const body='<html><head><title>Service temporarily unavailable</title></head><body><div class="g-recaptcha"></div><p>'+'请确认您是真实访问者，完成验证之后再继续访问。'.repeat(30)+'</p></body></html>'
 const s=setup({status:503,body});await assert.rejects(s.ladder.read(url),e=>e.code==='fetch_failed'&&/验证/.test(e.message));assert.equal(s.external().length,0)
})
for(const mode of ['gzip','truncated','hanging','gzip200']) test(`拒绝状态或无效编码不会被改记成可存档的网络失败：${mode}`,async t=>{
  const status=mode==='gzip200'?200:403
  const server=createServer((_req,res)=>{
   res.writeHead(status,{'Content-Type':'text/html',...(mode.startsWith('gzip')?{'Content-Encoding':'gzip'}:{}),...(mode==='truncated'?{'Content-Length':'9999'}:{})})
   if(mode==='hanging'){res.write('pending');return}
   res.end('not valid compressed data')
  });server.listen(0,'127.0.0.1');await once(server,'listening')
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve)}))
  const port=server.address().port
  // 时限内要收到响应头，状态码才能记下；进程里第一次发请求在慢机器上要几百毫秒。
  const config=createConfig(Schema).resolveConfig({web:{allowedPorts:[port],timeoutSeconds:2}})
  const fetcher=createFetcher({config,lookup:createLookup({isAllowed:ip=>ip==='127.0.0.1'})})
  let failure;try{await fetcher.get(`http://127.0.0.1:${port}/`)}catch(error){failure=error}
  assert.ok(failure,mode)
  const s=setup({failure,chromeFailure:Object.assign(Error('浏览器超时'),{code:'fetch_failed',webReason:'timeout'})})
  let outcome;try{outcome=await s.ladder.read(url)}catch(error){outcome=error}
  assert.equal(s.external().length,0,mode)
  assert.equal(failure.httpStatus,status,mode);assert.equal(outcome.code,'fetch_failed')
})
