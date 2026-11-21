import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export async function temp(t) {
  const dir=await mkdtemp(join(tmpdir(),'look-doc-test-')); t.after(()=>rm(dir,{recursive:true,force:true})); return dir
}
export function archive(path,entries) {
  const contents=Object.entries(entries).map(([name,value])=>[name,Buffer.from(value).toString('base64')])
  execFileSync('/usr/bin/python3',['-c','import zipfile,sys,json,base64\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n for k,v in json.load(sys.stdin): z.writestr(k,base64.b64decode(v))',path],{input:JSON.stringify(contents)})
  return path
}
