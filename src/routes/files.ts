import { isSelfHosted, toSelfHostedSharePage } from '../self-host.js'
import { isHotlinked } from '../hotlink.js'
import { mayEmbed } from '../embed.js'
import { issueTicket, verifyTicket } from '../download-ticket.js'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { librarySelector } from '../auth.js'
import { publicBaseUrl } from '../public-url.js'
import { createReadStream, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import type { Storage, FileEntry } from '../storage.js'
import type { PokkitConfig } from '../config.js'
import { requireAuth, canAccessEntry } from '../auth.js'
import { sharePreviewTags } from '../share-meta.js'
import { renderMissingPage } from '../share-notice.js'
import { MEDIA_ROUTE } from '../rate-limits.js'

// 🔒 Types safe to render inline on our own origin. Everything else (HTML, SVG,
// scripts, unknown) is served as an attachment so uploads can't run scripts in
// the pokkit origin. Keep this list inert-only — no text/html, no image/svg+xml.
const INLINE_SAFE_TYPES = new Set([
  'image/webp', 'image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/avif',
  'video/mp4', 'video/webm', 'video/ogg',
  'audio/mpeg', 'audio/mp4', 'audio/webm', 'audio/ogg', 'audio/wav',
  'application/pdf', 'text/plain',
])

// Cache-bust: compute hash at startup so download.css changes are picked up on restart
const cssHash = createHash('md5')
  .update(readFileSync(join(import.meta.dirname, '../../public/download.css')))
  .digest('hex')
  .substring(0, 8)

// Only allow host-local requests (server machine itself) for filesystem reveal.
// Behind a reverse proxy the client IP is the proxy, so these endpoints stay
// invisible/forbidden to remote users — they're for when you're on the host.
function isLocalRequest(request: FastifyRequest): boolean {
  const ip = request.ip || ''
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

function escapeHtml(text: string): string {
  const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }
  return text.replace(/[&<>"']/g, (c) => map[c])
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i]
}

function formatDate(ts: number): string {
  const d = new Date(ts)
  const p = (n: number) => n < 10 ? '0' + n : '' + n
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function timeRemaining(expiresAt: number): string {
  const diff = expiresAt - Date.now()
  if (diff <= 0) return 'Expired'
  const hours = Math.floor(diff / (1000 * 60 * 60))
  const days = Math.floor(hours / 24)
  if (days > 0) return `${days}d ${hours % 24}h remaining`
  if (hours > 0) return `${hours}h remaining`
  const mins = Math.floor(diff / (1000 * 60))
  return `${mins}m remaining`
}

// 解鎖憑證:用密碼雜湊當金鑰簽檔案 ID。外人算不出來,換密碼後舊憑證自動失效。
function passCookieValue(entry: FileEntry): string {
  return createHmac('sha256', String(entry.password_hash)).update(entry.id).digest('base64url')
}

function hasValidPassCookie(request: FastifyRequest, entry: FileEntry): boolean {
  const cookies = (request as FastifyRequest & { cookies?: Record<string, string> }).cookies || {}
  const given = Buffer.from(String(cookies[`pokkit_pass_${entry.id}`] ?? ''))
  const expected = Buffer.from(passCookieValue(entry))
  return given.length === expected.length && timingSafeEqual(given, expected)
}

function renderDownloadPage(entry: FileEntry, baseUrl: string, error?: string): string {
  const isImage = entry.mime.startsWith('image/')
  const isVideo = entry.mime.startsWith('video/')
  const isAudio = entry.mime.startsWith('audio/')
  const isExpired = entry.expires_at ? Date.now() > entry.expires_at : false
  const hasPassword = !!entry.password_hash
  // 預覽網址不帶檔名,分享頁上看不到原始檔名
  const previewUrl = `/files/${entry.id}/preview`

  const expiryInfo = entry.expires_at
    ? `<span class="meta-badge ${isExpired ? 'expired' : ''}">${isExpired ? 'Expired' : timeRemaining(entry.expires_at)}</span>`
    : ''

  const previewBlock = isExpired ? '' : !hasPassword ? (
    isImage ? `<div class="preview"><img src="${previewUrl}" alt="" loading="lazy"></div>` :
    isVideo ? `<div class="preview"><video src="${previewUrl}" controls preload="metadata"></video></div>` :
    isAudio ? `<div class="preview"><audio src="${previewUrl}" controls preload="metadata"></audio></div>` :
    ''
  ) : ''

  const errorBlock = error
    ? `<div class="error-msg">${escapeHtml(error)}</div>`
    : ''

  const actionBlock = isExpired
    ? '<div class="expired-msg" data-zh="這個連結已經過期了">This link has expired.</div>'
    : hasPassword
    ? `<form method="POST" action="/f/${entry.id}/verify" class="password-form">
        ${errorBlock}
        <input type="password" name="password" placeholder="Enter password" class="password-input" data-zh-ph="輸入密碼" autofocus required>
        <button type="submit" class="btn btn-primary btn-large" data-zh="解鎖">Unlock</button>
      </form>`
    : `<button type="button" id="downloadBtn" class="btn btn-primary btn-large is-locked" data-id="${entry.id}"><svg class="lock-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg><span data-zh="下載">Download</span></button>`

  const countdownScript = entry.expires_at && !isExpired
    ? `<script>
(function(){
  var exp = ${entry.expires_at};
  var el = document.getElementById('countdown');
  if (!el) return;
  function tick() {
    var d = exp - Date.now();
    if (d <= 0) { el.textContent = 'Expired'; location.reload(); return; }
    var s = Math.floor(d/1000), m = Math.floor(s/60), h = Math.floor(m/60), dy = Math.floor(h/24);
    s %= 60; m %= 60; h %= 24;
    var t = '';
    if (dy > 0) t += dy + 'd ';
    if (h > 0) t += h + 'h ';
    t += m + 'm ' + s + 's';
    el.textContent = t;
    setTimeout(tick, 1000);
  }
  tick();
})();
</script>`
    : ''

  const countdownBlock = entry.expires_at && !isExpired
    ? `<div class="countdown-bar">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        <span><span data-zh="剩餘">Expires in</span> <strong id="countdown">${timeRemaining(entry.expires_at)}</strong></span>
      </div>`
    : ''

  return `<!DOCTYPE html>
<html lang="zh-TW">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pokkit | 隨手一丟就分享</title>
  <meta property="og:title" content="Pokkit | 隨手一丟就分享">
  <meta property="og:description" content="${formatBytes(entry.size)} · ${escapeHtml(entry.mime)}${entry.expires_at && !isExpired ? ' · Limited time' : ''}">
  <meta property="og:site_name" content="Pokkit">
  ${sharePreviewTags(entry, baseUrl)}
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700;800;900&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/download.css?v=${cssHash}">
</head>
<body>
  <div class="container">
    <nav class="nav">
      <a href="/" class="nav-logo">Pokkit<span class="brand-zh" data-zh="帕奇縮縮"></span></a>
    </nav>
    ${countdownBlock}
    <main class="download-card">
      ${previewBlock}
      <div class="file-details">
        <div class="file-meta-row">
          <span class="meta-badge">${formatBytes(entry.size)}</span>
          <span class="meta-badge">${escapeHtml(entry.mime)}</span>
          <span class="meta-badge">${formatDate(entry.uploaded_at)}</span>
          ${entry.download_count > 0 ? `<span class="meta-badge">${entry.download_count} downloads</span>` : ''}
          ${hasPassword ? '<span class="meta-badge locked">Password protected</span>' : ''}
        </div>
      </div>
      <div class="action-area">
        ${actionBlock}
      </div>
    </main>
    <div class="login-gate" id="loginGate" role="dialog" aria-modal="true" aria-labelledby="loginGateTitle" hidden>
      <div class="login-gate-card">
        <h2 class="login-gate-title" id="loginGateTitle" data-zh="要登入才能下載喔">Log in to download</h2>
        <p class="login-gate-text" data-zh="免費註冊,馬上就能下載。">Sign up free and download right away.</p>
        <button type="button" class="btn btn-primary btn-large" id="gateRegister" data-zh="免費註冊">Sign up free</button>
        <button type="button" class="btn btn-large login-gate-login" id="gateLogin" data-zh="我有帳號,登入">I have an account</button>
        <button type="button" class="login-gate-close" id="gateClose" data-zh="先不用">Not now</button>
      </div>
    </div>
    <footer class="footer">
      <a class="footer-brand" href="/" data-zh="Pokkit 隨手一丟就分享">Pokkit: drop it, share it</a>
    </footer>
  </div>
  <script src="https://letmeuse.isnowfriend.com/letmeuse.js" data-app-id="app_5qXx5Wtv" data-accent="#18181b" data-locale="zh" data-mode="modal"></script>
  <script>
(function(){
  var langs = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ''];
  var zh = false;
  for (var i = 0; i < langs.length; i++) if (/^zh\\b/i.test(langs[i])) zh = true;
  if (zh) {
    document.querySelectorAll('[data-zh]').forEach(function (el) { el.textContent = el.getAttribute('data-zh'); });
    document.querySelectorAll('[data-zh-ph]').forEach(function (el) { el.placeholder = el.getAttribute('data-zh-ph'); });
  }
  var btn = document.getElementById('downloadBtn');
  if (!btn) return;
  var gate = document.getElementById('loginGate');
  var pending = false;
  function sdk() { return window.letmeuse; }
  function signedIn() { return sdk() && sdk().user; }
  function download() {
    fetch('/api/files/' + encodeURIComponent(btn.getAttribute('data-id')) + '/download-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sdk().getToken() },
      body: '{}'
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.url) location.href = d.url;
    }).catch(function () {});
  }
  function setLocked(locked) { btn.classList.toggle('is-locked', locked); }
  function closeGate() { gate.hidden = true; }
  function openWith(method) {
    if (!sdk()) return;
    pending = true;
    closeGate();
    sdk()[method]();
  }
  btn.addEventListener('click', function () {
    if (window.POKKIT_SELFHOST) { location.href = '/f/' + encodeURIComponent(btn.getAttribute('data-id')) + '?dl=1'; return; }
    if (signedIn()) { download(); return; }
    gate.hidden = false;
  });
  document.getElementById('gateRegister').addEventListener('click', function () { openWith('register'); });
  document.getElementById('gateLogin').addEventListener('click', function () { openWith('login'); });
  document.getElementById('gateClose').addEventListener('click', closeGate);
  gate.addEventListener('click', function (e) { if (e.target === gate) closeGate(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeGate(); });
  var tries = 0;
  (function subscribe() {
    if (sdk() && sdk().onAuthChange) {
      setLocked(!signedIn());
      sdk().onAuthChange(function (user) {
        setLocked(!user);
        if (user && pending) { pending = false; download(); }
      });
    } else if (tries++ < 50) {
      setTimeout(subscribe, 100);
    }
  })();
})();
</script>
  ${countdownScript}
</body>
</html>`
}

function isInlineSafe(entry: FileEntry): boolean {
  const baseMime = (entry.mime || 'application/octet-stream').toLowerCase().split(';')[0].trim()
  return INLINE_SAFE_TYPES.has(baseMime)
}

async function serveFile(
  request: FastifyRequest,
  reply: FastifyReply,
  entry: FileEntry,
  storage: Storage,
  opts?: { incrementDownloads?: boolean; forceDownload?: boolean },
) {
  const filePath = storage.getPath(entry.id)
  if (!filePath) return reply.status(404).send({ error: 'File not found on disk' })

  // 🔒 Only ever render a small allow-list of inert types inline on our own
  // origin. Anything else (esp. text/html, image/svg+xml) is forced to download
  // so uploaded content can't run scripts in the pokkit origin (stored XSS).
  const baseMime = (entry.mime || 'application/octet-stream').toLowerCase().split(';')[0].trim()
  const inlineSafe = INLINE_SAFE_TYPES.has(baseMime)
  const disposition = opts?.forceDownload || !inlineSafe ? 'attachment' : 'inline'

  // Cache policy: content is immutable (content-addressed), so a normal file can
  // be edge/browser-cached forever — turns Cloudflare into a CDN for the media.
  // Password-protected files are never cached; expiring files cache only until
  // they expire.
  const projectOwned = !!(entry as { user_id?: string | null }).user_id && storage.moderation.isProjectAccount(String((entry as { user_id?: string | null }).user_id))
  let cacheControl = projectOwned ? 'public, max-age=31536000, immutable' : 'private, max-age=86400'
  const etag = entry.hash ? `"${entry.hash}"` : undefined
  if (entry.password_hash) {
    cacheControl = 'private, no-store'
  } else if (entry.expires_at) {
    const secs = Math.max(0, Math.floor((entry.expires_at - Date.now()) / 1000))
    cacheControl = `private, max-age=${secs}`
  }

  // Cheap conditional GET: matching ETag ⇒ 304, no body over the home uplink.
  if (etag && request.headers['if-none-match'] === etag && !entry.password_hash) {
    return reply
      .status(304)
      .header('ETag', etag)
      .header('Cache-Control', cacheControl)
      .header('X-Content-Type-Options', 'nosniff')
      .send()
  }

  if (opts?.incrementDownloads) {
    storage.incrementDownloads(entry.id)
  }

  const total = entry.size
  const rangeHeader = request.headers.range

  const commonHeaders = (r: typeof reply) => {
    r.header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', cacheControl)
      .header('Accept-Ranges', 'bytes')
      .header('Content-Disposition', `${disposition}; filename="${encodeURIComponent(entry.filename)}"`)
    if (etag) r.header('ETag', etag)
    return r
  }

  if (rangeHeader) {
    const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader)
    if (!match) {
      return reply.status(416)
        .header('Content-Range', `bytes */${total}`)
        .send({ error: 'Invalid range' })
    }

    const start = match[1] ? parseInt(match[1], 10) : 0
    const end = match[2] ? parseInt(match[2], 10) : total - 1

    if (start >= total || end >= total || start > end) {
      return reply.status(416)
        .header('Content-Range', `bytes */${total}`)
        .send({ error: 'Range not satisfiable' })
    }

    const chunkSize = end - start + 1
    const stream = createReadStream(filePath, { start, end })

    return commonHeaders(reply)
      .status(206)
      .header('Content-Type', entry.mime)
      .header('Content-Length', chunkSize)
      .header('Content-Range', `bytes ${start}-${end}/${total}`)
      .send(stream)
  }

  // No range — full file
  const stream = createReadStream(filePath)
  return commonHeaders(reply)
    .header('Content-Type', entry.mime)
    .header('Content-Length', total)
    .send(stream)
}

export function filesRoute(
  app: FastifyInstance,
  storage: Storage,
  config: PokkitConfig,
  serveApp?: (reply: FastifyReply) => unknown,
) {
  // GET /files — list all files (auth required, paginated). But a browser
  // navigating to /files (Accept: text/html, no pagination query) is the Files
  // *page* — serve the SPA shell in that case so the route is deep-linkable.
  app.get<{ Querystring: { limit?: string; offset?: string; order?: string; q?: string } }>('/files', async (request, reply) => {
    if (
      serveApp &&
      request.query.limit === undefined &&
      (request.headers.accept || '').includes('text/html')
    ) {
      return serveApp(reply)
    }
    const user = requireAuth(request, reply, config, storage)
    if (!user) return
    const limit = Math.min(parseInt(request.query.limit || '50', 10) || 50, 200)
    const offset = parseInt(request.query.offset || '0', 10) || 0
    const order = request.query.order === 'asc' ? 'asc' : 'desc'
    const q = typeof request.query.q === 'string' ? request.query.q.slice(0, 100).trim() : ''
    const scope = librarySelector(user)
    return storage.list({ limit, offset, order, ...(q ? { q } : {}), ...scope })
  })

  const selfHosted = isSelfHosted(config)
  const sharePage = (entry: FileEntry, baseUrl: string, error?: string): string => {
    const html = renderDownloadPage(entry, baseUrl, error)
    return selfHosted ? toSelfHostedSharePage(html) : html
  }

  // 不回覆錯誤的身分辨識:有帶有效憑證就回傳使用者,沒有就是 null
  function quietUser(request: FastifyRequest) {
    const silent = { status: () => silent, send: () => silent, header: () => silent } as unknown as FastifyReply
    return requireAuth(request, silent, config, storage)
  }

  function isProjectFile(entry: FileEntry): boolean {
    const owner = (entry as { user_id?: string | null }).user_id
    return !!owner && storage.moderation.isProjectAccount(owner)
  }

  // 能不能把檔案整個抓走:專案帳號的檔案給串接的服務用;其他要有下載憑證、登入身分或密碼解鎖
  function canDownload(request: FastifyRequest, entry: FileEntry): boolean {
    if (selfHosted) return true // 沒有會員系統,拿到連結就能下載 (密碼在這之前已經檢查過)
    if (isProjectFile(entry)) return true
    const ticket = (request.query as { t?: unknown } | undefined)?.t
    if (verifyTicket(entry.id, ticket)) return true
    if (entry.password_hash && hasValidPassCookie(request, entry)) return true
    return !!quietUser(request)
  }

  // POST /api/files/:id/download-ticket — 登入的人按下載時拿一張一分鐘的憑證
  app.post<{ Params: { id: string } }>(
    '/api/files/:id/download-ticket',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const user = requireAuth(request, reply, config, storage)
      if (!user) return
      const entry = storage.find(request.params.id)
      if (!entry || storage.isExpired(entry)) return reply.status(404).send({ error: 'File not found' })
      if (entry.password_hash && !canAccessEntry(user, entry) && !hasValidPassCookie(request, entry)) {
        return reply.status(403).send({ error: 'Password required' })
      }
      return { url: `/f/${entry.id}?dl=1&t=${encodeURIComponent(issueTicket(entry.id))}` }
    },
  )

  // GET /files/:id/:filename — direct file download (no auth, for streaming/embedding)
  app.get<{ Params: { id: string; filename: string } }>(
    '/files/:id/:filename',
    MEDIA_ROUTE,
    async (request, reply) => {
      const { id } = request.params
      const entry = storage.find(id)
      if (!entry) {
        return reply.status(404).send({ error: 'File not found' })
      }

      // Check expiry
      if (storage.isExpired(entry)) {
        return reply.status(410).send({ error: 'File expired' })
      }

      // Check password via cookie
      if (entry.password_hash) {
        if (!hasValidPassCookie(request, entry)) {
          return reply.redirect(`/f/${id}`)
        }
      }

      if (!isProjectFile(entry) && isHotlinked(request, config) && !(await mayEmbed(entry, storage, config))) {
        return reply.status(403).header('Cache-Control', 'no-store').send({ error: 'Hotlinking is not allowed' })
      }
      // 圖片影片可以直接看;會被當附件下載的類型等於下載,要登入
      if (!isInlineSafe(entry) && !canDownload(request, entry)) {
        return reply.status(401).send({ error: 'Log in to download', code: 'login_required' })
      }

      return serveFile(request, reply, entry, storage)
    },
  )

  // GET /f/:id — smart routing: download page (browser) or raw file (API)
  app.get<{ Params: { id: string }; Querystring: { raw?: string; dl?: string } }>(
    '/f/:id',
    MEDIA_ROUTE,
    async (request, reply) => {
      const acceptHeader = request.headers.accept || ''
      const isRaw = request.query.raw === '1'
      const forceDownload = request.query.dl === '1'
      const isBrowser = acceptHeader.includes('text/html')

      const entry = storage.find(request.params.id)
      if (!entry) {
        // 人打開的是頁面,程式拿的是 JSON;狀態碼兩邊都是 404
        if (isBrowser && !isRaw && !forceDownload) {
          return reply
            .status(404)
            .header('Content-Type', 'text/html; charset=utf-8')
            .header('Cache-Control', 'no-store')
            .send(renderMissingPage(cssHash))
        }
        return reply.status(404).send({ error: 'File not found' })
      }

      // Raw file serving (API clients, curl, ?raw=1, ?dl=1)
      if (isRaw || forceDownload || !isBrowser) {
        // Check expiry
        if (storage.isExpired(entry)) {
          return reply.status(410).send({ error: 'File expired' })
        }

        // Check password via cookie for raw
        if (entry.password_hash) {
          if (!hasValidPassCookie(request, entry)) {
            return reply.status(401).send({ error: 'Password required' })
          }
        }

        // Pro 會員的圖可以直接顯示 (貼到論壇的就是這個網址);?dl=1 是下載,照舊要登入
        const embeddable = !forceDownload && isInlineSafe(entry) && !isProjectFile(entry)
          && await mayEmbed(entry, storage, config)
        if (!embeddable && !isProjectFile(entry) && isHotlinked(request, config)) {
          return reply.status(403).header('Cache-Control', 'no-store').send({ error: 'Hotlinking is not allowed' })
        }
        if (!embeddable && !canDownload(request, entry)) {
          if (isBrowser) return reply.redirect(`/f/${entry.id}`)
          return reply.status(401).send({ error: 'Log in to download', code: 'login_required' })
        }

        // 嵌在別人網頁上被看到不算下載
        const incrementDownloads = !(embeddable && isHotlinked(request, config))
        return serveFile(request, reply, entry, storage, { incrementDownloads, forceDownload })
      }

      // HTML download page (browsers)
      const baseUrl = publicBaseUrl(request, config)

      // 過期的連結照樣給頁面(上面有說明),但狀態碼要跟 API 一致是 410
      return reply
        .status(storage.isExpired(entry) ? 410 : 200)
        .header('Content-Type', 'text/html; charset=utf-8')
        .send(sharePage(entry, baseUrl))
    },
  )

  // POST /f/:id/verify — password verification
  // 🔒 Strict rate limit (per IP) so a shared link's password can't be brute
  // forced — bcrypt slows each guess, this caps the guess rate on top.
  app.post<{ Params: { id: string } }>(
    '/f/:id/verify',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const entry = storage.find(request.params.id)
      if (!entry) {
        return reply.status(404).send({ error: 'File not found' })
      }

      if (!entry.password_hash) {
        return reply.redirect(`/f/${entry.id}?raw=1`)
      }

      // Parse URL-encoded body
      const body = request.body as Record<string, string> | undefined
      const password = body?.password || ''

      if (!storage.verifyPassword(entry, password)) {
        const baseUrl = publicBaseUrl(request, config)
        return reply
          .status(401)
          .header('Content-Type', 'text/html; charset=utf-8')
          .send(sharePage(entry, baseUrl, 'Wrong password'))
      }

      // Set cookie and redirect to raw download
      const cookieName = `pokkit_pass_${entry.id}`
      return reply
        .setCookie(cookieName, passCookieValue(entry), {
          path: '/',
          maxAge: 3600,
          httpOnly: true,
          sameSite: 'lax',
        })
        .redirect(`/f/${entry.id}?dl=1`)
    },
  )

  // PATCH /files/:id — rename (display filename only; storage path unchanged)
  app.patch<{ Params: { id: string }; Body: { filename?: string } }>(
    '/files/:id',
    async (request, reply) => {
      const user = requireAuth(request, reply, config, storage)
      if (!user) return
      const entry = storage.find(request.params.id)
      if (!entry) return reply.status(404).send({ error: 'File not found' })
      if (!canAccessEntry(user, entry)) return reply.status(403).send({ error: 'Not your file' })
      const raw = typeof request.body?.filename === 'string' ? request.body.filename : ''
      // Path separators and control chars out; it's a display name, not a path
      const cleaned = raw.replace(/[\/\\]/g, '-').replace(/[\x00-\x1f]/g, '').trim().slice(0, 200)
      if (!cleaned) return reply.status(400).send({ error: 'filename is required' })
      storage.renameFile(request.params.id, cleaned)
      return { ok: true, filename: cleaned }
    },
  )

  // DELETE /files/:id — remove file (auth required)
  app.delete<{ Params: { id: string } }>(
    '/files/:id',
    async (request, reply) => {
      const user = requireAuth(request, reply, config, storage)
      if (!user) return

      const entry = storage.find(request.params.id)
      if (!entry) {
        return reply.status(404).send({ error: 'File not found' })
      }
      if (!canAccessEntry(user, entry)) {
        return reply.status(403).send({ error: 'Not your file' })
      }

      // 人類用戶 → 垃圾桶 (30 天可復原); pk_ 專案帳號/全域 key → 硬刪
      // (程式化消費者刪檔就是要空間立刻回來, 不想要垃圾桶語意)。
      const hardDelete = user.isProject || user.userId === 'admin'
      if (hardDelete) {
        const removed = await storage.remove(request.params.id)
        if (!removed) return reply.status(404).send({ error: 'File not found' })
        return { ok: true }
      }
      const trashed = storage.softDelete(request.params.id)
      if (!trashed) return reply.status(404).send({ error: 'File not found' })
      return { ok: true, trashed: true }
    },
  )

  // GET /files/:id/local-path — absolute on-disk path (auth + host-local only)
  // For when this machine IS the server: locate a file to edit without downloading.
  app.get<{ Params: { id: string } }>(
    '/files/:id/local-path',
    async (request, reply) => {
      const user = requireAuth(request, reply, config, storage)
      if (!user) return
      // 🔒 Owner only. Behind the CloudPipe tunnel request.ip is always loopback,
      // so isLocalRequest can't be trusted alone — require the owner/global key
      // so a pk_ tenant or JWT user can never read host paths / pop the file
      // manager on the server.
      if (!user.isAdmin || !isLocalRequest(request)) {
        return reply.status(403).send({ error: 'Local access only' })
      }
      const entry = storage.find(request.params.id)
      if (!entry) {
        return reply.status(404).send({ error: 'File not found' })
      }
      if (!canAccessEntry(user, entry)) {
        return reply.status(403).send({ error: 'Not your file' })
      }
      const filePath = storage.getPath(entry.id)
      if (!filePath) {
        return reply.status(404).send({ error: 'File not found on disk' })
      }
      return { path: filePath, filename: entry.filename }
    },
  )

  // POST /files/:id/reveal — open the file in the host's file manager, selected
  // (auth + host-local only). Path comes from the DB, never user input.
  app.post<{ Params: { id: string } }>(
    '/files/:id/reveal',
    async (request, reply) => {
      const user = requireAuth(request, reply, config, storage)
      if (!user) return
      // 🔒 Owner only. Behind the CloudPipe tunnel request.ip is always loopback,
      // so isLocalRequest can't be trusted alone — require the owner/global key
      // so a pk_ tenant or JWT user can never read host paths / pop the file
      // manager on the server.
      if (!user.isAdmin || !isLocalRequest(request)) {
        return reply.status(403).send({ error: 'Local access only' })
      }
      const entry = storage.find(request.params.id)
      if (!entry) {
        return reply.status(404).send({ error: 'File not found' })
      }
      if (!canAccessEntry(user, entry)) {
        return reply.status(403).send({ error: 'Not your file' })
      }
      const filePath = storage.getPath(entry.id)
      if (!filePath) {
        return reply.status(404).send({ error: 'File not found on disk' })
      }
      // Windows Explorer "/select," highlights the file in its folder.
      // execFile (no shell) + DB-sourced path => no injection surface.
      // Explorer returns exit code 1 even on success, so the callback is ignored.
      if (process.platform === 'win32') {
        execFile('explorer.exe', ['/select,' + filePath], () => {})
      } else if (process.platform === 'darwin') {
        execFile('open', ['-R', filePath], () => {})
      } else {
        // Linux: open the containing folder (no portable file-select)
        execFile('xdg-open', [join(filePath, '..')], () => {})
      }
      return { ok: true, path: filePath }
    },
  )
}
