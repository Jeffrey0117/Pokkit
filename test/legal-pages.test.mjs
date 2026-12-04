// 服務條款 / 隱私權 / 退款政策:金流審核要看得到,而且每頁頁尾都要連得到。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

process.env.POKKIT_LOG = 'silent'
const { createServer } = await import('../src/server.ts')

let app

before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-legal-'))
  app = await createServer({
    port: 0, host: '127.0.0.1', dataDir, apiKey: 'k', maxFileSize: 1024 * 1024,
    publicUrl: '', premiumUserIds: [], adminUsers: [], letmeuseAppSecret: '', letmeuseAppId: '',
  })
  await app.ready()
})

after(async () => { if (app) await app.close() })

for (const [route, heading] of [['/terms', '服務條款'], ['/privacy', '隱私權政策'], ['/refund', '退款政策']]) {
  test(`${route} is its own page, readable without the app`, async () => {
    const res = await app.inject({ method: 'GET', url: route, headers: { accept: 'text/html' } })
    assert.equal(res.statusCode, 200)
    assert.match(res.headers['content-type'], /text\/html/)
    assert.match(res.body, new RegExp(`<h1>${heading}</h1>`))
    assert.match(res.body, /jeffby8@gmail\.com/)
    assert.match(res.body, /0981-733-407/)
    // 樣式直接嵌進頁面,不會被一年的靜態快取卡住舊版
    assert.match(res.body, /<style>/)
    assert.doesNotMatch(res.body, /href="\/legal\/legal\.css"/)
  })
}

test('the refund page states the current Pro price', async () => {
  const { PRO_PRICE_NTD } = await import('../src/config.ts')
  const res = await app.inject({ method: 'GET', url: '/refund', headers: { accept: 'text/html' } })
  assert.match(res.body, new RegExp(`NT\\$${PRO_PRICE_NTD}`))
})

test('the home page footer has support contact and the three policy links', async () => {
  const res = await app.inject({ method: 'GET', url: '/', headers: { accept: 'text/html' } })
  const footer = res.body.match(/<footer class="site-footer"[\s\S]*?<\/footer>/)
  assert.ok(footer, 'home page has a site footer')
  for (const s of ['href="/terms"', 'href="/privacy"', 'href="/refund"', 'jeffby8@gmail.com', '0981-733-407', '服務時間']) {
    assert.ok(footer[0].includes(s), `footer contains ${s}`)
  }
})
