import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const script = join(repo, 'scripts', 'ocr-bench-fetch.py')

const harness = String.raw`
import ast
import errno
import http.client
import ipaddress
import json
import re
import socket
import ssl
import sys
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import HTTPHandler, HTTPRedirectHandler, ProxyHandler, Request, build_opener

source = Path(sys.argv[1]).read_text()
tree = ast.parse(source)
functions = {
    'request', '_is_public_address', '_public_addresses', '_valid_https_url',
    '_is_public_host', '_resolve_public_target', '_is_public_redirect_target',
    '_proxy_addresses', '_open_sample_url',
}
classes = {'_PublicRedirectHandler', '_PinnedHTTPConnection', '_PinnedHTTPSConnection', '_PinnedProxyHandler', '_PinnedHTTPHandler'}
imports = []
selected = []
for node in tree.body:
    if isinstance(node, ast.Import) and any(alias.name in {'errno', 'http.client', 'ipaddress', 're', 'socket', 'ssl'} for alias in node.names):
        imports.append(node)
    elif isinstance(node, ast.ImportFrom) and node.module in {'urllib.error', 'urllib.parse', 'urllib.request', 're'}:
        imports.append(node)
    elif isinstance(node, ast.FunctionDef) and node.name in functions:
        selected.append(node)
    elif isinstance(node, ast.ClassDef) and node.name in classes:
        selected.append(node)
module = ast.Module(body=imports + selected, type_ignores=[])
namespace = {}
exec(compile(module, sys.argv[1], 'exec'), namespace)
mode, url = sys.argv[2], sys.argv[3]
port = int(sys.argv[4])
proxy = sys.argv[5]
if proxy:
    import os
    os.environ['HTTPS_PROXY'] = proxy
    os.environ['https_proxy'] = proxy

private = [
    namespace['_is_public_redirect_target'](value) for value in (
        'https://[64:ff9b::127.0.0.1]/secret',
        'https://[64:ff9b::10.0.0.1]/secret',
        'https://[64:ff9b::169.254.169.254]/latest/meta-data/',
        'https://[::ffff:127.0.0.1]/secret',
        'http://224.0.0.1/secret',
        'http://239.255.255.250:1900/ssdp',
        'https://[ff02::1]/secret',
        'http://8.8.8.8:6379/secret',
        'http://user:pass@8.8.8.8/secret',
        'https://8.8.8.8/ok',
    )
]

class FakeTLSContext:
    def wrap_socket(self, sock, server_hostname=None):
        return sock

if mode in ('service', 'proxy', 'proxy-ipv6'):
    namespace['ssl'].create_default_context = lambda: FakeTLSContext()
if mode == 'service':
    namespace['_PinnedProxyHandler'].__init__ = lambda self: ProxyHandler.__init__(self, {})

if mode == 'service':
    base = url
    system_resolver = socket.getaddrinfo
    def rebind_system_dns(host, lookup_port=None, *args, **kwargs):
        if host == 'fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', lookup_port or 0))]
        return system_resolver(host, lookup_port, *args, **kwargs)
    socket.getaddrinfo = rebind_system_dns
    def public_resolver(host, lookup_port=None, *args, **kwargs):
        if host == 'fixture.test':
            return [
                (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('8.8.8.8', lookup_port or 0)),
                (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('1.1.1.1', lookup_port or 0)),
            ]
        return system_resolver(host, lookup_port, *args, **kwargs)
    connected = []
    original_create_connection = socket.create_connection
    def connect_to_checked_address(address, timeout=None, source_address=None):
        connected.append(address[0])
        if address[0] == '8.8.8.8':
            raise OSError('simulated first checked address unavailable')
        if address[0] != '1.1.1.1':
            raise OSError('unvalidated destination reached connector: ' + address[0])
        return original_create_connection(('127.0.0.1', port), timeout, source_address)
    socket.create_connection = connect_to_checked_address
    results = []
    for span in (None, [0, 3]):
        try:
            data = namespace['request'](base, 1024, span=span, resolver=public_resolver)
            results.append({'bytes': len(data)})
        except Exception as error:
            results.append({'error': type(error).__name__, 'message': str(error)})
    print(json.dumps({
        'private': private,
        'results': results,
        'connected': connected,
        'systemResolution': socket.getaddrinfo('fixture.test', port)[0][4][0],
    }))
elif mode == 'proxy':
    original_getaddrinfo = socket.getaddrinfo
    def fixture_dns(host, lookup_port=None, *args, **kwargs):
        if host == 'fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('203.0.113.9', lookup_port or 0))]
        if host == 'proxy.fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('203.0.113.10', lookup_port or 0))]
        return original_getaddrinfo(host, lookup_port, *args, **kwargs)
    socket.getaddrinfo = fixture_dns
    def public_resolver(host, lookup_port=None, *args, **kwargs):
        if host == 'fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('8.8.8.8', lookup_port or 0))]
        if host == 'proxy.fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', lookup_port or 0))]
        return original_getaddrinfo(host, lookup_port, *args, **kwargs)
    try:
        namespace['request']('https://fixture.test/sample', 1024, resolver=public_resolver)
        result = {'error': None}
    except Exception as error:
        result = {'error': type(error).__name__}
    print(json.dumps({
        'private': private,
        'result': result,
        'proxySystemResolution': socket.getaddrinfo('proxy.fixture.test', port)[0][4][0],
    }))
elif mode in ('proxy-ipv6', 'proxy-no-scheme'):
    original_getaddrinfo = socket.getaddrinfo
    def fixture_dns(host, lookup_port=None, *args, **kwargs):
        if host == 'fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('203.0.113.9', lookup_port or 0))]
        if host == 'proxy.fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('203.0.113.10', lookup_port or 0))]
        return original_getaddrinfo(host, lookup_port, *args, **kwargs)
    socket.getaddrinfo = fixture_dns
    def public_resolver(host, lookup_port=None, *args, **kwargs):
        if host == 'fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('8.8.8.8', lookup_port or 0))]
        if host == 'proxy.fixture.test':
            return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', lookup_port or 0))]
        return original_getaddrinfo(host, lookup_port, *args, **kwargs)
    try:
        data = namespace['request'](url, 1024, resolver=public_resolver)
        result = {'bytes': len(data)}
    except Exception as error:
        result = {'error': type(error).__name__, 'message': str(error)}
    print(json.dumps({
        'private': private,
        'result': result,
        'proxySystemResolution': socket.getaddrinfo('proxy.fixture.test', port)[0][4][0],
    }))
elif mode == 'first-hop':
    results = []
    for span in (None, [0, 3]):
        try:
            data = namespace['request'](url, 1024, span=span)
            results.append({'bytes': len(data)})
        except Exception as error:
            results.append({'error': type(error).__name__, 'message': str(error)})
    print(json.dumps({'private': private, 'results': results}))
`

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server.address().port))
  })
}

function close(server) {
  return new Promise(resolve => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

function runPython(mode, url, port, proxy = '') {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', harness, script, mode, url, String(port), proxy], {
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000)
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('close', (status, signal) => {
      clearTimeout(timer)
      resolve({ status, signal, stdout, stderr })
    })
  })
}

test('样张下载首次请求前也拒绝直接使用回环或内网地址', { timeout: 90000 }, async t => {
  let hits = 0
  const server = createHttpServer((request, response) => {
    hits++
    response.writeHead(200, { 'content-length': '7', connection: 'close' })
    response.end('fixture')
  })
  const port = await listen(server)
  t.after(() => close(server))

  const result = await runPython('first-hop', `http://127.0.0.1:${port}/secret`, port)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(hits, 0, '首跳目标不得收到请求')
  const parsed = JSON.parse(result.stdout)
  assert.deepEqual(parsed.results.map(row => row.error), ['URLError', 'URLError'])
  assert.match(parsed.results[0].message, /公网地址/)
  assert.match(parsed.results[1].message, /公网地址/)
})

test('样张 HTTPS 代理通过 CONNECT 连接到已校验并固定的目标 IP', { timeout: 90000 }, async t => {
  const tunnels = []
  const proxy = createTcpServer(socket => {
    let buffer = '', replied = false
    socket.setEncoding('latin1').on('data', chunk => {
      if (replied) return
      buffer += chunk
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      replied = true
      tunnels.push(buffer.slice(0, end).split('\r\n', 1)[0].split(' ')[1])
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      socket.end()
    })
  })
  const port = await listen(proxy)
  t.after(() => close(proxy))

  const result = await runPython('proxy', 'https://fixture.test/sample', 0, `http://proxy.fixture.test:${port}`)
  assert.equal(result.status, 0, JSON.stringify(result))
  assert.deepEqual(tunnels, ['8.8.8.8:443'])
  const parsed = JSON.parse(result.stdout)
  assert.ok(parsed.result.error)
  assert.equal(parsed.proxySystemResolution, '203.0.113.10', '系统解析指向另一地址，连接仍应使用已校验的代理 DNS 答案')
})

test('代理通过 HTTPS 下载 IPv6 目标时 CONNECT authority 保留完整地址和端口', { timeout: 90000 }, async t => {
  const requests = [], connectHeaders = []
  const proxy = createTcpServer(socket => {
    let phase = 'connect', buffer = ''
    socket.setEncoding('latin1').on('data', chunk => {
      buffer += chunk
      for (;;) {
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) return
        const headers = buffer.slice(0, end)
        buffer = buffer.slice(end + 4)
        requests.push(headers.split('\r\n', 1)[0])
        if (phase === 'connect') {
          connectHeaders.push(headers)
          phase = 'origin'
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        } else {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nfixture')
          return
        }
      }
    })
  })
  const port = await listen(proxy)
  t.after(() => close(proxy))

  const result = await runPython('proxy-ipv6', 'https://[2600:9000::abcd]/sample', 0, `http://proxy.fixture.test:${port}`)
  assert.equal(result.status, 0, JSON.stringify(result))
  assert.deepEqual(requests, ['CONNECT [2600:9000::abcd]:443 HTTP/1.1', 'GET /sample HTTP/1.1'])
  assert.match(connectHeaders[0], /\r\nHost: \[2600:9000::abcd\]:443$/i)
  assert.deepEqual(JSON.parse(result.stdout).result, { bytes: 7 })
})

test('没有协议头的 HTTPS_PROXY 按明文 HTTP CONNECT 使用', { timeout: 90000 }, async t => {
  const requests = []
  const proxy = createTcpServer(socket => {
    let buffer = ''
    socket.setEncoding('latin1').on('data', chunk => {
      buffer += chunk
      if (!buffer.startsWith('CONNECT ') && !'CONNECT '.startsWith(buffer)) {
        requests.push('non-http:' + buffer.charCodeAt(0).toString(16))
        socket.end()
        return
      }
      const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      requests.push(buffer.slice(0, end).split('\r\n', 1)[0])
      socket.end('HTTP/1.1 502 Test Proxy\r\nConnection: close\r\n\r\n')
    })
  })
  const port = await listen(proxy)
  t.after(() => close(proxy))

  const result = await runPython('proxy-no-scheme', 'https://fixture.test/sample', 0, `127.0.0.1:${port}`)
  assert.equal(result.status, 0, JSON.stringify(result))
  assert.deepEqual(requests, ['CONNECT 8.8.8.8:443 HTTP/1.1'])
})

test('首跳按已校验 DNS 地址连接；普通与 Range 请求都拒绝不安全重定向', { timeout: 90000 }, async t => {
  let privateHits = 0
  const requests = []
  const privateServer = createHttpServer((request, response) => {
    privateHits++
    response.writeHead(200, { connection: 'close' })
    response.end('synthetic private content')
  })
  const privatePort = await listen(privateServer)
  const redirectServer = createHttpServer((request, response) => {
    requests.push(request.headers.range ?? null)
    response.writeHead(302, {
      location: `http://127.0.0.1:${privatePort}/secret`,
      connection: 'close',
    })
    response.end()
  })
  const redirectPort = await listen(redirectServer)
  t.after(async () => Promise.all([close(redirectServer), close(privateServer)]))

  const result = await runPython('service', 'https://fixture.test/sample', redirectPort)
  assert.equal(result.status, 0, JSON.stringify(result))
  assert.equal(privateHits, 0, '302 的内网目标不得收到请求')
  assert.deepEqual(requests, [null, 'bytes=0-3'], result.stdout + result.stderr)
  const parsed = JSON.parse(result.stdout)
  assert.deepEqual(parsed.private.slice(0, 9), Array(9).fill(false))
  assert.equal(parsed.private[9], true, '标准 HTTPS 443 公网目标仍可用')
  assert.deepEqual(parsed.results.map(row => row.error), ['URLError', 'URLError'])
  assert.deepEqual(parsed.connected, ['8.8.8.8', '1.1.1.1', '8.8.8.8', '1.1.1.1'], '应按顺序重试已校验的 IP，且不重新解析目标主机')
  assert.equal(parsed.systemResolution, '127.0.0.1', '假系统 DNS 已在校验后重绑定到回环地址')
})
