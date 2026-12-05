import { clientAddress } from './guest-limit.js'
import { API_LIMIT, isAppShellOrAsset } from './rate-limits.js'
import { join } from 'node:path'
import { getJwksStats } from './jwks-cache.js'
import { isSelfHosted, toSelfHostedHtml } from './self-host.js'
import { readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { execSync } from 'node:child_process'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import cors from '@fastify/cors'
import staticPlugin from '@fastify/static'
import rateLimit from '@fastify/rate-limit'
import cookie from '@fastify/cookie'
import formbody from '@fastify/formbody'
import type { PokkitConfig } from './config.js'
import { Storage } from './storage.js'
import { uploadRoute } from './routes/upload.js'
import { filesRoute } from './routes/files.js'
import { statusRoute } from './routes/status.js'
import { billingRoute } from './routes/billing.js'
import { eventsRoute } from './routes/events.js'
import { trashRoute } from './routes/trash.js'
import { photosRoute } from './routes/photos.js'
import { adminRoute } from './routes/admin.js'
import { moderationRoute } from './routes/moderation.js'
import { chunkedUploadRoute } from './routes/chunked-upload.js'
import { startOwnerCard } from './owner-card.js'
import { initPhotoWorker, shutdownWorker } from './photo-worker.js'
import { initVideoWorker, shutdownVideoWorker } from './video-worker.js'

function fileHash(filePath: string): string {
  return createHash('md5').update(readFileSync(filePath)).digest('hex').substring(0, 8)
}

export async function createServer(config: PokkitConfig) {
  // Quiet request logging when POKKIT_LOG=silent (tests) — prod stays verbose.
  const app = Fastify({ logger: process.env.POKKIT_LOG !== 'silent' })

  // gzip/brotli for text responses (JSON API, JS, CSS, HTML). Already-compressed
  // media (webp thumbnails, mp4 video) is flagged non-compressible in mime-db and
  // skipped automatically, so this never wastes CPU re-compressing binaries.
  // Loaded optionally so a missing/failed install never blocks server startup
  // (the deploy host can have a stale node_modules without @fastify/compress).
  try {
    const compress = (await import('@fastify/compress')).default
    await app.register(compress, { global: true, threshold: 1024 })
  } catch {
    app.log.warn('@fastify/compress unavailable — responses will not be compressed')
  }
  await app.register(multipart, { limits: { fileSize: config.maxFileSize } })
  await app.register(cors, { origin: true })
  await app.register(cookie)
  await app.register(formbody)
  // 沒有 keyGenerator 的話,所有人都從 tunnel 進來,會共用同一個額度
  // 三種額度的分法見 rate-limits.ts。這裡是 API 的;頁面殼與靜態檔不計入,
  // 媒體路由在各自的宣告上帶 MEDIA_ROUTE。
  await app.register(rateLimit, {
    ...API_LIMIT,
    keyGenerator: (request) => clientAddress(request),
    allowList: (request) => isAppShellOrAsset(request),
  })

  const storage = new Storage(config.dataDir)
  await storage.init()

  // Init processing workers
  initPhotoWorker(config.dataDir)
  await initVideoWorker(config.dataDir)

  // ── Auto cache-bust for index.html ──
  // Rebuild the HTML (and the ?v= asset hashes) only when one of the source
  // files actually changes on disk, keyed on mtime. Production stays fast (no
  // work unless a deploy touches the files) while local front-end edits show up
  // on a plain browser refresh — no server restart needed. The HTML itself is
  // sent no-store so the browser always receives the current asset hashes.
  const publicDir = join(import.meta.dirname, '..', 'public')
  const indexPath = join(publicDir, 'index.html')
  const cssPath = join(publicDir, 'style.css')
  const jsPath = join(publicDir, 'app.js')
  const i18nPath = join(publicDir, 'i18n.js')
  const chunkClientPath = join(publicDir, 'vendor', 'chunked-upload-client.mjs')

  let cachedHtml = ''
  let cachedSig = ''

  // 站長卡每 10 分鐘在背景更新,送出頁面時才塞進去(buildIndexHtml 的快取不用跟著失效)
  const ownerCard = startOwnerCard()
  app.addHook('onClose', async () => ownerCard.stop())
  // 自架的 Pokkit 是別人的站:不掛作者的作品 Dock(也就不會去載入作者主機的圖示)
  const pageHtml = () => buildIndexHtml().replace('<!--owner-card-->', isSelfHosted(config) ? '' : ownerCard.html())

  function buildIndexHtml(): string {
    const sig = [indexPath, cssPath, jsPath, i18nPath, chunkClientPath].map((p) => statSync(p).mtimeMs).join(':')
    if (sig !== cachedSig) {
      const built = readFileSync(indexPath, 'utf-8')
        .replace('__CSS_HASH__', fileHash(cssPath))
        .replace('__JS_HASH__', fileHash(jsPath))
        .replace('__I18N_HASH__', fileHash(i18nPath))
        .replace('__CHUNK_HASH__', fileHash(chunkClientPath))
      cachedHtml = isSelfHosted(config) ? toSelfHostedHtml(built) : built
      cachedSig = sig
    }
    return cachedHtml
  }

  // Serve the SPA shell (used for / and all client-routed pages).
  function serveApp(reply: import('fastify').FastifyReply) {
    return reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(pageHtml())
  }

  app.get('/', async (_request, reply) => {
    return reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(pageHtml())
  })

  // 服務條款 / 隱私權 / 退款政策:獨立的純 HTML 頁(金流審核看得到,不用跑 app)。
  // 樣式直接嵌進頁面:public/ 底下的靜態檔會被快取一年,改了 css 會看不到。
  const legalDir = join(publicDir, 'legal')
  const legalCss = readFileSync(join(legalDir, 'legal.css'), 'utf-8')
  for (const page of ['terms', 'privacy', 'refund']) {
    app.get(`/${page}`, async (_request, reply) => {
      const html = readFileSync(join(legalDir, `${page}.html`), 'utf-8')
        .replace('<link rel="stylesheet" href="/legal/legal.css">', `<style>${legalCss}</style>`)
      return reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Cache-Control', 'public, max-age=300')
        .send(html)
    })
  }

  // Which commit is actually running — read once at boot. Lets you instantly
  // confirm what's live (`curl /api/version`) instead of probing routes to guess.
  let buildCommit = 'unknown'
  try {
    buildCommit = execSync('git rev-parse --short HEAD', {
      cwd: join(import.meta.dirname, '..'),
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim()
  } catch {
    /* not a git checkout — leave 'unknown' */
  }
  const startedAt = new Date().toISOString()

  // API routes
  // 健檢。刻意一律回 200: JWKS 抓不到時重啟本服務救不了(問題在上游), 而
  // cloudpipe 的 watchdog 探的就是這支 → 回 5xx 只會換來無用的重啟迴圈。
  // 但依賴的狀態一定要露出來, 否則就是 areyoubot 那種「全部 401 卻一片綠燈」。
  //
  // ⚠️ 公開版只給最小狀態。完整 stats() 會洩漏內部 JWKS 網址, 而 lastMissKid 是
  // 「呼叫端送來的 kid」—— 原樣回去等於反射式資訊外洩(我在 selfize 犯過)。
  app.get('/api/health', async () => {
    const jwks = getJwksStats()
    return { ok: true, jwks: { ok: jwks.keys > 0, keys: jwks.keys, degraded: jwks.stale } }
  })
  app.get('/api/version', async () => ({ commit: buildCommit, startedAt, pid: process.pid }))
  // AVIF 閒時歸檔 sweeper:手動觸發一輪(admin 限定,驗證/營運用)
  app.post('/api/admin/avif-sweep', async (request, reply) => {
    const { requireAuth } = await import('./auth.js')
    const { sweepOnce, getSweeperState } = await import('./avif-sweeper.js')
    const user = requireAuth(request, reply, config, storage)
    if (!user) return
    if (!user.isAdmin) return reply.status(403).send({ error: 'Admin only' })
    const result = await sweepOnce(storage, config.dataDir)
    return { result, state: getSweeperState() }
  })

  // LAN 直傳模式:回報本機私網 IP,公網頁的「LAN 高速模式」按鈕用它組家用網址。
  // 在家上傳每張照片都得出門到 CF 再繞回家(實測 341MB:公網 173s vs LAN 3s),
  // 同一 WiFi 直連可拿回整段頻寬。只回給管理員:這是站長自己在家用的捷徑,
  // 主機的內網位址不該給一般會員 (他們也連不到)。
  app.get('/api/lan-info', async (request, reply) => {
    const { requireAdmin } = await import('./auth.js')
    const user = requireAdmin(request, reply, config, storage)
    if (!user) return
    let ip: string | null = null
    for (const list of Object.values(networkInterfaces())) {
      for (const n of list ?? []) {
        if (n.family === 'IPv4' && !n.internal && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address)) { ip = n.address; break }
      }
      if (ip) break
    }
    return { ip, port: config.port }
  })
  uploadRoute(app, storage, config)
  chunkedUploadRoute(app, storage, config)
  filesRoute(app, storage, config, serveApp)
  statusRoute(app, storage, config)
  billingRoute(app, storage, config)
  eventsRoute(app, storage, config)
  trashRoute(app, storage, config)
  photosRoute(app, storage, config)
  adminRoute(app, storage, config)
  moderationRoute(app, storage, config)

  // AVIF 閒時歸檔 sweeper(閒 10 分鐘 + 無 processing 才動工,一次一張,子程序編碼)
  {
    const { startAvifSweeper, stopAvifSweeper } = await import('./avif-sweeper.js')
    startAvifSweeper(storage, config.dataDir)
    app.addHook('onClose', async () => stopAvifSweeper())
  }

  // Upload-triggered photo sorting (off unless POKKIT_AUTOSORT_CMD is set)
  {
    const { startAutosort } = await import('./autosort.js')
    const endAutosort = startAutosort((id) => (storage.findAny(id) as { user_id?: string | null } | undefined)?.user_id)
    if (endAutosort) app.addHook('onClose', async () => endAutosort())
  }

  // SPA fallback: client-routed pages (/folders, /photos, /videos, /account, …)
  // aren't real routes — when a browser navigates straight to one, serve the app
  // shell so client-side routing can render it. Only for GET html navigations;
  // API/XHR/asset 404s still return JSON.
  app.setNotFoundHandler((request, reply) => {
    if (request.method === 'GET' && (request.headers.accept || '').includes('text/html')) {
      return serveApp(reply)
    }
    return reply.status(404).send({ error: 'Not found' })
  })

  // Expired-file sweep: delete shares past their expiry so they stop being
  // served and stop occupying disk/quota. Runs shortly after boot, then every 5 minutes.
  // .unref() so it never keeps the process alive on shutdown.
  // 分批刪、每批之間讓出 event loop:一次清幾萬個檔案也不會讓其他請求卡住
  const SWEEP_BATCH = 100
  const SWEEP_MAX_ROUNDS = 50
  let sweeping = false
  const drain = async (step: () => number): Promise<number> => {
    let total = 0
    for (let round = 0; round < SWEEP_MAX_ROUNDS; round += 1) {
      const n = step()
      total += n
      if (n < SWEEP_BATCH) break
      await new Promise((resolve) => setImmediate(resolve))
    }
    return total
  }
  const runSweep = async () => {
    if (sweeping) return
    sweeping = true
    try {
      const n = await drain(() => storage.sweepExpired(Date.now(), SWEEP_BATCH))
      if (n > 0) console.log(`[Pokkit] Swept ${n} expired file(s)`)
      const p = await drain(() => storage.purgeOldTrash(SWEEP_BATCH))
      storage.pruneGuestUploads()
      storage.moderation.pruneGuestFiles()
      if (p > 0) console.log(`[Pokkit] Purged ${p} trashed file(s) past 30 days`)
    } catch (err) {
      console.error('[Pokkit] Expired sweep failed:', err)
    } finally {
      sweeping = false
    }
  }
  const bootSweep = setTimeout(runSweep, 60_000)
  bootSweep.unref?.()
  // 訪客可選 1 小時,掃描要夠勤,檔案才會真的準時消失
  const sweepTimer = setInterval(runSweep, 5 * 60 * 1000)
  sweepTimer.unref?.()

  // Graceful shutdown: stop the sweep, terminate workers, close the DB
  app.addHook('onClose', async () => {
    clearTimeout(bootSweep)
    clearInterval(sweepTimer)
    await shutdownWorker()
    await shutdownVideoWorker()
    storage.close()
  })

  // Static frontend (fallback, index: false so our route handles /).
  // Every linked asset is hash-busted (?v=…), and index.html is served no-store
  // by our own "/" route, so a long immutable cache is safe here and lets CF +
  // the browser skip re-fetching app.js/style.css/i18n.js over the home uplink.
  await app.register(staticPlugin, {
    root: publicDir,
    prefix: '/',
    index: false,
    cacheControl: true,
    maxAge: 31536000000,
    immutable: true,
  })

  return app
}
