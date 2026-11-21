import test from 'node:test'
import assert from 'node:assert/strict'
import { createIo } from '../lib/io.js'
import { resolveConfig } from '../lib/dsh-config.js'

test('电池供电时 ffmpeg 以 utility QoS 运行；电源供电或配置为 default 时直接运行', { skip: process.platform !== 'darwin' }, async () => {
  const launched = []
  const run = async (command, args) => { launched.push(command === '/usr/sbin/taskpolicy' ? [command, ...args.slice(0, 4)] : [command]); return { stdout: '', stderr: '' } }
  for (const [power, batteryQos] of [['battery', 'utility'], ['ac', 'utility'], ['battery', 'default']]) {
    const config = resolveConfig({ process: { batteryQos } })
    const io = createIo(config, { run, env: {}, power: async () => power })
    await io.scenes('/private/clip.mp4', undefined, 0)
  }
  const ffmpeg = resolveConfig({}).ffmpegPath
  assert.deepEqual(launched, [['/usr/sbin/taskpolicy', '-c', 'utility', '--', ffmpeg], [ffmpeg], [ffmpeg]])
})
