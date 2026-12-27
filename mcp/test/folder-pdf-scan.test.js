import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'

test('未闭合对象的大 PDF 不阻塞目录元数据扫描',async t=>{
  const dir=await realpath(await mkdtemp(join(tmpdir(),'look-pdf-linear-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  await writeFile(join(dir,'unclosed.pdf'),'%PDF-1.4\n'+'1 0 obj\n'.repeat(131072)+'trailer << /Root 1 0 R >>')
  const code=`import {createFolderViews} from ${JSON.stringify(new URL('../../lib/look/folder.js',import.meta.url).href)};
    import Schema from '@deepseek-ai/schemastery';
    import {createConfig} from ${JSON.stringify(new URL('../../lib/config.js',import.meta.url).href)};
    const config=createConfig(Schema).resolveConfig({});
    const result=await createFolderViews({config}).lookFolder({realPath:process.argv[1]},{denyFilter:async()=>async()=>false},{});
    console.log(JSON.stringify(result.material));`
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,dir],{timeout:60000,encoding:'utf8'})
  assert.equal(child.error,undefined,'有界输入必须在子进程测试的安全期限内完成')
  assert.equal(child.status,0,child.stderr)
  assert.match(JSON.parse(child.stdout)[0],/PDF/)
})
