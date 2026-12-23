#!/usr/bin/env node
/**
 * 把 MCP 入口组成独立的 npm 包 media-look-mcp：git 跟踪的 lib/、MCP 入口的四个文件、本机 OCR 安装脚本和许可证，
 * 依赖合并自根目录和 mcp/ 的 package.json，版本号取根目录的。不带 DSH 的 peer。
 * 用法：node scripts/pack-mcp.mjs --out <目录> [--bundle]
 * 在 <目录>/media-look-mcp/ 组好包，用 npm pack 打出发 npm 用的 tgz（不含依赖）。
 * 带 --bundle 时，再把仓库里已经装好的生产依赖照原样复制进去，打成 media-look-mcp-<版本>-<平台>-<架构>.tgz（安装时不联网），旁边写 .sha256。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { localIdentityHits } from './privacy.mjs'

export const PACKAGE_NAME = 'media-look-mcp'
const REPOSITORY_BLOB = 'https://github.com/Miint-Sunny/dsh-media-look/blob/main/'
const SOURCES = ['lib', 'docs/transcript-format.md', 'docs/transcript-format.en.md', 'mcp/server.js', 'mcp/runtime.js', 'mcp/cli.js', 'mcp/manage.js', 'scripts/install-ocr.mjs', 'scripts/ocr-install-lock.json', 'scripts/ocr-smoke.mjs', 'LICENSE', 'LICENSES', 'NOTICE']

/**
 * 合并几份 package.json 的 dependencies。同名依赖的版本写法不同就抛错，不替哪一边做主。
 * @param {...(Record<string,string>|undefined)} lists 各份 dependencies。
 * @returns {Record<string,string>} 按名字排序的合并结果。
 */
export function mergeDependencies(...lists) {
  const merged = {}
  for (const list of lists) {
    for (const [name, spec] of Object.entries(list ?? {})) {
      if (name in merged && merged[name] !== spec) throw new Error(`依赖 ${name} 的版本两边不一致：${merged[name]} 和 ${spec}，先统一再打包`)
      merged[name] = spec
    }
  }
  return Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)))
}

/** npm pack 不访问注册表，也不执行安装依赖的生命周期脚本。
 * @param {string} out tgz 的输出目录。
 * @returns {string[]} npm 参数。
 */
export function npmPackArguments(out) {
  return ['pack', '--json', '--offline', '--ignore-scripts', '--pack-destination', out]
}

/**
 * 从 dir 往上找 node_modules/<name>，和 Node 的查找顺序一样，不越过 base。
 * @param {string} name 包名。
 * @param {string} dir 引用它的包所在目录。
 * @param {string} base 最上一层（仓库根目录或 mcp/）。
 * @returns {string|undefined} 找到的包目录。
 */
function locate(name, dir, base) {
  for (let at = dir; ; at = dirname(at)) {
    const candidate = join(at, 'node_modules', name)
    if (existsSync(join(candidate, 'package.json'))) return candidate
    if (at === base || dirname(at) === at) return undefined
  }
}

/**
 * 从 dependencies 出发，按 Node 的查找顺序走一遍已经装好的依赖（含装上了的 optionalDependencies），列出要复制的顶层包。
 * 嵌套在某个包自己 node_modules 里的依赖跟着那个包一起复制。
 * @param {string} base 装依赖的目录。
 * @param {Record<string,string>} dependencies 起点。
 * @returns {Promise<Map<string,{dir:string,version:string}>>} 顶层包名到目录和版本。
 */
async function productionPackages(base, dependencies) {
  const topLevel = new Map()
  const seen = new Set()
  const queue = Object.keys(dependencies).map(name => ({ name, from: base, optional: false }))
  while (queue.length) {
    const { name, from, optional } = queue.shift()
    const dir = locate(name, from, base)
    if (!dir) {
      if (optional) continue
      throw new Error(`${base} 里没有装 ${name}，先在那里运行 npm ci`)
    }
    if (seen.has(dir)) continue
    seen.add(dir)
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    if (dirname(dir) === join(base, 'node_modules') || dirname(dirname(dir)) === join(base, 'node_modules')) topLevel.set(name, { dir, version: pkg.version })
    for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, from: dir, optional: false })
    for (const dep of Object.keys(pkg.optionalDependencies ?? {})) queue.push({ name: dep, from: dir, optional: true })
  }
  return topLevel
}

/** 把 README 里指向仓库其他文件的相对链接改成 GitHub 上的地址；同一目录里随包带走的 README.en.md、README.md 不改。 */
function absoluteLinks(text) {
  return text.replace(/\]\(\.\.\/([^)]+)\)/g, (_, path) => `](${REPOSITORY_BLOB}${path})`)
}

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} 失败：${(result.stderr || result.error?.message || '').trim()}`)
  return result.stdout
}

async function sha256(file) {
  const hash = createHash('sha256')
  await pipeline(createReadStream(file), hash)
  return hash.digest('hex')
}

/**
 * 组包并打出 tgz。
 * @param {{root:string,out:string,bundle:boolean}} options 仓库根目录、输出目录、要不要带依赖的安装包。
 * @returns {Promise<{dir:string,npmTarball:string,bundle?:{file:string,sha256:string}}>} 组好的包目录和产物路径。
 */
export async function packMcp({ root, out, bundle }) {
  await mkdir(out, { recursive: true })
  const stage = await mkdtemp(join(out, '.pack-'))
  const dir = join(out, 'media-look-mcp')
  const marker = '.pack-output'
  const inspect = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
  try {
    const built = await buildMcp({ root, out: stage, bundle })
    const paths = [built.npmTarball, ...(built.bundle ? [built.bundle.file, built.bundle.file + '.sha256'] : []), built.dir]
    const destination = path => join(out, basename(path))
    const existing = await inspect(dir)
    if (existing && (!existing.isDirectory() || await readFile(join(dir, marker), 'utf8').catch(() => '') !== PACKAGE_NAME)) {
      throw Error(`无法确认 ${dir} 是上次打包的目录。请先移走该目录或选择其他输出位置。`)
    }
    await writeFile(join(built.dir, marker), PACKAGE_NAME)
    const previous = [], published = []
    let backup
    try {
      for (const path of paths) {
        const target = destination(path)
        if (await inspect(target)) {
          // 旧输出可能含有用户补充的资料，保留备份。
          backup ??= await mkdtemp(join(out, '.previous-'))
          const saved = join(backup, basename(path))
          await rename(target, saved)
          previous.push([saved, target])
        }
        await rename(path, target)
        published.push([target, path])
      }
    } catch (error) {
      for (const [target, path] of published.reverse()) await rename(target, path)
      for (const [saved, target] of previous.reverse()) await rename(saved, target)
      throw error
    }
    return { dir, npmTarball: destination(built.npmTarball), ...(backup ? { backup } : {}),
      ...(built.bundle ? { bundle: { ...built.bundle, file: destination(built.bundle.file) } } : {}) }
  } finally { await rm(stage, { recursive: true, force: true }) }
}

async function buildMcp({ root, out, bundle }) {
  const rootPkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const mcpPkg = JSON.parse(await readFile(join(root, 'mcp/package.json'), 'utf8'))
  const dependencies = mergeDependencies(rootPkg.dependencies, mcpPkg.dependencies)
  const dir = join(out, 'media-look-mcp')
  const tracked = run('git', ['-C', root, 'ls-files', '-z', '--', ...SOURCES]).split('\0').filter(Boolean)
  for (const source of SOURCES) if (!tracked.some(file => file === source || file.startsWith(source + '/'))) throw new Error(`${source} 没有被 git 跟踪，不能打进包里`)
  for (const file of tracked) {
    await mkdir(dirname(join(dir, file)), { recursive: true })
    await cp(join(root, file), join(dir, file))
  }
  for (const name of ['README.md', 'README.en.md']) await writeFile(join(dir, name), absoluteLinks(await readFile(join(root, 'mcp', name), 'utf8')))
  // 打包时的提交号：install 按「版本+提交号」分目录，版本号没变的两次打包也装进不同的目录；包里的文件有没提交的改动时加 .dirty。
  const head = run('git', ['-C', root, 'rev-parse', '--short=12', 'HEAD']).trim()
  const dirty = run('git', ['-C', root, 'status', '--porcelain', '--', ...SOURCES, 'mcp/README.md', 'mcp/README.en.md']).trim() !== ''
  const pkg = {
    name: PACKAGE_NAME,
    version: rootPkg.version,
    mediaLookServerLease: 1,
    gitHead: head + (dirty ? '.dirty' : ''),
    description: mcpPkg.description,
    keywords: mcpPkg.keywords,
    type: 'module',
    bin: { 'media-look-mcp': 'mcp/cli.js' },
    files: ['lib', 'docs', 'mcp', 'scripts', 'LICENSE', 'LICENSES', 'NOTICE', 'README.md', 'README.en.md'],
    engines: { node: mcpPkg.engines.node },
    os: ['darwin'],
    dependencies,
    license: rootPkg.license,
    repository: rootPkg.repository,
    homepage: mcpPkg.homepage,
    bugs: rootPkg.bugs,
    publishConfig: { access: 'public' },
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  const packed = JSON.parse(run('npm', npmPackArguments(out), { cwd: dir, env: { ...process.env, npm_config_update_notifier: 'false' } }))
  const npmTarball = join(out, packed[0].filename)
  if (!bundle) return { dir, npmTarball }

  const packages = new Map()
  for (const [base, deps] of [[root, rootPkg.dependencies], [join(root, 'mcp'), mcpPkg.dependencies]]) {
    for (const [name, found] of await productionPackages(base, deps ?? {})) {
      const known = packages.get(name)
      if (known && known.version !== found.version) throw new Error(`${name} 在根目录和 mcp/ 装的版本不同：${known.version} 和 ${found.version}`)
      packages.set(name, found)
    }
  }
  for (const [name, { dir: from }] of packages) await cp(from, join(dir, 'node_modules', name), { recursive: true, verbatimSymlinks: true })
  const platform = process.platform === 'darwin' ? 'macos' : process.platform
  const file = join(out, `media-look-mcp-${pkg.version}-${platform}-${process.arch}.tgz`)
  await rm(file, { force: true })
  // 系统的 tar 默认把文件属主的账号名写进每个文件头；属主一律写成 0、名字留空，安装包里才没有打包这台机器的账号名。
  run('tar', ['--uid', '0', '--gid', '0', '--uname', '', '--gname', '', '-czf', file, '-C', out, 'media-look-mcp'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  // GitHub 托管的机器上没有打包者的身份，账号名 runner 又是常用词，在那里查只会误报。
  if (process.env.RUNNER_ENVIRONMENT !== 'github-hosted') assertNoLocalAccount(gunzipSync(await readFile(file)))
  const digest = await sha256(file)
  await writeFile(file + '.sha256', `${digest}  ${file.split('/').pop()}\n`)
  return { dir, npmTarball, bundle: { file, sha256: digest } }
}

/**
 * 解压后的安装包里不能有打包这台机器的账号名、主目录路径或本机名（文件头、路径和文件内容都算）。
 * 复用 scripts/privacy.mjs 的检测规则；安装包自带第三方 node_modules，只拦本机身份两类规则，避免误报第三方文件里的示例路径。
 * @param {Buffer} tarBytes 解压后的 tar。
 */
export function assertNoLocalAccount(tarBytes) {
  const hits = localIdentityHits(tarBytes)
  if (hits.length) throw new Error(`安装包里有本机账号名、主目录或本机名（${hits.join('、')}），没有发出`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const outAt = args.indexOf('--out')
  if (outAt < 0 || !args[outAt + 1]) {
    process.stderr.write('用法：node scripts/pack-mcp.mjs --out <目录> [--bundle]\n')
    process.exit(2)
  }
  const out = resolve(args[outAt + 1])
  await mkdir(out, { recursive: true })
  const result = await packMcp({ root: resolve(dirname(fileURLToPath(import.meta.url)), '..'), out, bundle: args.includes('--bundle') })
  if (result.backup) process.stdout.write(`旧输出备份：${result.backup}\n`)
  process.stdout.write(`包目录：${result.dir}\nnpm 包：${result.npmTarball}\n`)
  if (result.bundle) process.stdout.write(`安装包：${result.bundle.file}\nSHA-256：${result.bundle.sha256}\n`)
}
