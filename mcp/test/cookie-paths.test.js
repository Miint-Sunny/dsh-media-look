import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { loadLookConfig, overlayConfig, readSharedConfig, resolveLookConfig } from '../../lib/look/config.js'
import { createPathGuard } from '../../lib/look/paths.js'
import { createDocs } from '../../lib/look/doc/index.js'
import { createJobs } from '../../lib/look/jobs.js'
import { createLookService } from '../../lib/look/service.js'
import { toMcpContent } from '../../lib/look/render.js'

for (const platform of ['darwin', 'linux']) for (const entry of ['mcp', 'dsh']) {
  test(`TM-001 ${platform} ${entry} 登记 Cookie 及别名不能读入工具结果，普通文本仍可读`, async t => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'look-cookie-guard-')))
    t.after(() => rm(home, { recursive: true, force: true }))
    await mkdir(join(home, '.media-look'))
    const secret = 'fixture-cookie-tm001'
    for (const name of ['download.txt', 'web.txt']) {
      await writeFile(join(home, name), `example.test\tFALSE\t/\tFALSE\t0\tsession\t${secret}\n`)
      await symlink(join(home, name), join(home, 'alias-' + name))
    }
    await writeFile(join(home, 'public.txt'), 'ordinary public text')
    const raw = {
      allowedRoots: ['~'], deniedPaths: [],
      download: { cookiesFile: '~/download.txt' },
      web: { cookies: [{ hosts: ['example.test'], file: '~/alias-web.txt' }] },
    }
    // MCP reads the file; DSH overlays the plugin settings before resolving the same policy.
    await writeFile(join(home, '.media-look/config.json'), JSON.stringify(entry === 'mcp' ? raw : {}))
    const options = { home, env: {}, Schema, platform }
    const config = entry === 'mcp' ? await loadLookConfig(options) : await (async () => {
      const shared = await readSharedConfig(options)
      return resolveLookConfig(overlayConfig(shared.raw, raw, shared.file), { ...options, ...shared })
    })()
    const guard = createPathGuard({ allowedRoots: entry === 'mcp' ? config.mcp.allowedRoots : config.allowedRoots,
      deniedPaths: config.deniedPaths, home, cwd: home, configFile: 'fixture', platform })
    const service = createLookService({ config, guard, docs: createDocs({ config, tmpDir: home, entry, platform }),
      jobs: createJobs({ keepMs: 60000 }), tmpDir: home, waitMs: 1000, platform })
    assert.match(toMcpContent(await service.look({ target: join(home, 'public.txt') })).content[0].text, /ordinary public text/)
    for (const name of ['download.txt', 'alias-download.txt', 'web.txt', 'alias-web.txt']) {
      const result = await service.look({ target: join(home, name) })
      assert.equal(result.code, 'denied', name)
      assert.equal(toMcpContent(result).isError, true)
      assert.ok(!JSON.stringify(toMcpContent(result)).includes(secret))
    }
  })
}

test('TM-001 Windows 登记的两类 Cookie 在允许根内仍拒读，包括真实路径别名', async () => {
  const home = 'C:\\Users\\Sample'
  const config = resolveLookConfig({ deniedPaths: [], download: { cookiesFile: '~/download.txt' },
    web: { cookies: [{ hosts: ['example.test'], file: '~/web.txt' }] } },
  { Schema, home, dataDir: home, file: 'fixture', platform: 'win32', env: {}, exists: () => false })
  const fs = {
    lstat: async () => ({ isSymbolicLink: () => false }),
    realpath: async path => path.replace('alias-', ''),
    stat: async () => ({ isFile: () => true, size: 1, mtimeMs: 1 }),
  }
  const guard = createPathGuard({ allowedRoots: config.mcp.allowedRoots, deniedPaths: config.deniedPaths,
    home, cwd: home, configFile: 'fixture', platform: 'win32', fs })
  for (const name of ['download.txt', 'web.txt', 'alias-download.txt', 'alias-web.txt'])
    await assert.rejects(guard.resolve(home + '\\' + name), { code: 'denied' })
  assert.equal((await guard.resolve(home + '\\public.txt')).realPath, home + '\\public.txt')
})

test('TM-001 返工：Windows 自定义缓存临时目录不能被允许根覆盖，邻接目录仍可读', async () => {
  const home = 'C:\\Users\\Sample'
  for (const cacheDir of ['~/custom-cache', 'custom-cache']) {
    const config = resolveLookConfig({ deniedPaths: [], mcp: { allowedRoots: ['C:\\'] }, cache: { dir: cacheDir } },
      { Schema, home, cwd: home, dataDir: home, file: 'fixture', platform: 'win32', env: {}, exists: () => false })
    const tmpRoot = home + '\\custom-cache\\tmp', file = tmpRoot + '\\job-fixture\\arbitrary.dat'
    const alias = home + '\\alias.dat'
    const fs = {
      lstat: async () => ({ isSymbolicLink: () => false }),
      realpath: async path => path === alias ? file : path,
      stat: async () => ({ isFile: () => true, size: 1, mtimeMs: 1 }),
    }
    const guard = createPathGuard({ allowedRoots: config.mcp.allowedRoots, deniedPaths: config.deniedPaths,
      home, cwd: home, configFile: 'fixture', platform: 'win32', fs })
    for (const target of [tmpRoot, file, alias]) await assert.rejects(guard.resolve(target), { code: 'denied' })
    const publicFile = home + '\\custom-cache\\tmp-neighbor\\public.txt'
    assert.equal((await guard.resolve(publicFile)).realPath, publicFile)
  }
})
