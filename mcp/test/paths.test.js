import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { resolveLookConfig } from '../../lib/look/config.js'
import { createPathGuard } from '../../lib/look/paths.js'

async function setup() {
  const root = await realpath(await tempDir('media-look-paths-'))
  const allowed = join(root, 'allowed')
  const denied = join(root, 'allowed', 'private')
  const outside = join(root, 'outside')
  for (const dir of [allowed, denied, outside, join(allowed, 'dir')]) await mkdir(dir, { recursive: true })
  await writeFile(join(allowed, 'a.png'), 'png-bytes')
  await writeFile(join(denied, 'secret.png'), 'secret')
  await writeFile(join(outside, 'b.png'), 'outside')
  await symlink(join(denied, 'secret.png'), join(allowed, 'link.png'))
  await symlink(join(outside, 'b.png'), join(allowed, 'escape.png'))
  const guard = createPathGuard({ allowedRoots: [allowed], deniedPaths: [denied], cwd: allowed, home: root, configFile: '/x/config.json' })
  return { root, allowed, guard }
}

test('允许目录里的文件能解析', async () => {
  const { allowed, guard } = await setup()
  const file = await guard.resolve(join(allowed, 'a.png'))
  assert.equal(file.realPath, join(allowed, 'a.png'))
  assert.equal(file.size, 9)
  assert.equal(typeof file.mtimeMs, 'number')
})

test('相对路径按 cwd 解析，波浪号按 home 展开', async () => {
  const { allowed, guard } = await setup()
  assert.equal((await guard.resolve('a.png')).realPath, join(allowed, 'a.png'))
  assert.equal((await guard.resolve('~/allowed/a.png')).realPath, join(allowed, 'a.png'))
})

test('跳出允许目录报 outside_roots，并告诉怎么放开', async () => {
  const { guard } = await setup()
  await assert.rejects(guard.resolve('../outside/b.png'), error => error.code === 'outside_roots' && error.message.includes('/x/config.json'))
  await assert.rejects(guard.resolve('escape.png'), { code: 'outside_roots' })
})

test('指向禁止路径的软链接报 denied', async () => {
  const { guard } = await setup()
  await assert.rejects(guard.resolve('link.png'), { code: 'denied' })
  await assert.rejects(guard.resolve('private/secret.png'), { code: 'denied' })
})

test('目录报 not_file，不存在报 not_found，空路径报 not_found', async () => {
  const { guard } = await setup()
  await assert.rejects(guard.resolve('dir'), { code: 'not_file' })
  await assert.rejects(guard.resolve('missing.png'), { code: 'not_found' })
  await assert.rejects(guard.resolve('  '), { code: 'not_found' })
})

test('中文、空格和 NFD 文件名都能解析', async () => {
  const { allowed, guard } = await setup()
  const name = '截屏 2026-11-02 下午3.04.png'
  await writeFile(join(allowed, name.normalize('NFD')), 'x')
  const file = await guard.resolve(join(allowed, name.normalize('NFC')))
  assert.equal(file.size, 1)
})

test('保存位置要在允许目录里、父目录要存在，禁止路径不行', async () => {
  const { allowed, guard } = await setup()
  assert.equal(await guard.resolveWritable('keep.mp4'), join(allowed, 'keep.mp4'))
  await assert.rejects(guard.resolveWritable('../outside/keep.mp4'), { code: 'outside_roots' })
  await assert.rejects(guard.resolveWritable('private/keep.mp4'), { code: 'denied' })
  await assert.rejects(guard.resolveWritable('nope/keep.mp4'), { code: 'not_found' })
})

test('禁止路径后来创建或更换链接目标时，读取、保存和目录过滤均使用当前规则', async t => {
  const { rm, unlink } = await import('node:fs/promises')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'look-denied-update-')))
  t.after(() => rm(root, {recursive:true,force:true}))
  const a=join(root,'a'), b=join(root,'b'), alias=join(root,'restricted')
  for (const path of [a,b]) {await mkdir(path); await writeFile(join(path,'plain.txt'),'synthetic')}
  const guard=createPathGuard({allowedRoots:[root],deniedPaths:[alias],configFile:'fixture'})
  await guard.resolve(join(a,'plain.txt'))
  await symlink(a,alias)
  for (const path of [join(alias,'plain.txt'),join(a,'plain.txt')]) await assert.rejects(guard.resolve(path),{code:'denied'})
  await assert.rejects(guard.resolveEntry(alias),{code:'denied'})
  await assert.rejects(guard.resolveWritable(join(alias,'new.txt')),{code:'denied'})
  assert.equal(await guard.isDenied(join(a,'plain.txt')),true)
  await unlink(alias); await symlink(b,alias)
  await assert.rejects(guard.resolve(join(b,'plain.txt')),{code:'denied'})
  assert.equal(await guard.isDenied(join(b,'plain.txt')),true)
  assert.equal((await guard.resolve(join(a,'plain.txt'))).realPath,join(a,'plain.txt'))
})

test('Windows 拒绝凭据、SSH、浏览器数据和指向它们的别名，允许相邻路径', async () => {
  const home = 'C:\\Users\\Sample', dataDir = win32.join(home, '.media-look')
  const local = 'C:\\Redirected\\Local', roaming = 'C:\\Redirected\\Roaming', dsh = 'C:\\DSH'
  const config = resolveLookConfig({ deniedPaths: ['~\\Extra'] }, {
    Schema, home, dataDir, file: 'config.json', platform: 'win32',
    env: { LOCALAPPDATA: local, APPDATA: roaming, DSH_HOME: dsh }, exists: () => false,
  })
  const denied = [
    [home, '.ssh\\id_ed25519'], [home, '.aws\\credentials'], [home, '.gnupg\\private-keys-v1.d\\secret.key'],
    [home, '.dsh\\.credentials.yaml'], [dsh, '.credentials.yaml'], [home, 'Extra\\x.txt'],
    [local, 'Microsoft\\Credentials\\secret'], [roaming, 'Microsoft\\Protect\\secret'],
    [local, 'Google\\Chrome\\User Data\\Default\\Network\\Cookies'],
    [local, 'Microsoft\\Edge\\User Data\\Profile 1\\Network\\Cookies'],
    [roaming, 'Mozilla\\Firefox\\Profiles\\sample\\cookies.sqlite'],
    [home, 'AppData\\Local\\Google\\Chrome\\User Data\\Default\\Network\\Cookies'],
  ].map(parts => win32.join(...parts).toUpperCase())
  const alias = win32.join(home, 'Notes', 'alias.txt')
  const logicalAlias = win32.join(home, 'Extra', 'out.txt')
  const allowed = win32.join(home, '.ssh-notes', 'public.txt')
  const fs = {
    lstat: async () => ({ isSymbolicLink: () => false }),
    realpath: async path => path === alias ? denied[8] : path === logicalAlias ? allowed : path,
    stat: async () => ({ isFile: () => true, size: 6, mtimeMs: 1 }),
  }
  const guard = createPathGuard({ allowedRoots: ['C:\\'], deniedPaths: config.deniedPaths,
    cwd: home, home, configFile: 'config.json', fs, platform: 'win32' })
  for (const path of [...denied, alias, logicalAlias, '~\\.SSH\\id_ed25519']) {
    await assert.rejects(guard.resolve(path), { code: 'denied' }, path)
  }
  for (const path of [denied[3] + '::$DATA', '\\\\?\\' + denied[3], denied[3] + '.']) {
    await assert.rejects(guard.resolve(path), { code: 'denied' }, path)
  }
  await assert.rejects(guard.resolveWritable(win32.join(local, 'MICROSOFT', 'CREDENTIALS', 'new')), { code: 'denied' })
  assert.equal(await guard.isDenied(denied[9]), true)
  assert.equal((await guard.resolve(allowed)).realPath, allowed)
})

test('Windows 网络共享与设备路径在任何文件系统查询前拒绝', async () => {
  const unexpected = () => assert.fail('不应查询文件系统')
  const guard = createPathGuard({ allowedRoots: ['C:\\Work'], deniedPaths: [], cwd: 'C:\\Work',
    configFile: 'fixture', platform: 'win32', fs: { realpath: unexpected, stat: unexpected } })
  for (const path of ['\\\\example.invalid\\share\\notes.txt', '//example.invalid/share/notes.txt', '\\\\.\\C:\\notes.txt', 'NUL.txt', 'COM¹.txt']) {
    await assert.rejects(guard.resolve(path), { code: 'denied' })
    await assert.rejects(guard.resolveWritable(path), { code: 'denied' })
  }
})

test('Windows 配置的正斜杠和混合分隔允许目录可读取，同时仍拒绝越界和禁止路径', async () => {
  const home = 'C:\\Users\\Sample'
  const fs = {
    lstat: async () => ({ isSymbolicLink: () => false }),
    realpath: async path => win32.normalize(path),
    stat: async () => ({ isFile: () => true, size: 7, mtimeMs: 1 }),
  }
  for (const root of ['D:/Review/Input', 'D:/Review\\Input']) {
    for (const entry of ['dsh', 'mcp']) {
      const raw = entry === 'dsh' ? { allowedRoots: [root] } : { mcp: { allowedRoots: [root] } }
      const config = resolveLookConfig({ ...raw, deniedPaths: ['D:/Review/Input/private'] }, {
        Schema, home, dataDir: 'C:\\Media', file: 'fixture', platform: 'win32', env: {}, exists: () => false,
      })
      const guard = createPathGuard({ allowedRoots: entry === 'dsh' ? config.allowedRoots : config.mcp.allowedRoots,
        deniedPaths: config.deniedPaths, cwd: home, home, configFile: 'fixture', platform: 'win32', fs })
      assert.equal((await guard.resolve('D:/Review/Input/note.txt')).realPath, 'D:\\Review\\Input\\note.txt')
      assert.equal(await guard.resolveWritable('D:/Review/Input/new.txt'), 'D:\\Review\\Input\\new.txt')
      await assert.rejects(guard.resolve('D:/Review/Input-other/note.txt'), { code: 'outside_roots' })
      await assert.rejects(guard.resolve('D:/Review/Input/private/note.txt'), { code: 'denied' })
    }
  }
})

test('Windows 拒绝本机链接指向的网络共享，在读取和保存前不跟随目标', async () => {
  const link = 'C:\\Work\\Remote'
  const seen = []
  const fs = {
    lstat: async path => ({ isSymbolicLink: () => path === link }),
    readlink: async path => { assert.equal(path, link); return '\\\\example.invalid\\share' },
    realpath: async path => { seen.push(path); return path },
    stat: async () => ({ isFile: () => true }),
  }
  const guard = createPathGuard({ allowedRoots: ['C:\\Work'], deniedPaths: [], cwd: 'C:\\Work', configFile: 'fixture', platform: 'win32', fs })
  await assert.rejects(guard.resolve('Remote\\notes.txt'), { code: 'denied' })
  await assert.rejects(guard.resolveWritable('Remote\\output.md'), { code: 'denied' })
  assert.deepEqual(seen, ['C:\\Work'])
})

test('Windows 初始化工作区和禁止路径时也不跟随指向网络的链接', async () => {
  const linked = 'C:\\LinkedWorkspace', denied = 'C:\\Work\\Link'
  const checked = []
  const fs = {
    lstat: async path => ({ isSymbolicLink: () => path === linked || path === denied }),
    readlink: async () => '\\\\example.invalid\\share',
    realpath: async path => { checked.push(path); return path },
    stat: async () => ({ isFile: () => true }),
  }
  const guard = createPathGuard({ allowedRoots: [linked, 'C:\\Work'], deniedPaths: [denied],
    cwd: linked, configFile: 'fixture', platform: 'win32', fs })
  await assert.rejects(guard.resolve('note.txt'), { code: 'denied' })
  assert.equal((await guard.resolve('C:\\Work\\note.txt')).realPath, 'C:\\Work\\note.txt')
  assert.deepEqual(checked, ['C:\\Work', 'C:\\Work\\note.txt'])
})
