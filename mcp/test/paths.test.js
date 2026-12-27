import test from 'node:test'
import { tempDir } from '../../test/support/temp-dir.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, symlink, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { createConfig } from '../../lib/config.js'
import { resolveLookConfig } from '../../lib/look/config.js'
import { resolveMediaPath } from '../../lib/paths.js'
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
  assert.equal(await (await guard.denyFilter())(join(a,'plain.txt')),true)
  await unlink(alias); await symlink(b,alias)
  await assert.rejects(guard.resolve(join(b,'plain.txt')),{code:'denied'})
  assert.equal(await (await guard.denyFilter())(join(b,'plain.txt')),true)
  assert.equal((await guard.resolve(join(a,'plain.txt'))).realPath,join(a,'plain.txt'))
})

test('追加或清空 deniedPaths 都保留默认禁止路径，例外只取消指定的默认项', async () => {
  const home = await realpath(await tempDir('media-look-sensitive-paths-'))
  const paths = ['.pi/agent/auth.json', '.pi/agent/provider-profiles.json', '.config/muse/auth.json', '.codex/auth.json', '.dsh/.credentials.yaml', '.dsh/.env']
    .map(path => join(home, path))
  for (const path of paths) {
    const parent = path.slice(0, path.lastIndexOf('/'))
    await mkdir(parent, { recursive: true })
    await writeFile(path, 'synthetic fixture')
  }
  const options = { Schema, home, dataDir: join(home, '.media-look'), file: 'fixture', platform: 'darwin', env: {} }
  const guardFor = raw => {
    const config = resolveLookConfig(raw, options)
    return createPathGuard({ allowedRoots: [home], defaultMcpRoots: false, deniedPaths: config.deniedPaths, cwd: home, home, configFile: 'fixture', platform: 'darwin' })
  }

  const defaults = guardFor({})
  for (const path of paths) await assert.rejects(defaults.resolve(path), { code: 'denied' }, path)

  for (const deniedPaths of [[], ['~/Documents/private']]) {
    const guard = guardFor({ deniedPaths })
    for (const path of paths) await assert.rejects(guard.resolve(path), { code: 'denied' })
  }
  const except = guardFor({ defaultDeniedPathExceptions: [paths[0]] })
  assert.equal((await except.resolve(paths[0])).realPath, paths[0])
  await assert.rejects(except.resolve(paths[1]), { code: 'denied' })
})

test('POSIX 的公开媒体服务调用也拒绝 deniedPaths 里的文件', async () => {
  const fs = {
    realpath: async path => path,
    stat: async () => ({ isFile: () => true, size: 3, mtimeMs: 1, dev: 1, ino: 2 }),
  }
  for (const platform of ['darwin', 'linux']) {
    const scope = { cwd: '/work', allowedRoots: [] }
    const options = { platform, deniedPaths: ['/work/private'], configFile: 'fixture' }
    await assert.rejects(resolveMediaPath('/work/private/secret.wav', scope, fs, options), { code: 'denied' }, platform)
    assert.equal(await resolveMediaPath('/work/public.wav', scope, fs, options), '/work/public.wav', platform)
  }
})

test('默认拒绝 CODEX_HOME 与 DSH_HOME 指向的认证文件', async () => {
  const home = '/Users/Fixture'
  const codexHome = join(home, 'custom-codex')
  const dshHome = join(home, 'custom-dsh')
  const config = resolveLookConfig({}, {
    Schema, home, dataDir: join(home, '.media-look'), file: 'fixture', platform: 'darwin',
    env: { CODEX_HOME: codexHome, DSH_HOME: dshHome }, cwd: home,
  })
  const fakeFs = {
    realpath: async path => path,
    lstat: async () => ({ isSymbolicLink: () => false }),
    stat: async () => ({ isFile: () => true, isDirectory: () => false, size: 1, mtimeMs: 0 }),
  }
  const guard = createPathGuard({ allowedRoots: [home], deniedPaths: config.deniedPaths, cwd: home, home, configFile: 'fixture', platform: 'darwin', fs: fakeFs })
  for (const path of [join(codexHome, 'auth.json'), join(dshHome, '.env'), join(dshHome, '.credentials.yaml')]) {
    await assert.rejects(guard.resolve(path), { code: 'denied' }, path)
  }
})

function caseSensitiveFs(paths, insensitive) {
  const entries = new Set(paths.map(path => posix.normalize(path)))
  const missing = () => Object.assign(new Error('missing fixture path'), { code: 'ENOENT' })
  const realpath = async path => {
    const normalized = posix.normalize(path)
    if (entries.has(normalized)) return normalized
    if (insensitive) {
      const found = [...entries].find(entry => entry.toLowerCase() === normalized.toLowerCase())
      if (found) return found
    }
    throw missing()
  }
  return {
    realpath,
    lstat: async () => ({ isSymbolicLink: () => false }),
    stat: async () => ({ isFile: () => false, isDirectory: () => true, size: 0, mtimeMs: 0 }),
  }
}

test('resolveWritable 在 macOS 大小写不敏感路径上拒绝别名，但不误拒大小写敏感卷的不同文件', async () => {
  const home = '/Users/Fixture'
  const denied = join(home, 'profile', 'agent', 'auth.json')
  const rootEntries = [home, join(home, 'profile'), join(home, 'profile', 'agent'), join(home, 'PROFILE'), join(home, 'PROFILE', 'agent')]
  const insensitive = createPathGuard({ allowedRoots: [home], defaultMcpRoots: false, deniedPaths: [denied], cwd: home, home, configFile: 'fixture', platform: 'darwin',
    fs: caseSensitiveFs(rootEntries.slice(0, 3), true) })
  await assert.rejects(insensitive.resolveWritable(join(home, 'PROFILE', 'agent', 'AUTH.JSON')), { code: 'denied' })

  const sensitive = createPathGuard({ allowedRoots: [home], defaultMcpRoots: false, deniedPaths: [denied], cwd: home, home, configFile: 'fixture', platform: 'darwin',
    fs: caseSensitiveFs(rootEntries, false) })
  assert.equal(await sensitive.resolveWritable(join(home, 'PROFILE', 'agent', 'AUTH.JSON')), join(home, 'PROFILE', 'agent', 'AUTH.JSON'))
})

test('空白的 CODEX_HOME 和 DSH_HOME 不应把工作目录中的同名文件当作凭据拒绝', () => {
  const home = '/Users/Fixture'
  const cwd = '/work/my-project'
  const config = resolveLookConfig({}, {
    Schema, home, dataDir: join(home, '.media-look'), file: 'fixture', platform: 'darwin',
    env: { CODEX_HOME: '', DSH_HOME: '' }, cwd,
  })
  for (const path of [join(cwd, 'auth.json'), join(cwd, '.env'), join(cwd, '.credentials.yaml')]) {
    assert.equal(config.deniedPaths.includes(path), false, path)
  }
})

test('CODEX_HOME 和 DSH_HOME 的波浪号主目录写法解析到用户主目录', () => {
  const home = '/Users/Fixture'
  const config = resolveLookConfig({}, {
    Schema, home, dataDir: join(home, '.media-look'), file: 'fixture', platform: 'darwin',
    env: { CODEX_HOME: '~/custom-codex', DSH_HOME: '~/custom-dsh' }, cwd: '/work/my-project',
  })
  for (const path of [
    join(home, 'custom-codex', 'auth.json'),
    join(home, 'custom-dsh', '.env'),
    join(home, 'custom-dsh', '.credentials.yaml'),
  ]) assert.ok(config.deniedPaths.includes(path), path)
})

test('resolveWritable 在大小写不敏感的挂载父卷下尊重大小写敏感子卷', async () => {
  const mount = '/Volumes/CaseSensitive'
  const home = join(mount, 'home')
  const denied = join(home, 'profile', 'agent', 'auth.json')
  const target = join(home, 'PROFILE', 'agent', 'AUTH.JSON')
  const directories = new Set([
    '/', '/Volumes', mount, home,
    join(home, 'profile'), join(home, 'profile', 'agent'),
    join(home, 'PROFILE'), join(home, 'PROFILE', 'agent'),
  ])
  const files = new Set([denied])
  const missing = path => Object.assign(new Error(`missing fixture path: ${path}`), { code: 'ENOENT' })
  const resolveVolumePath = async input => {
    const normalized = posix.normalize(input)
    const parts = normalized.split('/').filter(Boolean)
    if (parts[0]?.toLowerCase() === 'volumes') {
      if (parts.length === 1) return '/Volumes'
      if (parts[1]?.toLowerCase() === 'casesensitive') {
        const canonical = posix.join(mount, ...parts.slice(2))
        if (directories.has(canonical) || files.has(canonical)) return canonical
      }
    }
    if (directories.has(normalized) || files.has(normalized)) return normalized
    throw missing(input)
  }
  const fs = {
    realpath: resolveVolumePath,
    lstat: async path => {
      const real = await resolveVolumePath(path)
      return { isSymbolicLink: () => false, dev: real === '/Volumes' || real === '/' ? 1 : 2 }
    },
    stat: async path => {
      const real = await resolveVolumePath(path)
      return { isDirectory: () => directories.has(real), isFile: () => files.has(real), size: 1, mtimeMs: 0 }
    },
  }
  const guard = createPathGuard({ allowedRoots: [home], defaultMcpRoots: false, deniedPaths: [denied], cwd: home, home, configFile: 'fixture', platform: 'darwin', fs })

  assert.equal(await guard.resolveWritable(target), target)
})

test('POSIX 媒体服务保留 deniedPaths 内软链接的逻辑路径', async t => {
  const root = await realpath(await tempDir('media-look-media-link-denied-'))
  const denied = join(root, 'private')
  const publicDir = join(root, 'public')
  await mkdir(denied)
  await mkdir(publicDir)
  const target = join(publicDir, 'ok.wav')
  await writeFile(target, 'fixture')
  await symlink(target, join(denied, 'jump.wav'))
  await symlink(publicDir, join(denied, 'sub'))
  const scope = { cwd: root, allowedRoots: [root] }
  const options = { platform: 'darwin', deniedPaths: [denied], configFile: 'fixture' }

  await assert.rejects(resolveMediaPath(join(denied, 'jump.wav'), scope, undefined, options), { code: 'denied' })
  await assert.rejects(resolveMediaPath(join(denied, 'sub', 'ok.wav'), scope, undefined, options), { code: 'denied' })
})

test('POSIX 媒体服务在 deniedPaths 非空时仍能读取带首尾空格的合法文件名', async t => {
  const root = await realpath(await tempDir('media-look-media-spaces-'))
  const denied = join(root, 'private')
  await mkdir(denied)
  const path = join(root, 'clip.wav ')
  await writeFile(path, 'fixture')
  const scope = { cwd: root, allowedRoots: [root] }

  assert.equal(await resolveMediaPath(path, scope, undefined, { platform: 'darwin', deniedPaths: [denied], configFile: 'fixture' }), path)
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
  assert.equal(await (await guard.denyFilter())(denied[9]), true)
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
  assert.deepEqual(seen, ['C:\\Work', 'C:\\Work'])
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
  assert.deepEqual(checked, ['C:\\Work', 'C:\\Work', 'C:\\Work\\note.txt'])
})

test('未挂载的额外允许目录不影响其他音视频路径，也不扩大授权', async () => {
  const { root, allowed } = await setup()
  const scope = { allowedRoots: [join(root, 'unmounted'), allowed] }
  const path = join(allowed, 'audio.wav')
  await writeFile(path, 'fixture')
  assert.equal(await resolveMediaPath(path, scope), path)
  await assert.rejects(resolveMediaPath(join(root, 'outside/b.png'), scope), /allowedRoots/)
  await assert.rejects(resolveMediaPath(join(allowed, 'link.png'), scope, undefined, { deniedPaths: [join(allowed, 'private')] }), { code: 'denied' })
})

test('允许目录晚挂载或别名改指后，同一守卫按当前真实路径授权', async () => {
  const root = await realpath(await tempDir('look-mount-'))
  const alias = join(root, 'drive'), first = join(root, 'first'), second = join(root, 'second')
  const guard = createPathGuard({ allowedRoots: [alias], deniedPaths: [], cwd: root, configFile: 'fixture' })
  await assert.rejects(guard.resolve('drive/file.txt'), { code: 'not_found' })
  for (const path of [first, second]) {
    await mkdir(path)
    await writeFile(join(path, 'file.txt'), 'ok')
  }
  await symlink(first, alias)
  assert.equal((await guard.resolve('drive/file.txt')).realPath, join(first, 'file.txt'))
  const { unlink } = await import('node:fs/promises')
  await unlink(alias)
  await symlink(second, alias)
  await assert.rejects(guard.resolve('first/file.txt'), { code: 'outside_roots' })
  assert.equal((await guard.resolve('drive/file.txt')).realPath, join(second, 'file.txt'))
})

for (const folder of ['cache/screens', 'downloads', 'cache/zip-entries']) {
  test('MCP 不把替换后的自动输出目录授予读写权限：' + folder, { skip: process.platform === 'win32' }, async t => {
    const { createRuntime } = await import('../runtime.js')
    const { windowsZip } = await import('./fixtures/doc/windows-zip.js')
    const { rename, unlink, readdir } = await import('node:fs/promises')
    const home = await realpath(await tempDir('look-output-'))
    const work = join(home, 'work'), other = join(home, 'other'), dataDir = join(home, 'data')
    await mkdir(work)
    await mkdir(other)
    const input = join(work, 'file.txt'), outside = join(other, 'other.txt')
    await writeFile(input, 'input')
    await writeFile(outside, 'outside')
    const config = resolveLookConfig({ offlineOnly: true, mcp: { allowedRoots: [work] } }, {
      Schema, home, dataDir, env: {}, file: join(dataDir, 'config.json'),
    })
    const runtime = await createRuntime({ config, warn: () => {} })
    t.after(() => runtime.close())
    const { service } = runtime, root = join(dataDir, folder)
    assert.equal((await service.look({ target: outside })).code, 'outside_roots')
    await writeFile(join(root, 'before.txt'), 'before')
    assert.equal((await service.look({ target: join(root, 'before.txt') })).kind, 'doc')
    await rename(root, root + '-old')
    await symlink(other, root, 'dir')
    const read = await service.look({ target: outside })
    const saveTo = join(other, 'result.md')
    const written = await service.fetch({ target: input, saveTo })
    assert.deepEqual([read.code, written.code], ['outside_roots', 'outside_roots'])
    assert.deepEqual(await readdir(other), ['other.txt'])
    assert.equal((await service.look({ target: join(root, 'other.txt') })).code, 'outside_roots')
    if (folder === 'cache/zip-entries') {
      const target = join(work, 'test.zip')
      await writeFile(target, windowsZip([{ name: 'entry.txt', data: 'test', method: 0 }]))
      assert.equal((await service.zoom({ target, at: 'item1' })).kind, 'error')
      assert.deepEqual(await readdir(other), ['other.txt'])
    }
    await unlink(root)
    await mkdir(root)
    await writeFile(join(root, 'changed.txt'), 'changed')
    assert.equal((await service.look({ target: join(root, 'changed.txt') })).code, 'outside_roots')
    assert.equal((await service.fetch({ target: input, saveTo: join(root, 'copy.md') })).code, 'outside_roots')
    assert.equal((await service.look({ target: input })).kind, 'doc')
    const allowedCopy = join(work, 'copy.md')
    assert.notEqual((await service.fetch({ target: input, saveTo: allowedCopy })).kind, 'error')
    assert.ok((await readdir(work)).includes('copy.md'))
  })
}

test('截图和下载存储不向改指的自动目录创建子目录，也不清理换入的文件', { skip: process.platform === 'win32' }, async () => {
  const { createScreenStore } = await import('../../lib/look/screen.js')
  const { createDownloadIo } = await import('../../lib/download-io.js')
  const { rename, readdir } = await import('node:fs/promises')
  const home = await realpath(await tempDir('look-output-store-'))
  const other = join(home, 'other')
  await mkdir(other)
  const screen = createScreenStore({ dir: join(home, 'screens'), ttlMs: 1 })
  await screen.path()
  const config = createConfig(Schema).resolveConfig({ download: { dir: join(home, 'downloads') } })
  const download = createDownloadIo(config, { run: () => assert.fail('不应执行下载器') })
  await download.initialize()
  for (const dir of [screen.dir, download.root]) {
    await rename(dir, dir + '-old')
    await symlink(other, dir)
  }
  const results = await Promise.allSettled([screen.path(), download.download({ id: 'sample', url: 'https://b23.tv/fixture' }, 720)])
  assert.deepEqual(results.map(result => result.reason?.code), ['outside_roots', 'outside_roots'])
  const saved = join(other, '1730000000000-00000000-0000-4000-8000-000000000000')
  const { utimes, readFile } = await import('node:fs/promises')
  await mkdir(saved)
  const file = join(saved, 'screenshot.png')
  await writeFile(file, 'keep')
  await utimes(file, 1, 1)
  await utimes(saved, 1, 1)
  await screen.cleanup()
  assert.equal(await readFile(file, 'utf8'), 'keep')
  await assert.rejects(download.removeIncomplete({ id: 'sample' }), { code: 'outside_roots' })
  assert.deepEqual(await readdir(other), ['1730000000000-00000000-0000-4000-8000-000000000000'])
})

test('MCP 默认只向六个常用目录和启动工作目录保存，主目录和根目录不能作为默认工作目录', async () => {
  const home = await realpath(await tempDir('look-write-home-'))
  const work = await realpath(await tempDir('look-write-work-'))
  const dirs = ['Downloads', 'Documents', 'Desktop', 'Movies', 'Music', 'Pictures']
  for (const dir of [...dirs, 'Other', 'Library/LaunchAgents', '.media-look']) await mkdir(join(home, dir), { recursive: true })
  const guard = cwd => createPathGuard({ allowedRoots: [home], deniedPaths: [], home, cwd, configFile: 'fixture' })
  for (const dir of dirs) assert.equal(await guard(work).resolveWritable('~/' + dir + '/ok.md'), join(home, dir, 'ok.md'))
  assert.equal(await guard(work).resolveWritable('ok.md'), join(work, 'ok.md'))
  for (const cwd of [work, home, '/']) {
    for (const path of ['~/other.md', '~/Other/note.md']) {
      await assert.rejects(guard(cwd).resolveWritable(path), e => e.code === 'outside_roots' && /Downloads/.test(e.message))
    }
    for (const path of ['~/.hidden', '~/.media-look/config.json', '~/Library/LaunchAgents/a.plist']) {
      await assert.rejects(guard(cwd).resolveWritable(path), e => e.code === 'denied' && /Downloads/.test(e.message))
    }
  }
  await symlink(home, join(work, 'alias'))
  await assert.rejects(guard(join(work, 'alias')).resolveWritable('other.md'), { code: 'outside_roots' })
})

test('明确允许目录后仍保护隐藏路径、资源库和数据目录，允许云盘和普通导出目录', async () => {
  const home = await realpath(await tempDir('look-write-explicit-'))
  const dataDir = join(home, 'data'), work = join(home, 'work')
  for (const dir of ['.profile', 'work/.hidden', 'work/ordinary', 'Library/LaunchAgents', 'Library/Mobile Documents',
    'Library/CloudStorage', 'Library/CloudStorageOld', 'data/downloads/state', 'data/cache/media', 'data/cache/entries']) {
    await mkdir(join(home, dir), { recursive: true })
  }
  await symlink(dataDir, join(work, 'data-link'))
  await symlink(join(home, 'Library/LaunchAgents'), join(work, 'library-link'))
  await symlink(join(work, '.hidden'), join(work, 'hidden-link'))
  await symlink(join(work, 'ordinary'), join(work, '.alias'))
  await symlink(join(dataDir, 'config.json'), join(work, 'file-link'))
  const guard = createPathGuard({ allowedRoots: [home], defaultMcpRoots: false, deniedPaths: [], home, cwd: work,
    configFile: join(dataDir, 'config.json'), dataDir })
  for (const dest of ['.name', 'file-link', '.hidden/a', 'hidden-link/a', '.alias/a', 'library-link/a', 'data-link/config.json', '~/.profile/a',
    '~/Library/CloudStorageOld/note', '~/data/config.json', '~/data/downloads/state/index', '~/data/cache/entries/a']) {
    await assert.rejects(guard.resolveWritable(dest), { code: 'denied' }, dest)
  }
  for (const path of ['Library/Mobile Documents/a', 'Library/CloudStorage/a', 'work/ordinary/a', 'data/downloads/a', 'data/cache/media/a', 'a']) {
    assert.equal(await guard.resolveWritable('~/' + path), join(home, path))
  }
})

test('MCP 入口区分默认主目录和手动配置的主目录，配置后不额外授予工作目录', async t => {
  const { createRuntime } = await import('../runtime.js')
  const home = await realpath(await tempDir('look-save-home-')), cwd = await realpath(await tempDir('look-save-cwd-'))
  const dataDir = join(home, 'data'), target = join(home, 'sample.txt')
  await writeFile(target, 'example')
  for (const explicit of [false, true]) {
    const config = resolveLookConfig({ offlineOnly: true, mcp: explicit ? { allowedRoots: ['~'] } : {} },
      { Schema, home, cwd, dataDir, env: {}, file: join(dataDir, 'config.json') })
    const runtime = await createRuntime({ config, warn() {} })
    t.after(() => runtime.close())
    const save = saveTo => runtime.service.fetch({ target, saveTo })
    assert.equal((await save(join(home, 'sample.md'))).code, explicit ? undefined : 'outside_roots')
    assert.equal((await save(join(cwd, 'sample.md'))).code, explicit ? 'outside_roots' : undefined)
    assert.equal((await save(join(dataDir, 'new.json'))).code, explicit ? 'denied' : 'outside_roots')
  }
})

test('保存时在不区分大小写的卷上识别资源库、云盘和数据目录', async () => {
  const home = '/Users/Sample', dataDir = join(home, 'data')
  const fs = caseSensitiveFs([home, dataDir, join(home, 'Library'), join(home, 'Library/CloudStorage')], true)
  const guard = createPathGuard({ home, dataDir, cwd: home, allowedRoots: [home], defaultMcpRoots: false,
    deniedPaths: [], configFile: 'fixture', fs, platform: 'darwin' })
  for (const path of ['library/item.txt', 'DATA/item.json']) await assert.rejects(guard.resolveWritable(path), { code: 'denied' })
  assert.equal(await guard.resolveWritable('library/cloudstorage/ok.txt'), join(home, 'Library/CloudStorage/ok.txt'))
})

test('默认允许的主目录和 DSH 工作区对隐藏项和应用数据只开放媒体与 PDF', async () => {
  const home = await realpath(await tempDir('look-private-home-'))
  const config = resolveLookConfig({}, { Schema, home, dataDir: join(home, '.media-look'), env: {}, file: 'fixture' })
  const guardFor = options => createPathGuard({ allowedRoots: [home], deniedPaths: config.deniedPaths, cwd: home, home, configFile: 'fixture', ...options })
  const defaults = guardFor({}), workspace = guardFor({ defaultMcpRoots: false, explicitRoots: [] })
  const configured = guardFor({ defaultMcpRoots: false })
  const dirs = ['.example', 'Library/Application Support', 'Library/Containers', 'Library/Group Containers']
  for (const dir of dirs) {
    await mkdir(join(home, dir), { recursive: true })
    for (const name of ['note.txt', 'data.json', 'book.xlsx', 'bundle.zip', 'unknown', 'a.PDF', 'b.Jpeg', 'c.mp3', 'd.mp4']) {
      const file = join(home, dir, name)
      await writeFile(file, 'synthetic')
      for (const guard of [defaults, workspace]) {
        const restricted = !/^[abcd]\./.test(name)
        assert.equal(await (await guard.denyFilter())(file), restricted)
        if (restricted) {
          await assert.rejects(guard.resolve(file), { code: 'denied' })
          await assert.rejects(guard.resolveEntry(file), { code: 'denied' })
        } else assert.equal((await guard.resolve(file)).realPath, file)
      }
      assert.equal((await configured.resolve(file)).realPath, file)
    }
  }
  for (const name of ['.example.json', '.example/alt.txt']) {
    await writeFile(join(home, name), 'synthetic')
    await assert.rejects(defaults.resolve('~/' + name), { code: 'denied' })
  }
  await symlink(join(home, '.example/data.json'), join(home, 'alias.png'))
  await assert.rejects(defaults.resolve('alias.png'), { code: 'denied' })
  await mkdir(join(home, '.example/folder.png'))
  await assert.rejects(defaults.resolveEntry('.example/folder.png'), { code: 'denied' })
  await mkdir(join(home, 'Library/ContainersOld'))
  await writeFile(join(home, 'Library/ContainersOld/file.json'), 'public')
  assert.equal((await defaults.resolve('Library/ContainersOld/file.json')).size, 6)
  await mkdir(join(home, '.ssh'))
  await writeFile(join(home, '.ssh/file.pdf'), 'fixture')
  await assert.rejects(configured.resolve('.ssh/file.pdf'), { code: 'denied' })
  const partial = guardFor({ allowedRoots: [home, join(home, '.example')], explicitRoots: [join(home, '.example')] })
  assert.equal((await partial.resolve('.example/data.json')).size, 9)
  await assert.rejects(partial.resolve('Library/Containers/data.json'), { code: 'denied' })
})

test('MCP 入口只对明确配置的允许目录取消文件类型限制', async t => {
  const { createRuntime } = await import('../runtime.js')
  const home = await realpath(await tempDir('look-read-home-')), dataDir = join(home, '.media-look')
  const target = join(home, '.notes', 'file.json')
  await mkdir(join(home, '.notes'))
  await writeFile(target, '{"sample":42}')
  for (const mcp of [{}, { allowedRoots: ['~'] }, { allowedRoots: ['~/.notes'] }]) {
    const config = resolveLookConfig({ offlineOnly: true, mcp }, { Schema, home, dataDir, env: {}, file: join(dataDir, 'config.json') })
    const runtime = await createRuntime({ config, warn() {} })
    t.after(() => runtime.close())
    const result = await runtime.service.look({ target })
    if (mcp.allowedRoots) assert.equal(result.kind, 'doc')
    else assert.equal(result.code, 'denied')
  }
})

test('应用数据目录为符号链接时，真实路径和别名都执行读取限制', async () => {
  const home = await realpath(await tempDir('look-app-data-'))
  await mkdir(join(home, 'Library'))
  await mkdir(join(home, 'storage'))
  await symlink(join(home, 'storage'), join(home, 'Library/Containers'))
  await writeFile(join(home, 'storage/note.txt'), 'fixture')
  const guard = createPathGuard({ home, cwd: home, allowedRoots: [home], deniedPaths: [], configFile: 'fixture' })
  for (const path of ['Library/Containers/note.txt', 'storage/note.txt']) {
    await assert.rejects(guard.resolve(path), { code: 'denied' })
  }
})

test('禁止保存的文件尚不存在时，仍按父目录的真实路径核对', async () => {
  const home = await realpath(await tempDir('look-write-parent-'))
  const output = join(home, 'Documents'), alias = join(home, 'alias')
  await mkdir(output)
  await symlink(output, alias)
  const guard = createPathGuard({ allowedRoots: [home], deniedPaths: [join(alias, 'reserved.txt')], home, cwd: home, configFile: 'fixture' })
  await assert.rejects(guard.resolveWritable('Documents/reserved.txt'), { code: 'denied' })
  assert.equal(await guard.resolveWritable('Documents/note.txt'), join(output, 'note.txt'))
})
