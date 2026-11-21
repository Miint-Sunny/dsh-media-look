import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyPage, detectAccessBarrier } from '../../lib/look/web/extract.js'
const short={title:'阅读',text:'请订阅后继续阅读',chars:9}
test('付费墙提示和结构化受限标记不会被当作可用正文',()=>{
  for(const html of ['<html><body><div class="paywall">请订阅后继续阅读</div></body></html>','<html><head><meta itemprop="isAccessibleForFree" content="false"></head><body>文章</body></html>']){
    assert.equal(classifyPage({status:200,html,page:short,minTextChars:200}).reason,'paywall')
    assert.equal(detectAccessBarrier(html,200),'paywall')
  }
})
test('错误响应中的登录和验证标记仍阻止外发存档',()=>{
  assert.equal(detectAccessBarrier('<html><body><input type="password"></body></html>',200),'login')
  assert.equal(detectAccessBarrier('<html><body><div id="cf-chl-widget">verify</div></body></html>',200),'challenge')
})
test('正常长文章讨论付费墙与隐藏的登录框不误判为限制',()=>{
  const html='<html><body><article id="paywall-guide">'+ '本文讨论付费墙的设计思路。'.repeat(50)+'</article><input hidden type="password"></body></html>'
  assert.equal(detectAccessBarrier(html,200),undefined)
  assert.equal(detectAccessBarrier('upstream unavailable',200),undefined)
})
