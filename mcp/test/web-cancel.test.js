import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('MCP cancellation 传到网页服务，正常返回进行中不会中止后台信号', {timeout:120000}, async t=>{
  const child=spawn(process.execPath,[fileURLToPath(new URL('./fixtures/cancel-server.mjs',import.meta.url))],{env:{PATH:process.env.PATH,MEDIA_LOOK_TEST_CANCEL_SERVER:'1'},stdio:['pipe','pipe','pipe']})
  let buffer='',stderr='',id=0;const waiting=new Map(),notices=new Map()
  const exited=new Promise(resolve=>child.once('exit',resolve))
  t.after(async()=>{child.stdin.end();const timer=setTimeout(()=>child.kill('SIGKILL'),20000);await exited;clearTimeout(timer)})
  child.stdout.on('data',chunk=>{
    buffer+=chunk
    let at
    while((at=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,at);buffer=buffer.slice(at+1);if(!line.trim())continue;const row=JSON.parse(line);waiting.get(row.id)?.(row)}
  })
  child.stderr.on('data',chunk=>{stderr+=chunk;for(const [marker,resolve] of notices)if(stderr.includes(marker)){notices.delete(marker);resolve()}})
  const notice=marker=>stderr.includes(marker)?Promise.resolve():new Promise(resolve=>notices.set(marker,resolve))
  const request=(method,params)=>{const requestId=++id;const response=new Promise(resolve=>waiting.set(requestId,resolve));child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:requestId,method,params})+'\n');return {requestId,response}}
  const notify=(method,params)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params})+'\n')
  const init=await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'cancellation-test',version:'1'}}).response
  assert.ok(init.result);notify('notifications/initialized',{})
  const pending=await request('tools/call',{name:'look',arguments:{target:'https://background.test/'}}).response
  assert.match(pending.result.content[0].text,/还在处理/)
  const check=await request('tools/call',{name:'look',arguments:{target:'https://check.test/'}}).response
  assert.match(check.result.content[0].text,/background:false/)
  const call=request('tools/call',{name:'look',arguments:{target:'https://cancel.test/'}})
  await notice('LOOK_STARTED:');assert.match(stderr,/LOOK_STARTED:true/)
  notify('notifications/cancelled',{requestId:call.requestId,reason:'test cancellation'})
  await notice('LOOK_ABORTED')
})
