import test from 'node:test'
import assert from 'node:assert/strict'
import { MEDIA_EXTENSIONS } from '../lib/look/folder.js'
import { inputOptions } from '../lib/paths.js'

/** 每个音视频扩展名的封装在 ffprobe 里的名字（format_name 的第一项）。 */
const CONTAINERS = {
  mp4: 'mov', mov: 'mov', m4v: 'mov', m4a: 'mov', m4s: 'mov', '3gp': 'mov', mkv: 'matroska', mka: 'matroska', webm: 'webm', weba: 'webm',
  avi: 'avi', flv: 'flv', mts: 'mpegts', m2ts: 'mpegts', mpg: 'mpeg', mpeg: 'mpeg', wmv: 'asf', wma: 'asf', ogv: 'ogg', oga: 'ogg', ogg: 'ogg', opus: 'ogg',
  mp3: 'mp3', wav: 'wav', aac: 'aac', flac: 'flac', aif: 'aiff', aiff: 'aiff', amr: 'amr', caf: 'caf',
}

test('按扩展名交给音视频层的每种类型，封装都在 ffprobe 的白名单里', () => {
  const whitelist = new Set(inputOptions[inputOptions.indexOf('-format_whitelist') + 1].split(','))
  // 不在白名单里的封装，ffprobe 直接报错（Format not on whitelist），这种类型实际上查看不了。
  assert.deepEqual([...new Set(MEDIA_EXTENSIONS)].filter(ext => !whitelist.has(CONTAINERS[ext])), [])
  // 新增扩展名时在上面的表里写上它的封装。
  assert.deepEqual(Object.keys(CONTAINERS).sort(), [...MEDIA_EXTENSIONS].sort())
})
