/** 只供 stdio 集成测试：记录服务收到的请求取消，不读配置或调用网络。 */
// 只由 web-cancel.test.js 启动；直接运行（例如不带参数的 node --test）会一直等待标准输入。
if(process.env.MEDIA_LOOK_TEST_CANCEL_SERVER!=='1'){process.stderr.write('cancel-server.mjs 只由 web-cancel.test.js 启动\n');process.exit(2)}
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createServer } from '../../server.js'
let previousSignal
const result=(title,kind='web')=>({kind,title,lines:[],images:[],next:[],elapsedMs:0})
const service={
  async look(args,context) {
    const signal=context?.scope?.signal
    if(args.target==='https://background.test/') { previousSignal=signal;return result('还在处理','pending') }
    if(args.target==='https://check.test/') return result(`background:${previousSignal ? previousSignal.aborted : 'missing'}`)
    process.stderr.write(`LOOK_STARTED:${Boolean(signal)}\n`)
    if(!signal)return result('missing signal','error')
    await new Promise(resolve=>{if(signal.aborted)resolve();else signal.addEventListener('abort',resolve,{once:true})})
    process.stderr.write('LOOK_ABORTED\n')
    return result('已取消','error')
  },
  zoom:()=>{throw Error('unexpected zoom')},find:()=>{throw Error('unexpected find')},fetch:()=>{throw Error('unexpected fetch')},
}
serveStdio(()=>createServer({service}))
