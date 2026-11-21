import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { createLookTemp } from '../../lib/look/temp.js'

const daysAgo = new Date(Date.now() - 2 * 86400000)

async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'look-sweep-')))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const lease = await createLookTemp(dir)
  t.after(() => lease.close())
  return {dir, own:lease.path, root:dirname(lease.path), sweep:lease.sweep, close:lease.close}
}

test('另一宿主即使闲置超过一天也不删除，进程退出后可清理，两个启动器可同时检查', async t => {
  const {dir, own, sweep} = await setup(t)
  assert.match(basename(own), new RegExp('^host-' + process.pid + '-'))
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { createLookTemp } from ${JSON.stringify(new URL('../../lib/look/temp.js', import.meta.url).href)}
    const lease = await createLookTemp(process.argv[1])
    console.log(lease.path); setInterval(()=>{},60000)
    process.once('SIGTERM', async () => {await lease.close(); process.exit()})
  `, dir], {stdio:['ignore','pipe','inherit']})
  t.after(() => child.kill())
  const closed = once(child, 'close')
  const [output] = await once(child.stdout, 'data'), other = output.toString().trim()
  assert.match(basename(other), new RegExp('^host-' + child.pid + '-'))
  await writeFile(join(other,'page.png'), 'synthetic')
  await utimes(join(other,'page.png'), daysAgo, daysAgo)
  await utimes(other, daysAgo, daysAgo)
  await sweep()
  await access(other)
  child.kill(); await closed
  await Promise.all([sweep(), sweep()])
  await assert.rejects(access(other), {code:'ENOENT'})
  await access(own)
})

test('look-tmp 自身是符号链接时启动拒绝，未知目录不会被当作插件残留', async t => {
  const {dir, root, sweep} = await setup(t)
  const otherRoot = join(dir,'another-cache'), unknown = join(root,'user-folder')
  await mkdir(otherRoot); await symlink(root, join(otherRoot,'look-tmp'))
  await assert.rejects(createLookTemp(otherRoot))
  await mkdir(unknown); await utimes(unknown, daysAgo, daysAgo)
  await sweep(); await access(unknown)
})

test('look-tmp 与外部软链被原子交换时，不在外部创建宿主目录，也保留外部的过期文件', {skip:process.platform!=='darwin'}, async t=>{
  const {dir,root,sweep}=await setup(t),outside=join(dir,'outside-race'),swap=join(dir,'swap')
  await mkdir(outside);await symlink(outside,swap)
  const expired='host-2147483000-Xx1199'
  for(const parent of [root,outside]) {
    const candidate=join(parent,expired),page=join(candidate,'page.png')
    await mkdir(candidate);await writeFile(page,basename(parent))
    await utimes(page,daysAgo,daysAgo);await utimes(candidate,daysAgo,daysAgo)
  }
  const script=`
import ctypes,os,sys,select
lib=ctypes.CDLL(None,use_errno=True)
swap=lib.renamex_np
swap.argtypes=[ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint]
a,b=map(os.fsencode,sys.argv[1:])
def exchange():
 if swap(a,b,2)!=0: raise OSError(ctypes.get_errno(),os.strerror(ctypes.get_errno()))
print('ready',flush=True)
while not select.select([sys.stdin],[],[],0)[0]:
 for n in range(100): exchange();exchange()
`
  const child=spawn('/usr/bin/python3',['-c',script,root,swap],{stdio:['pipe','pipe','inherit']})
  const closed=once(child,'close')
  t.after(()=>child.stdin.end())
  await once(child.stdout,'data')
  let attempts
  try {
    const [creations]=await Promise.all([
      Promise.allSettled(Array.from({length:32},()=>createLookTemp(dir))),
      Promise.allSettled(Array.from({length:8},()=>sweep())),
    ])
    attempts=creations
  } finally {child.stdin.end();assert.equal((await closed)[0],0)}
  await Promise.all(attempts.filter(r=>r.status==='fulfilled').map(r=>r.value.close()))
  assert.deepEqual(await readdir(outside),[expired])
  assert.equal(await readFile(join(outside,expired,'page.png'),'utf8'),basename(outside))
  await sweep()
  await assert.rejects(access(join(root,expired)),{code:'ENOENT'})
})
test('启动后同一路径被换成另一个普通目录，清理保留替换目录里的旧文件',async t=>{
  const {dir,root,sweep}=await setup(t),oldRoot=join(dir,'original')
  await rename(root,oldRoot);await mkdir(root)
  const foreign=join(root,'host-2147483000-Xx1199'),file=join(foreign,'outside.txt')
  await mkdir(foreign);await writeFile(file,'synthetic external content')
  await utimes(file,daysAgo,daysAgo);await utimes(foreign,daysAgo,daysAgo)
  await sweep().catch(error=>{assert.match(error.message,/路径已改变/)})
  await access(file)
})

test('退出时宿主目录已经被移走，保留同名的空目录',async t=>{
  const {dir,own,close}=await setup(t)
  await rename(own,join(dir,'moved'));await mkdir(own)
  await close();await access(own)
})
test('macOS 系统 /tmp 入口可以作为缓存路径', {skip:process.platform!=='darwin'},async t=>{
  const cache=await mkdtemp('/tmp/media-look-system-tmp-')
  t.after(()=>rm(cache,{recursive:true,force:true}))
  const lease=await createLookTemp(cache)
  await access(lease.path);await lease.close()
  await assert.rejects(access(lease.path),{code:'ENOENT'})
})

test('缓存的祖先是软链接时，创建失败且不在外部落下目录',async t=>{
  const {dir}=await setup(t)
  const outside=join(dir,'real-parent'),via=join(dir,'link-parent')
  await mkdir(join(outside,'cache'),{recursive:true});await symlink(outside,via)
  await assert.rejects(createLookTemp(join(via,'cache')))
  assert.deepEqual(await readdir(join(outside,'cache')),[])
})
