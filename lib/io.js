/** 本机文件、ffmpeg 与 SQLite 文件锁适配器。 */
import * as fs from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { resolveMediaPath, checkMediaHeader, inputOptions } from './paths.js'
import { probeMedia } from './probe.js'
import { parseSilence } from './audio.js'
import { platformError } from './look/capabilities.js'
import { executableError, missingExecutable } from './look/errors.js'
import { runProcess } from './process.js'
import { windowsExecutable } from './windows.js'
import { createSourceCopies } from './snapshot.js'
import { cacheKey, pruneRecords } from './cache.js'
import { localManifestResponse } from './asr/parakeet.js'
import { FRAME_SIGNATURE, differenceHash, detectScenes, frameSeekTimes, keyframesBefore } from './frames.js'
import { renderGrid } from './grids.js'
import { snapshotOwnedDirectory, removeOwnedFiles, removeOwnedDirectory, ownedIdentity, sameOwnedDirectory } from './owned-directory.js'

const missing = error => error.code === 'ENOENT'
const KEY = /^[a-z0-9-]+$/
const fileKey = key => { if (!KEY.test(key)) throw Error('缓存键无效'); return key }
const lockBusy = error => error.code === 'MEDIA_LOCK_BUSY' || /等待超时/.test(error.message)
/** 缓存目录里按音频或视频文件处理的扩展名；这些文件按 mediaFileTtlMs 单独到期。 */
const MEDIA_FILE = /\.(?:wav|mp3|m4a|aac|flac|ogg|oga|opus|wma|aif|aiff|mp4|m4v|mov|mkv|webm|avi|flv|ts|mts|m2ts|wmv|mpg|mpeg|3gp|media)$/i

/** 原子写入，拒绝已有临时文件。
 * @param {string} path 目标路径。
 * @param {string|Buffer} data 完整文件内容。
 * @returns {Promise<void>}
 */
export async function atomicWrite(path, data, fileSystem = fs) {
  await fileSystem.mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomUUID()}.tmp`
  try { await fileSystem.writeFile(tmp, data, { flag: 'wx', mode: 0o600 }); await fileSystem.rename(tmp, path) }
  finally { await fileSystem.rm(tmp, { force: true }) }
}

/** JSON 缓存文件存储。 */
export class FileStore {
  constructor(root, { pruneArtifacts } = {}) { this.root = root; this.pruneArtifacts = pruneArtifacts }
  path(key) { return join(this.root, `${fileKey(key)}.json`) }
  async read(key) { try { return await fs.readFile(this.path(key), 'utf8') } catch (e) { if (missing(e)) return undefined; throw e } }
  async write(key, value) { await atomicWrite(this.path(key), value) }
  async remove(key) { await fs.rm(this.path(key), { force: true }) }
  async list() {
    let names; try { names = await fs.readdir(this.root) } catch (e) { if (missing(e)) return []; throw e }
    const rows = []
    for (const name of names.filter(n => /^[a-z0-9-]+\.json$/.test(n))) {
      const key = name.slice(0, -5), text = await this.read(key)
      if (text !== undefined) rows.push({ key, text })
    }
    return rows
  }
}

async function listDir(fileSystem, dir) {
  try { return await fileSystem.readdir(dir, { withFileTypes: true }) } catch (e) { if (missing(e)) return []; throw e }
}

/** 删除媒体组里超过 mediaFileTtlMs 的音频和视频文件，帧图和文字留给按组的回收。
 * 活动媒体跳过；其他进程正在用的媒体拿不到锁时也跳过。
 * 返回未发生删除的目录快照供外层复用，避免对 media/ 子目录做第二轮遍历。
 */
async function expireMediaFiles(root, media, policy, lockMedia) {
  const snapshots = new Map()
  for (const group of media.directories) {
    if (!KEY.test(group.name) || policy.protectedKeys.includes(`media/${group.name}`)) continue
    const dir = join(root, 'media', group.name)
    const snapshot = await snapshotOwnedDirectory(dir, { identity: group, parentIdentity: media.directory })
    if (!snapshot) continue
    const expired = snapshot.files.filter(file => MEDIA_FILE.test(file.name) && policy.now - file.mtimeMs >= policy.mediaFileTtlMs)
    if (!expired.length) {
      snapshots.set(group.name, snapshot)
      continue
    }
    try { await lockMedia(group.name, () => removeOwnedFiles(dir, snapshot.directory, expired, { parentIdentity: media.directory })) }
    catch (error) { if (!lockBusy(error)) throw error }
  }
  return snapshots
}

/** 回收阶段 JSON 和媒体组，不遍历临时目录或锁文件；名字不合缓存键格式的条目不认领。
 * @param {string} root 缓存根目录。
 * @param {object} policy 容量和时间策略。
 * @returns {Promise<void>}
 */
async function pruneCacheFiles(root, policy, lockMedia, rootIdentity) {
  const base = await snapshotOwnedDirectory(root, { identity: rootIdentity })
  if (!base) return
  const media = await snapshotOwnedDirectory(join(root, 'media'), { parentIdentity: base.directory })
  const snapshots = media ? await expireMediaFiles(root, media, policy, lockMedia) : new Map()
  const records = []
  const entries = await snapshotOwnedDirectory(join(root, 'entries'), { parentIdentity: base.directory })
  for (const item of entries?.files ?? []) {
    if (!item.name.endsWith('.json') || !KEY.test(item.name.slice(0, -5))) continue
    records.push({ key: `entries/${item.name}`, bytes: item.size, modifiedAt: item.mtimeMs, item })
  }
  for (const item of media?.directories ?? []) {
    if (!KEY.test(item.name)) continue
    const snapshot = snapshots.get(item.name) ?? await snapshotOwnedDirectory(join(root, 'media', item.name), { identity: item, parentIdentity: media.directory })
    if (snapshot) records.push({ key: `media/${item.name}`, bytes: snapshot.bytes, modifiedAt: snapshot.modifiedAt, snapshot })
  }
  let remaining = records.reduce((sum, row) => sum + row.bytes, 0)
  for (const key of pruneRecords(records, policy)) {
    const row = records.find(item => item.key === key), path = join(root, key)
    try {
      if (key.startsWith('media/')) {
        await lockMedia(key.slice('media/'.length), async () => {
          const current = await snapshotOwnedDirectory(path, { identity: row.snapshot.directory, parentIdentity: media.directory })
          if (!current) return
          remaining += current.bytes - row.bytes
          const removed = await removeOwnedDirectory(path, row.snapshot, { parentIdentity: media.directory })
          remaining -= removed.bytes
        })
      } else {
        const removed = await removeOwnedFiles(join(root, 'entries'), entries.directory, [row.item], { parentIdentity: base.directory })
        remaining -= removed.bytes
      }
    } catch (error) { if (!lockBusy(error)) throw error }
  }
  if (remaining > policy.maxBytes) throw Error('缓存容量被活动任务占用，请稍后重试')
}

/** 三种持锁方式：默认互相排斥；shared 可以同时有多个，只和 exclusive 互斥；exclusive 和谁都互斥。 */
const LOCK_MODES = { write: 'BEGIN IMMEDIATE', shared: 'BEGIN; SELECT count(*) FROM sqlite_schema', exclusive: 'BEGIN EXCLUSIVE' }

/** 用 SQLite 的进程级文件锁串行化同一媒体；崩溃时由系统释放锁。
 * @param {object} options 数据库、时间源、租约、取消信号与持锁方式 mode（见 LOCK_MODES）。
 * @param {Function} work 持锁执行，接收租约取消信号。
 * @returns {Promise<unknown>} 任务结果。
 */
export async function withDatabaseLock({ db, signal, now, waitMs, leaseMs, sleep = delay, mode = 'write' }, work) {
  const started = now(); let locked = false
  try {
    for (;;) {
      signal?.throwIfAborted()
      try { db.exec(LOCK_MODES[mode]); locked = true; break }
      catch (error) {
        // 共享锁的事务已经开始、读取时才发现被占用，重试前先结束它。
        if (mode === 'shared') try { db.exec('ROLLBACK') } catch { /* 事务没有开始。 */ }
        if (!/locked|busy/i.test(error.message)) throw error
        if (now() - started >= waitMs) throw Object.assign(Error('媒体缓存正在被其他任务使用，等待超时'),{code:'MEDIA_LOCK_BUSY'})
        await sleep(Math.min(100, waitMs), undefined, { signal })
      }
    }
    if (mode !== 'shared') {
      db.exec('CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK(id=1), expires_at INTEGER NOT NULL)')
      db.prepare('INSERT OR REPLACE INTO lease VALUES(1, ?)').run(now() + leaseMs)
    }
    const lease = new AbortController()
    const timer = setTimeout(() => lease.abort(new Error('媒体任务超过 cache.lockSeconds 设置的时间，已中止')), leaseMs)
    const merged = signal ? AbortSignal.any([signal, lease.signal]) : lease.signal
    try { return await work(merged) } finally { clearTimeout(timer) }
  } finally {
    try { if (locked) db.exec('ROLLBACK') } finally { db.close() }
  }
}

/** 创建真实媒体 I/O；不会在构造时读取凭据或启动程序。
 * @param {object} config 已补全配置。
 * @param {object} options 可替换时钟、环境与执行器；power 返回 'ac' 或 'battery'（入口传环境探测器的 power），不传时按电源供电处理。
 * @returns {object} service 使用的文件和媒体端口。
 */
export function createIo(config, { now = Date.now, env = process.env, run, sharp, loadSharp = async () => sharp, protectedMedia = () => [], lock, power = async () => 'ac', platform = process.platform } = {}) {
  let root = resolve(config.cache.dir.startsWith('~/') ? join(homedir(), config.cache.dir.slice(2)) : config.cache.dir)
  let tmpRoot = join(root, 'tmp'), rootIdentity
  const execute = run ?? ((command, args, options = {}) => runProcess(command, args, { timeoutMs: config.process.timeoutSeconds * 1000, maxBytes: config.process.maxOutputMB * 1000000, killGraceMs: config.process.killGraceMs, env, ...options }))
  const brew = formula => platform === 'darwin' ? `brew install ${formula}` : undefined
  const programs = new Map([
    [config.ffmpegPath, ['FFmpeg', 'ffmpegPath', brew('ffmpeg')]], [config.ffprobePath, ['FFmpeg（ffprobe）', 'ffprobePath', brew('ffmpeg')]],
    [config.download?.command, ['yt-dlp', 'download.command', brew('yt-dlp')]],
  ])
  function resolveMediaProgram(command) {
    if (platform !== 'win32' || !programs.has(command)) return command
    const path = windowsExecutable(command, env)
    if (!path) throw executableError(...programs.get(command))
    return path
  }
  const runCommand = async (command, args, options) => {
    try { return await execute(resolveMediaProgram(command), args, options) }
    catch (error) {
      if (programs.has(command) && missingExecutable(error)) throw executableError(...programs.get(command))
      throw error
    }
  }
  // 电池供电时 ffmpeg 解码以 utility QoS 运行，系统多用能效核：逐帧解码 3 分钟 1080p 视频实测耗电少约 57%，耗时多约一倍。限制线程数只会更慢、也更耗电，不用。
  const runMedia = async (command, args, options) => {
    if (command === config.ffmpegPath && config.process.batteryQos === 'utility' && platform === 'darwin' && await power() === 'battery') {
      return runCommand('/usr/sbin/taskpolicy', ['-c', 'utility', '--', command, ...args], options)
    }
    return runCommand(command, args, options)
  }
  const withLock=lock??(async(key,signal,work,options={})=>{
    const path=join(options.dir??root,'locks',fileKey(key)+'.sqlite')
    await fs.mkdir(dirname(path),{recursive:true,mode:0o700})
    const db=new DatabaseSync(path,{timeout:0})
    await fs.chmod(path,0o600)
    return withDatabaseLock({db,signal,now,waitMs:options.waitMs??config.cache.lockWaitSeconds*1000,leaseMs:config.cache.lockSeconds*1000,mode:options.mode},work)
  })
  // 缓存目录的回收要遍历全部文件；距上次回收不足 pruneIntervalSeconds 时跳过，由之后的写入或定时清理回收。
  let prunedAt = -Infinity
  const prune = policy => {
    if (now() - prunedAt < config.cache.pruneIntervalSeconds * 1000) return Promise.resolve()
    prunedAt = now()
    return pruneNow(policy)
  }
  const pruneNow = policy => withLock('cache-maintenance', undefined, () => pruneCacheFiles(root, {
    mediaFileTtlMs: config.cache.mediaFileTtlHours * 3600000,
    ...policy,
    protectedKeys: [...new Set([...(policy.protectedKeys ?? []), ...protectedMedia().map(hash => 'media/' + hash)])],
  }, (hash, work) => withLock(hash + '-transcript', undefined, () => withLock(hash, undefined, work, { waitMs: 0 }), { waitMs: 0 }), rootIdentity))
  // 源文件的内容哈希按文件版本存进缓存的 entries（格式同 Cache），插件重启后同一版本的文件不再整份读取；按缓存的保留期和容量回收。
  const hashPath = version => join(root, 'entries', cacheKey('', 'source-hash', { version }) + '.json')
  const sourceHashes = {
    async get(version) {
      let text
      try { text = await fs.readFile(hashPath(version), 'utf8') } catch (error) { if (missing(error)) return undefined; throw error }
      let record
      // 记录损坏时当作没有：重新计算并覆盖。
      try { record = JSON.parse(text) } catch { return undefined }
      const fresh = record?.version === 1 && Number.isFinite(record.createdAt) && now() - record.createdAt < config.cache.ttlDays * 86400000
      return fresh && /^[0-9a-f]{64}$/.test(record.value) ? record.value : undefined
    },
    async set(version, sha256) {
      await fs.mkdir(join(root, 'entries'), { recursive: true, mode: 0o700 })
      await atomicWrite(hashPath(version), JSON.stringify({ version: 1, createdAt: now(), value: sha256 }))
    },
  }
  async function temp(work) {
    await fs.mkdir(tmpRoot, { recursive: true, mode: 0o700 })
    const dir = await fs.mkdtemp(join(tmpRoot, `job-${process.pid}-`))
    try { return await work(dir) } finally { await fs.rm(dir, { recursive: true, force: true }) }
  }
  /** 删除已经退出的进程留下的临时目录；里面可能有私有媒体副本和抽出的音轨。 */
  async function sweepTemp() {
    if (platform === 'win32') return
    for (const entry of await listDir(fs, tmpRoot)) {
      const match = entry.name.match(/^job-(\d+)-/)
      if (!match || !entry.isDirectory() || entry.isSymbolicLink()) continue
      let alive = true
      try { process.kill(Number(match[1]), 0) } catch (e) { if (e.code === 'ESRCH') alive = false }
      if (!alive) await fs.rm(join(tmpRoot, entry.name), { recursive: true, force: true })
    }
  }
  const sourceCopies = createSourceCopies({ temp, keepMs: config.cache.sourceCopyMinutes * 60_000, maxBytes: config.maxInputGB * 1e9, platform })
  return {
    sweepTemp, sourceHashes, sourceCopies,
    get root() { return root },
    run: runCommand, resolveMediaProgram, temp, withLock, prune,
    async recordTrace(hash, type, data) {
      const path = join(root, 'media', fileKey(hash), `trace-${fileKey(data.id)}-${fileKey(type)}.json`)
      await atomicWrite(path, JSON.stringify({ version: 1, type, data }, null, 2) + '\n')
      return path
    },
    scenes: (path, signal, videoStream) => detectScenes(path, { run: runMedia, config, signal, videoStream }),
    keyframes: (path, times, signal, videoStream, startSec) => keyframesBefore(path, times, { run: runCommand, config, signal, videoStream, startSec }),
    async frame(path, time, { maxEdge, region, videoStream, frameStepSeconds, keyframe = false }, signal) {
      return temp(async dir => {
        const output = join(dir, 'frame.jpg')
        const filters = []
        if (region) filters.push(`crop=iw*${region.width}:ih*${region.height}:iw*${region.x}:ih*${region.y}`)
        filters.push(`scale=w='min(iw,${maxEdge})':h='min(ih,${maxEdge})':force_original_aspect_ratio=decrease`)
        // 取在关键帧上时只解码一两帧，单线程省掉多线程解码器预先解出的那几帧（实测耗电约少三分之一）；不在关键帧上时要连续解码到取帧时间，多线程更快也更省电。
        const threads = keyframe ? ['-threads', '1'] : []
        // -ss 落在最后一帧之后（帧时间取整上舍、音轨比画面长）时 ffmpeg 以 -xerror 退出且不写文件，改用更早的候选时间；超时、取消和输出超限不重试。
        const seeks = frameSeekTimes(time, frameStepSeconds)
        for (const [index, at] of seeks.entries()) {
          try {
            await runMedia(config.ffmpegPath, ['-nostdin', '-xerror', '-v', 'error', ...inputOptions, ...threads, '-ss', at.toFixed(3), '-i', path, '-map', `0:${videoStream}`, '-an', '-frames:v', '1', '-vf', filters.join(','), '-q:v', String(config.frames.quality), output], { signal })
            break
          } catch (error) {
            if (error.code !== 'PROCESS_FAILED' || index === seeks.length - 1) throw error
          }
        }
        const bytes = await fs.readFile(output)
        const sharp = await loadSharp()
        const metadata = await sharp(bytes).metadata()
        const gray = (width, height) => sharp(bytes).resize(width, height, { fit: 'fill' }).removeAlpha().toColourspace('b-w').raw().toBuffer()
        const thumb = await gray(FRAME_SIGNATURE.width, FRAME_SIGNATURE.height)
        return { base64: bytes.toString('base64'), bytes: bytes.length, width: metadata.width, height: metadata.height, hash: differenceHash(await gray(9, 8)), thumb: thumb.toString('base64') }
      })
    },
    async grid(frames) {
      const sharp = await loadSharp()
      const bytes = await renderGrid(frames, config.frames, sharp)
      const metadata = await sharp(bytes).metadata()
      return { base64: bytes.toString('base64'), bytes: bytes.length, width: metadata.width, height: metadata.height }
    },
    async saveImage(hash, key, image) {
      const path = join(root, 'media', fileKey(hash), `image-${fileKey(key)}.jpg`)
      await atomicWrite(path, Buffer.from(image.base64, 'base64'))
      return path
    },
    async assertModel(dir, files, install = '需经用户批准后下载。') {
      for (const item of files) {
        const name = typeof item === 'string' ? item : item.path
        let stat
        try { stat = await fs.stat(join(dir, name)) } catch (e) { if (!missing(e)) throw e }
        if (!stat?.isFile() || !stat.size || typeof item === 'object' && stat.size !== item.size) throw Error(`本机模型未下载或不完整（缺少 ${name}）。${install}`)
      }
    },
    async runLocal(command, args, options) {
      if (platform !== 'darwin') throw platformError(platform, 'asr')
      const endpoint = options.endpoint ? new URL(options.endpoint) : null
      if (endpoint && (endpoint.hostname !== '127.0.0.1' || endpoint.protocol !== 'http:' || !endpoint.port)) throw Error('本机模型清单必须使用临时回环地址')
      const policy = '(version 1)(allow default)(deny network*)' + (endpoint ? `(allow network-outbound (remote tcp "localhost:${endpoint.port}"))` : '')
      return runCommand('/usr/bin/sandbox-exec', ['-p', policy, command, ...args], { ...options, env: { ...env, ...options.env, ...(endpoint ? { HF_ENDPOINT: endpoint.href.replace(/\/$/, ''), NO_PROXY: '127.0.0.1,localhost' } : {}) } })
    },
    async withLocalManifest(manifest, work) {
      const server = createServer((request, response) => {
        const result = localManifestResponse(request.method, request.url, manifest)
        response.writeHead(result.status, { 'content-type': 'application/json', 'connection': 'close' })
        response.end(JSON.stringify(result.body))
      })
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      try { return await work(`http://127.0.0.1:${server.address().port}`) }
      finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    },
    async initialize() {
      await fs.mkdir(root, { recursive: true, mode: 0o700 })
      const before = await fs.lstat(root)
      if (before.isSymbolicLink()) throw Error('缓存目录不能是符号链接')
      const directory = await fs.open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      try {
        const opened = await directory.stat(), canonical = await fs.realpath(root)
        const confirmed = await fs.lstat(canonical), current = await fs.lstat(root)
        if (!opened.isDirectory() || current.isSymbolicLink() || ![before, confirmed, current].every(stat => sameOwnedDirectory(stat, opened))) throw Error('缓存目录在检查后发生变化，请重试')
        // /tmp、/var 等祖先别名只在初始化时解析；后续沿用固定路径和目录身份。
        root = canonical; rootIdentity = ownedIdentity(opened); tmpRoot = join(root, 'tmp')
      } finally { await directory.close() }
      await fs.mkdir(tmpRoot, { recursive: true, mode: 0o700 })
    },
    async withSource(path, scope, action) {
      const canonical = await resolveMediaPath(path, scope, fs, {
        platform, deniedPaths: config.deniedPaths, configFile: config.dataDir && join(config.dataDir, 'config.json'),
      })
      const before = await fs.stat(canonical)
      if (before.size > config.maxInputGB * 1e9) throw Error('媒体文件超过大小上限（配置项 maxInputGB）；调高上限后重试')
      const file = await fs.open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const opened = await file.stat()
        if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) throw Error('媒体文件在检查后发生变化，请重试')
        if (await fs.realpath(canonical) !== canonical) throw Error('媒体目录在检查后发生变化，请重试')
        const confirmed = await fs.stat(canonical)
        if (confirmed.ino !== opened.ino || confirmed.dev !== opened.dev) throw Error('媒体文件在打开后发生变化，请重试')
        if (!opened.size) throw Error('媒体文件为空')
        return await temp(async dir => {
          const copy = await sourceCopies.acquire(file, {
            source: canonical, dest: join(dir, 'input.media'), signal: scope.signal, head: checkMediaHeader,
            timeoutMs: config.process.timeoutSeconds * 1000,
            changed: () => Error('媒体文件在复制期间发生变化，请重试'), store: sourceHashes,
          })
          try { return await action({ path: canonical, localPath: copy.path, sha256: copy.sha256, sizeBytes: copy.size }) }
          finally { copy.release() }
        })
      } finally { await file.close() }
    },
    probe: (path, signal) => probeMedia(path, { run: runCommand, config, signal }),
    async silence(path, metadata, signal) {
      const { stderr } = await runMedia(config.ffmpegPath, ['-nostdin', '-hide_banner', '-v', 'info', ...inputOptions, '-i', path, '-map', `0:${metadata.audioStreams[0].index}`, '-af', `silencedetect=noise=${config.audio.silenceDb}dB:d=${config.audio.silenceSeconds}`, '-vn', '-f', 'null', '-'], { signal })
      return parseSilence(stderr, metadata.durationSec)
    },
    /** 音轨压缩数据的 SHA-256。只读出数据包，不解码；同一条音轨放在不同的封装里，结果相同。 */
    async audioTrack(path, stream, signal) {
      const { stdout } = await runMedia(config.ffmpegPath, ['-nostdin', '-v', 'error', ...inputOptions, '-i', path, '-map', `0:${stream}`, '-c', 'copy', '-f', 'hash', '-hash', 'sha256', '-'], { signal })
      const hash = String(stdout).match(/^SHA256=([0-9a-f]{64})$/m)?.[1]
      if (!hash) throw Error('ffmpeg 未返回音轨哈希')
      return hash
    },
    async withAudio(path, chunk, action, signal) {
      return temp(async dir => {
        const audioPath = join(dir, 'audio.wav')
        await runMedia(config.ffmpegPath, ['-nostdin', '-xerror', '-v', 'error', ...inputOptions, '-ss', String(chunk.start), '-i', path, '-t', String(chunk.end - chunk.start), '-map', `0:${chunk.audioStream}`, '-vn', '-ac', '1', '-ar', String(config.audio.sampleRate), '-f', 'wav', audioPath], { signal })
        return action(audioPath)
      })
    },
    /** 保存网页派生文件；文件名不接受目录，容量与其他媒体缓存一起计算。 */
    async saveArtifact(hash, name, bytes) {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) throw Error('派生文件名称不能含目录或特殊路径')
      if (Buffer.byteLength(bytes) > config.cache.maxGB * 1e9) throw Error('派生文件超过缓存容量（配置项 cache.maxGB）')
      const group = fileKey(hash), canonicalRoot = await fs.realpath(root)
      for (const parts of [[], ['media'], ['media', group]]) {
        const dir = join(root, ...parts)
        if (parts.length) await fs.mkdir(dir, { recursive: true, mode: 0o700 })
        if ((await fs.lstat(dir)).isSymbolicLink() || await fs.realpath(dir) !== join(canonicalRoot, ...parts)) throw Error('派生缓存目录不能是符号链接')
      }
      const path = join(root, 'media', group, name)
      await atomicWrite(path, bytes)
      await prune({ now: now(), ttlMs: config.cache.ttlDays * 86400000, maxBytes: config.cache.maxGB * 1e9, protectedKeys: [`media/${hash}`] })
      return path
    },
    async export(hash, data) {
      const dir = join(root, 'media', fileKey(hash)), files = { json: join(dir, 'manifest.json'), markdown: join(dir, 'timeline.md'), srt: join(dir, 'transcript.srt') }
      if (data.transcript !== undefined) files.transcript = join(dir, 'transcript.md')
      if (Object.values(data).reduce((n, text) => n + Buffer.byteLength(text), 0) > config.cache.maxGB * 1e9) throw Error('导出结果超过缓存容量（配置项 cache.maxGB）')
      for (const [kind, path] of Object.entries(files)) await atomicWrite(path, data[kind])
      await prune({ now: now(), ttlMs: config.cache.ttlDays * 86400000, maxBytes: config.cache.maxGB * 1e9, protectedKeys: [`media/${hash}`] })
      return files
    },
  }
}
