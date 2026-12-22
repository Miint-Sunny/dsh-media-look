// 在独立进程记录真实加载的模块，分别检查导入、普通文档和首次图片处理。
import { registerHooks } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const urls = new Set()
registerHooks({
  resolve(specifier, context, nextResolve) {
    const dshStubs = {
      '@deepseek-ai/dsh-tools': 'export const defineTool = value => value',
      '@deepseek-ai/dsh-credentials': 'export const credentialRef = () => undefined',
    }
    if (process.argv[2] === 'plugin' && dshStubs[specifier]) {
      return { url: `data:text/javascript,${encodeURIComponent(dshStubs[specifier])}`, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    urls.add(url)
    return nextLoad(url, context)
  },
})

const { createRuntime } = await import('../../runtime.js')
const snapshots = { imported: [...urls] }

if (process.argv[2] === 'use') {
  const { default: Schema } = await import('@deepseek-ai/schemastery')
  const { createConfig } = await import('../../../lib/config.js')
  const dir = await mkdtemp(join(tmpdir(), 'media-look-lazy-'))
  let runtime
  try {
    const config = createConfig(Schema).resolveConfig({
      cache: { dir: join(dir, 'cache') },
      mcp: { allowedRoots: [dir] },
      deniedPaths: [],
      offlineOnly: true,
    })
    config.dataDir = dir
    config.keysFile = join(dir, 'unconfigured-key-file')
    runtime = await createRuntime({ config, warn: () => {} })
    snapshots.initialized = [...urls]
    const text = join(dir, 'note.txt')
    await writeFile(text, 'An offline document for the first tool call.')
    const document = await runtime.service.look({ target: text })
    snapshots.document = [...urls]
    snapshots.documentText = document.material.join('\n')
    const image = join(dir, 'image.svg')
    await writeFile(image, '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="9"><rect width="16" height="9" fill="#123456"/></svg>')
    const result = await runtime.service.look({ target: image })
    snapshots.image = [...urls]
    snapshots.imageSize = result.images.map(({ width, height }) => ({ width, height }))
  } finally {
    await runtime?.close()
    await rm(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === 'plugin') {
  await import('../../../lib/index.js')
  snapshots.plugin = [...urls]
}

if (process.argv[2] === 'web') {
  const { extractPage, classifyPage } = await import('../../../lib/look/web/extract.js')
  const text = 'A fully offline article about module loading. '.repeat(20)
  const page = await extractPage(`<html><head><title>Offline article</title></head><body><article><h1>Offline article</h1><p>${text}</p></article></body></html>`, 'https://example.test/article')
  snapshots.web = [...urls]
  snapshots.webText = page.text
  snapshots.classification = classifyPage({ status: 200, html: '', page, minTextChars: 10 })
}

if (process.argv[2] === 'browser') {
  const { default: Schema } = await import('@deepseek-ai/schemastery')
  const { createConfig } = await import('../../../lib/config.js')
  const { createChrome } = await import('../../../lib/look/web/chrome.js')
  const config = createConfig(Schema).resolveConfig({ web: { chrome: { path: '/missing/offline-browser' } } })
  const chrome = createChrome({ config, proxy: async () => ({ port: 9, async close() {} }) })
  try {
    await chrome.render('https://example.test/').catch(() => {})
    snapshots.browser = [...urls]
  } finally {
    await chrome.close()
  }
}

process.stdout.write(JSON.stringify(snapshots))
