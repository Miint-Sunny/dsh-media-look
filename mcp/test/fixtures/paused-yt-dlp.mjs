/** 合成下载器：只读测试目录的 Cookie/视频夹具，暂停到测试释放；不联网。 */
import { access, copyFile, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const args = process.argv.slice(2), home = dirname(process.argv[1])
const cookie = args[args.indexOf('--cookies') + 1]
if (!args.includes('--cookies') || !(await readFile(cookie, 'utf8')).includes('fixture-temp-tm001'))
  throw Error('合成 Cookie 副本未传给下载器')
if (args.includes('--skip-download')) {
  await writeFile(join(home, 'metadata-copy.json'), JSON.stringify({ cookie }))
  process.stdout.write(JSON.stringify({ webpage_url: args.at(-1), title: 'synthetic silent video', duration: 1, filesize: 1024 }) + '\n')
} else {
  await writeFile(join(home, 'download-copy.json'), JSON.stringify({ cookie }))
  while (!await access(join(home, 'release-download')).then(() => true, error => {
    if (error.code === 'ENOENT') return false
    throw error
  })) await sleep(20)
  const output = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4')
  await copyFile(join(home, 'fixture.mp4'), output)
  process.stdout.write(output + '\n')
}
