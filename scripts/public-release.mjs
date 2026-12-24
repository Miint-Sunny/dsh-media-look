/** Export the git-tracked files of the manifest that owns npm file lists as a standalone source tree. */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privacyFindings } from './privacy.mjs'

const scriptRoot = fileURLToPath(new URL('..', import.meta.url))
const json = path => JSON.parse(readFileSync(path, 'utf8'))

function safePath(path) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.split(/[\\/]/).some(part => ['..', '.git', 'node_modules'].includes(part)) || path.includes('\\')) throw new Error(`Unsafe public path: ${path}`)
  return path
}

/** Read the single manifest and check each package.json against its npm file selection. */
export function readPublicManifest(root, { sync = false } = {}) {
  const manifest = json(join(root, 'public-files.json'))
  if (manifest.version !== 1 || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.directory) || !Array.isArray(manifest.sourceFiles) || !manifest.packageFiles || !Object.keys(manifest.packageFiles).length) throw new Error('Invalid public-files.json')
  for (const [directory, files] of Object.entries(manifest.packageFiles)) {
    safePath(directory)
    if (!Array.isArray(files) || !files.length) throw new Error(`No npm files for ${directory}`)
    files.forEach(safePath)
    const path = join(root, directory, 'package.json'), pkg = json(path)
    if (JSON.stringify(pkg.files) !== JSON.stringify(files)) {
      if (!sync) throw new Error(`${directory}/package.json files differ from public manifest; run npm run public:sync`)
      pkg.files = files
      writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n')
    }
  }
  return manifest
}

// An inherited GIT_DIR (git sets it for hooks) would make `git -C root` read another repository.
function git(root, args) {
  return spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined },
  })
}

/** Paths in the git index under root; files git does not track are never read. */
function trackedFiles(root) {
  const result = git(root, ['ls-files', '-z'])
  if (result.status !== 0) throw new Error(`Public files must come from a git checkout: ${result.error?.message ?? result.stderr.trim()}`)
  return result.stdout.split('\0').filter(Boolean)
}

/** Select tracked files under declared entries and reject symlinks, including symlinked parent directories. */
export function publicFiles(root, manifest = readPublicManifest(root)) {
  const tracked = trackedFiles(root), files = new Set()
  function select(path, { buildOutput = false } = {}) {
    safePath(path)
    const entry = path.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '') || '.', prefix = entry === '.' ? '' : entry + '/'
    const selected = tracked.filter(file => file === entry || file.startsWith(prefix))
    // npm `files` may name a build output that .gitignore excludes, such as lib/, absent until a clean clone is built.
    // The trailing-slash form lets a `lib/` pattern match the directory before it exists.
    if (!selected.length && !(buildOutput && git(root, ['check-ignore', '--', entry, entry + '/']).status === 0)) {
      throw new Error(`Public entry has no file tracked by git${buildOutput ? ' and is not an ignored build output' : ''}: ${path}`)
    }
    for (const file of selected) {
      safePath(file)
      let cursor = root
      for (const part of file.split('/')) {
        cursor = join(cursor, part)
        if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Public symlink is not allowed: ${file}`)
      }
      if (!lstatSync(cursor).isFile()) throw new Error(`Public entry is not a regular file: ${file}`)
      files.add(file)
    }
  }
  for (const path of manifest.sourceFiles) select(path)
  for (const [directory, entries] of Object.entries(manifest.packageFiles)) {
    const inPackage = path => directory === '.' ? path : `${directory}/${path}`
    select(inPackage('package.json'))
    for (const path of entries) select(inPackage(path), { buildOutput: true })
  }
  return [...files].sort()
}

/** Inspect selected bytes; a missing file is an error, never a skipped check. */
export function scanPublic(root, files = publicFiles(root)) {
  return files.flatMap(file => [
    ...privacyFindings(Buffer.from(file), file),
    ...privacyFindings(readFileSync(join(root, file)), file),
  ])
}

/** Uncommitted tracked changes and untracked files that the manifest would export. */
function statusPaths(root) {
  const result = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (result.status !== 0) throw new Error(`Public files must come from a git checkout: ${result.stderr.trim() || result.error?.message}`)
  const tokens = result.stdout.split('\0'), tracked = [], untracked = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    const code = token.slice(0, 2), path = token.slice(3)
    if (code.includes('R') || code.includes('C')) i++
    if (code === '??') untracked.push(path)
    else tracked.push(path)
  }
  return { tracked, untracked }
}

function manifestEntries(manifest) {
  const entries = [...manifest.sourceFiles]
  for (const [directory, paths] of Object.entries(manifest.packageFiles)) {
    entries.push(directory === '.' ? 'package.json' : `${directory}/package.json`)
    for (const path of paths) entries.push(directory === '.' ? path : `${directory}/${path}`)
  }
  return entries.map(entry => entry.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')).map(entry => entry === '.' ? '' : entry)
}

function underEntries(file, entries) {
  return entries.some(entry => entry === '' || file === entry || file.startsWith(entry + '/'))
}

/** Require committed source state; returns the HEAD commit recorded in export and sync results. */
function cleanSourceCommit(root, manifest) {
  const { tracked, untracked } = statusPaths(root), entries = manifestEntries(manifest)
  const head = git(root, ['rev-parse', 'HEAD'])
  if (head.status !== 0 || !head.stdout.trim()) throw new Error(`Source git checkout has no commit: ${head.stderr.trim()}`)
  const dirty = [...new Set([...tracked, ...untracked.filter(path => underEntries(path, entries))])].sort()
  if (dirty.length) throw new Error(`Source worktree has uncommitted changes:\n${dirty.map(file => '- ' + file).join('\n')}`)
  return head.stdout.trim()
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function fileHash(path) {
  try {
    const stat = lstatSync(path)
    return stat.isFile() && !stat.isSymbolicLink() ? sha256(readFileSync(path)) : undefined
  } catch { return undefined }
}

function checkSyncTarget(target, sourceRoot) {
  const overlaps = (a, b) => { const rel = relative(a, b); return rel === '' || (rel !== '..' && !rel.startsWith('..' + '/') && !rel.startsWith('..\\') && !isAbsolute(rel)) }
  if (overlaps(sourceRoot, target) || overlaps(target, sourceRoot)) throw new Error(`Target checkout must be separate from the source directory: ${target}`)
  const targetReal = realpathSync(target, { throwIfNoEntry: false })
  if (!targetReal || !lstatSync(targetReal).isDirectory()) throw new Error(`Target is not a git checkout directory: ${target}`)
  const sourceReal = realpathSync(sourceRoot), top = git(targetReal, ['rev-parse', '--show-toplevel'])
  if (top.status !== 0 || !top.stdout.trim()) throw new Error(`Target is not a git checkout directory: ${target}`)
  if (realpathSync(top.stdout.trim()) !== targetReal) throw new Error(`Target must be the top level of its own git checkout: ${target}`)
  if (overlaps(sourceReal, targetReal) || overlaps(targetReal, sourceReal)) throw new Error(`Target checkout must be separate from the source directory: ${targetReal}`)
  return targetReal
}

/** Git status omits ignored files. Check each parent before looking up the next component. */
function checkTargetPaths(target, files, index, dirty = []) {
  const conflicts = new Map(dirty.map(file => [file, 'uncommitted']))
  for (const file of files) {
    const out = join(target, file)
    let cursor = target
    for (const part of file.split('/')) {
      cursor = join(cursor, part)
      const stat = lstatSync(cursor, { throwIfNoEntry: false })
      if (!stat) break
      if (cursor === out) {
        if (!index.has(file)) conflicts.set(file, 'untracked')
      } else if (!stat.isDirectory()) {
        conflicts.set(file, `parent ${relative(target, cursor)} is ${stat.isSymbolicLink() ? 'a symlink' : 'not a directory'}`)
        break
      }
    }
  }
  if (conflicts.size) {
    const list = [...conflicts].map(([file, reason]) => `- ${file} (${reason})`).sort()
    throw new Error(`Resolve uncommitted changes and path conflicts in the target before syncing.\n${list.join('\n')}`)
  }
}

/** Sync the manifest selection into a clean public checkout; dry run by default, --apply writes and verifies hashes. */
export function syncToPublic({ root = scriptRoot, target, apply = false } = {}) {
  root = resolve(root)
  if (typeof target !== 'string' || !target.trim()) throw new Error('Target checkout directory is required')
  const manifest = readPublicManifest(root), commit = cleanSourceCommit(root, manifest), files = publicFiles(root, manifest), findings = scanPublic(root, files)
  if (findings.length) throw new Error(findings.map(item => `${item.file}:${item.line}: ${item.rule}`).join('\n'))
  target = checkSyncTarget(resolve(target), root)
  const { tracked, untracked } = statusPaths(target)
  const index = new Set(trackedFiles(target).map(safePath)), expected = new Set(files)
  const remove = [...index].filter(file => !expected.has(file)).sort()
  checkTargetPaths(target, [...files, ...remove], index, [...tracked, ...untracked])
  const sourceHashes = new Map(files.map(file => [file, sha256(readFileSync(join(root, file)))]))
  const copy = files.filter(file => fileHash(join(target, file)) !== sourceHashes.get(file))
  const plan = { target, applied: Boolean(apply), commit, files: files.length, copy, delete: remove, unchanged: files.length - copy.length }
  if (!apply) return { ...plan, verified: false }

  for (const file of copy) {
    checkTargetPaths(target, [file], index)
    const out = join(target, file)
    mkdirSync(dirname(out), { recursive: true })
    // Unlink tracked entries only. The destination must be absent when the copy starts.
    if (index.has(file)) {
      try { unlinkSync(out) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    copyFileSync(join(root, file), out, constants.COPYFILE_EXCL)
  }
  for (const file of remove) {
    checkTargetPaths(target, [file], index)
    const out = join(target, file)
    try { unlinkSync(out) } catch (error) { if (error.code !== 'ENOENT') throw error }
    let dir = dirname(out)
    while (dir !== target && relative(target, dir) !== '') {
      try { rmdirSync(dir) } catch { break }
      dir = dirname(dir)
    }
  }
  const mismatched = files.filter(file => fileHash(join(target, file)) !== sourceHashes.get(file))
  const leftovers = remove.filter(file => { try { lstatSync(join(target, file)); return true } catch { return false } })
  if (mismatched.length || leftovers.length) throw new Error(`Target verification failed; hash mismatches: ${mismatched.join(', ') || 'none'}; leftover files: ${leftovers.join(', ') || 'none'}`)
  return { ...plan, verified: true }
}

/** Copy a privacy-checked selection into a new directory; existing exports are preserved. */
export function exportPublic({ root = scriptRoot, destination } = {}) {
  root = resolve(root)
  const manifest = readPublicManifest(root)
  destination = resolve(destination ?? join(homedir(), 'code/dsh-plugins/.public', manifest.directory))
  if (destination === root || relative(root, destination).split(/[\\/]/)[0] !== '..') throw new Error('Export must be outside the source directory')
  if (existsSync(destination)) throw new Error('Export destination already exists; move it aside before exporting again')
  const commit = cleanSourceCommit(root, manifest), files = publicFiles(root, manifest), findings = scanPublic(root, files)
  if (findings.length) throw new Error(findings.map(item => `${item.file}:${item.line}: ${item.rule}`).join('\n'))
  mkdirSync(destination, { recursive: true })
  for (const file of files) {
    const output = join(destination, file)
    mkdirSync(dirname(output), { recursive: true })
    copyFileSync(join(root, file), output)
  }
  return { destination, files: files.length, findings: 0, commit }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2), command = args[0] ?? 'export', target = args[1]
    if (command === 'export' || command === 'sync-to') {
      let source = scriptRoot, destination, apply = false
      for (let i = 1; i < args.length; i++) {
        const arg = args[i]
        if (arg === '--source') { source = args[++i] ?? ''; if (!source) throw new Error('--source requires a directory') }
        else if (command === 'sync-to' && arg === '--apply') apply = true
        else if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}`)
        else if (destination === undefined) destination = arg
        else throw new Error(`Unexpected argument: ${arg}`)
      }
      if (command === 'export') console.log(JSON.stringify(exportPublic({ root: source, destination })))
      else {
        if (!destination) throw new Error('Usage: public-release.mjs sync-to <checkout> [--apply] [--source dir]')
        console.log(JSON.stringify(syncToPublic({ root: source, target: destination, apply })))
      }
    }
    else if (command === 'sync') { readPublicManifest(scriptRoot, { sync: true }); console.log('npm files match public-files.json') }
    else if (command === 'check' || command === 'privacy') {
      const root = target ? resolve(target) : scriptRoot
      const files = publicFiles(root), findings = scanPublic(root, files)
      for (const item of findings) console.error(`${item.file}:${item.line}: ${item.rule}`)
      console.log(JSON.stringify({ files: files.length, findings: findings.length }))
      if (findings.length) process.exitCode = 1
    } else throw new Error('Usage: public-release.mjs export [destination] [--source dir] | sync-to <checkout> [--apply] [--source dir] | check [source] | privacy [source] | sync')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
