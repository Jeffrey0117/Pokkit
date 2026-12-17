// Pro 會員的圖可以貼到別的網站;免費會員的不行 (跟以前一樣)。
// 貼到論壇的圖片網址就是分享連結 /f/ID:以前連 Pro 都會拿到 403 或「要登入才能下載」。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createRequire } from 'node:module'

process.env.POKKIT_LOG = 'silent'
const { createServer } = await import('../src/server.ts')
const { GB } = await import('../src/config.ts')
const sharp = createRequire(import.meta.url)('sharp')

const APP = 'pokkit-test'
const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
const FORUM = { referer: 'https://forum.example/thread/1', accept: 'image/avif,image/webp,*/*' }
const realFetch = globalThis.fetch
let app
let dataDir

function token(userId, email) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const data = `${b64({ alg: 'ES256', typ: 'JWT', kid: 'k1' })}.${b64({ sub: userId, email, app: APP, exp: Math.floor(Date.now() / 1000) + 3600 })}`
  const sig = crypto.sign('sha256', Buffer.from(data), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' })
  return `${data}.${sig.toString('base64url')}`
}
const PRO = token('usr_pro', 'pro@example.com')
const FREE = token('usr_free', 'free@example.com')

before(async () => {
  // PayGate 的回答:只有 pro@example.com 有訂閱
  globalThis.fetch = async (url) => new Response(JSON.stringify({ active: String(url).includes('pro%40example.com') }), { status: 200 })
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pk-embed-'))
  app = await createServer({
    port: 0, host: '127.0.0.1', dataDir, apiKey: 'admin-key', maxFileSize: 50 * 1024 * 1024,
    publicUrl: 'https://main.example', publicHosts: [], premiumUserIds: [], adminUsers: [], letmeuseAppId: APP,
    globalCapacityBytes: 500 * GB, getJwtKey: () => keys.publicKey,
  })
  await app.ready()
})

after(async () => {
  globalThis.fetch = realFetch
  if (app) await app.close()
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* Windows may still hold the database */ }
})

const get = (url, headers = {}) => app.inject({ method: 'GET', url, headers })
const picture = () => sharp({ create: { width: 60, height: 40, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 60 } } }).jpeg().toBuffer()

async function upload(headers, content, { name = 'p.jpg', mime = 'image/jpeg', fields = {} } = {}) {
  const extra = Object.entries(fields).map(([k, v]) => `--x\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('')
  const head = `${extra}--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`
  const res = await app.inject({
    method: 'POST',
    url: '/upload',
    payload: Buffer.concat([Buffer.from(head), content, Buffer.from('\r\n--x--\r\n')]),
    headers: { 'content-type': 'multipart/form-data; boundary=x', ...headers },
  })
  assert.equal(res.statusCode, 200, res.body)
  return res.json()
}

async function photo(auth) {
  const headers = { authorization: `Bearer ${auth}` }
  const { id } = await upload(headers, await picture())
  for (let i = 0; i < 60; i += 1) {
    if ((await get(`/api/photos/${id}/status`, headers)).json().status !== 'processing') return id
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('photo was never processed')
}

test("a Pro member's picture shows on another site, by its short link and by its address", async () => {
  const id = await photo(PRO)
  const short = await get(`/f/${id}`, FORUM)
  assert.equal(short.statusCode, 200, short.body.slice(0, 200))
  assert.match(short.headers['content-type'], /^image\//)
  assert.equal((await get(`/photos/${id}/photo.webp`, FORUM)).statusCode, 200)
})

test("a free member's picture still does not", async () => {
  const id = await photo(FREE)
  assert.equal((await get(`/f/${id}`, FORUM)).statusCode, 403)
  assert.equal((await get(`/photos/${id}/photo.webp`, FORUM)).statusCode, 403)
})

test('Pro opens pictures, not downloads: a zip and ?dl=1 still need a login', async () => {
  const { id } = await upload({ authorization: `Bearer ${PRO}` }, Buffer.from('zip'), { name: 'a.zip', mime: 'application/zip' })
  assert.notEqual((await get(`/f/${id}`, FORUM)).statusCode, 200)
  const pic = await photo(PRO)
  assert.equal((await get(`/f/${pic}?dl=1`, { accept: '*/*' })).statusCode, 401)
})

test('a project can keep a picture exactly as sent, with no expiry', async () => {
  const { key } = (await app.inject({ method: 'POST', url: '/api/admin/accounts', payload: { name: 'image host' }, headers: { authorization: 'Bearer admin-key' } })).json()
  const bytes = await picture()
  const body = await upload({ 'x-pokkit-key': key }, bytes, { fields: { as_file: '1' } })
  assert.equal(body.expires_at, null)
  const back = await get(`/files/${body.id}/p.jpg`, FORUM)
  assert.equal(back.statusCode, 200)
  assert.ok(back.rawPayload.equals(bytes), 'the same bytes come back')

  const again = await upload({ 'x-pokkit-key': key }, bytes, { fields: { as_file: '1' } })
  assert.notEqual(again.id, body.id, 'each upload has its own copy, so deleting one leaves the other')
})

test("a Pro member's GIF shows on another site, and being looked at there is not a download", async () => {
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const auth = { authorization: `Bearer ${PRO}` }
  const { id } = await upload(auth, gif, { name: 'demo.gif', mime: 'image/gif' })
  const shown = await get(`/f/${id}`, FORUM)
  assert.equal(shown.statusCode, 200, shown.body.slice(0, 200))
  assert.ok(shown.rawPayload.equals(gif))
  const listed = (await get('/files?limit=50', { ...auth, accept: 'application/json' })).json()
  const mine = (listed.files ?? listed).find((f) => f.id === id)
  assert.equal(mine.download_count ?? mine.downloads, 0)
})
