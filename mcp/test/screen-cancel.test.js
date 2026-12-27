import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import test from 'node:test'
import {createScreen} from '../../lib/look/screen.js'
import {runProcess} from '../../lib/process.js'

test('取消状态查询会停止合成查询进程，且不会开始截图', async () => {
  const controller=new AbortController()
  let ready
  const started=new Promise(resolve=>{ready=resolve})
  const screen=createScreen({config:{look:{screen:{enabled:true}}},store:{path(){throw Error('不应请求截图路径')}},run:(command,args,options)=>{
    assert.equal(command,'/usr/bin/osascript')
    return runProcess(process.execPath,['-e',"console.log('ready');setTimeout(()=>{},5000)"],{
      timeoutMs:60000,killGraceMs:25,maxBytes:1024,...options,
      spawn:(...values)=>{const child=spawn(...values);child.stdout.once('data',ready);return child},
    })
  }})
  const pending=screen.look({kind:'screen',display:1},{images:true,signal:controller.signal})
  const verified=assert.rejects(pending,error=>error.interruption==='cancelled')
  await started
  controller.abort()
  await verified
})
