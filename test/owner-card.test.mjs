// 站長卡(brand-footer-kit):首頁頁尾要有,而且是伺服器端寫進 HTML 的(爬蟲看得到)。
// 清單網址連不到時,用內建的那份,頁面照樣有卡。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

process.env.POKKIT_LOG = 'silent'
process.env.POKKIT_BRAND_URL = 'http://127.0.0.1:9/brand.json' // 連不到 → 用內建清單
const { createServer } = await import('../src/server.ts')

let app

before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-owner-'))
  app = await createServer({
    port: 0, host: '127.0.0.1', dataDir, apiKey: 'k', maxFileSize: 1024 * 1024,
    publicUrl: '', premiumUserIds: [], adminUsers: [], letmeuseAppSecret: '', letmeuseAppId: 'app_test', // 代管版(自架版不掛卡)
  })
  await app.ready()
})

after(async () => { if (app) await app.close() })

test('the home page footer carries the owner card in the HTML itself', async () => {
  const res = await app.inject({ method: 'GET', url: '/', headers: { accept: 'text/html' } })
  const footer = res.body.match(/<footer class="site-footer"[\s\S]*?<\/footer>/)
  assert.ok(footer, 'has the site footer')
  assert.match(footer[0], /<aside class="bfk-owner"/)
  assert.match(footer[0], /切版職人/)
  assert.match(footer[0], /href="https:\/\/pipee\.tw\/"/)
  // 本站自己那行不放
  assert.doesNotMatch(footer[0], /class="bfk-owner"[\s\S]*href="https:\/\/pokkit\.pipee\.tw\//)
  assert.doesNotMatch(res.body, /<!--owner-card-->/)
})
