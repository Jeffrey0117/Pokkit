# Pokkit

Self-hosted file / photo / video storage server. Upload via HTTP, get a public share link, browse a built-in photo-gallery SPA. Multi-tenant: each consuming project gets its own account key and only sees its own files.

## Stack
- **Runtime**: Node.js (ESM, `"type": "module"`), run via `tsx` (no build step)
- **Language**: TypeScript (strict) in `src/`; the storage core (`core/`) is plain CommonJS `.js`
- **Server**: Fastify v5 (`@fastify/multipart`, `static`, `cors`, `compress`, `rate-limit`, `cookie`, `formbody`)
- **DB**: SQLite via `better-sqlite3` (synchronous, file-backed in the data dir)
- **Media**: `sharp` (image resize/thumbs/webp), `exif-reader` (EXIF), ffmpeg (videos, spawned externally — degrades gracefully if absent)
- **Auth**: `bcryptjs` (file passwords + account keys)
- **Process mgmt**: PM2 (`ecosystem.config.cjs`, prod port 4009)

## Directory structure

```
src/                  ← TypeScript app (Fastify)
  index.ts            ← Entry: load .env → loadConfig → createServer → listen
  env.ts              ← Minimal .env loader (no dotenv dep)
  config.ts           ← Config from CLI args + env; STORAGE_TIERS
  server.ts           ← Builds Fastify app, registers plugins + all routes, workers
  storage.ts          ← Storage class — typed TS wrapper over core/ store
  auth.ts             ← requireAuth/requireAdmin: global API key | pk_ account key | LetMeUse JWT
  subscription.ts     ← Premium/quota checks
  photo-worker.ts     ← Worker-thread pool (4) for image processing
  video-worker.ts     ← Video transcode (ffmpeg) worker
  workers/            ← *.cjs worker thread scripts (photo-processor, video-processor)
  upload-finalize.ts  ← Shared last mile for every upload path (quota → photo/video/file branch → JSON)
  routes/             ← upload, chunked-upload, files (download + range), photos/albums, status, admin
core/                 ← CommonJS storage engine (its own node_modules)
  index.js → store.js ← PokkitStore: save/list/find, SQLite schema, accounts, albums
  db.js, hash.js, streams.js  ← SQLite handle, content hashing, atomic write streams
public/               ← Front-end SPA shell (index.html + app.js + i18n.js + style.css)
  vendor/             ← chunked-upload-client.mjs (copy of chunked-upload-kit/client; re-copy when the kit updates)
sdk/pokkit-client.mjs ← ~40-line drop-in client for consuming projects
scripts/              ← backup, create-account, recompress-videos (.cjs)
data/                 ← Runtime storage: data/<bucket>/<id>/{photo,thumb,video,_raw}
docs/                 ← Design specs (e.g. multi-tenant storage)
```

## Architecture / key concepts

- **No build step**: `tsx` runs TS directly. TS imports use `.js` extensions (NodeNext resolution) even for `.ts` files.
- **TS app over JS core**: `core/` is the standalone storage engine (buckets, SQLite, dedup by hash, accounts, albums). `src/storage.ts` is a typed facade; loaded via `createRequire`. `core/` has its own `node_modules` (native better-sqlite3 binary).
- **Storage layout**: bucket `default` uses `uuid-dir` mode → `data/default/users/<userId>/<shortId>/` (legacy entries: `data/default/<shortId>/`). Per library item: `photo.webp` (processed), `thumb.webp`, `video.mp4`. The upload lands as `_raw.<ext>` and is **deleted once the display copy is ready** (since 2026-11-10; `POKKIT_KEEP_ORIGINALS=1` keeps it). Plain files keep their own name, made disk-safe by `core/disk-name.js` — the display name lives in the DB.
- **Two kinds of upload** (`upload-finalize.ts`): a photo/video with no password and no expiry goes to the **library** (processed, shown in the photo grid). Everything else — other file types, any guest upload, and any photo/video uploaded *with* a password or an expiry — is a **share link** stored as a plain file. Password, expiry and the expiry sweep only exist on the share-link path; never add them to the library path without also handling the grid thumbnails and auto-delete.
- **Reading an upload** (`upload-read.ts`): never use `request.file()` + `toBuffer()` directly. `readUpload(request.parts())` walks the whole form, because (1) `toBuffer()` can return a silently truncated buffer when the size limit is hit, and (2) `request.file()` only sees fields placed *before* the file — `curl -F file=@x -F password=…` lost the password. One file per request (`limits.files: 1`).
- **Fields that cannot be used are refused, never ignored** (`uploadFieldProblem`): unknown `expiresIn`, non-text password → 400. A photo/video with both an album and a password/expiry → 400 `album_share_conflict`.
- **Chunked plain files are moved, not read**: `storage.saveFromFile()` hashes as a stream and renames into place. Do not reintroduce `readFile` on that path (max file size is 2 GB in production).
- **Async media pipeline**: upload saves the raw file immediately and returns; worker-thread pools generate thumbnails / transcode video in the background. Clients poll status (`processing` → `done`).
- **Auth precedence** (`auth.ts`): global `POKKIT_API_KEY` ⇒ admin; `pk_`-prefixed key ⇒ project account (sees only its own `user_id`); LetMeUse JWT ⇒ human user. `canAccessEntry` enforces per-file ownership; admins bypass.
- **Embedding on other sites** (`hotlink.ts`, `embed.ts`): refused, except for project accounts and for *pictures* owned by a Pro member (`/f/:id`, `/files/:id/:name`, `/photos/:id/photo.webp`, `thumb.webp`). `?dl=1` still needs a login.
- **`as_file=1`** on an upload, project accounts only: the picture is stored exactly as sent instead of entering the library (for an image host built on top).
- **SPA fallback**: `setNotFoundHandler` serves the app shell for GET html navigations so client-side routes (`/photos`, `/account`, …) work on direct load; API/XHR 404s return JSON.
- **Cache-busting**: `index.html` is rebuilt on disk-mtime change, injecting content-hash `?v=` for css/js/i18n; HTML served `no-store`.
- **Two upload transports, one result shape**: `POST /upload` (single multipart, files ≤ 64MB in the SPA) and `/api/upload/chunked` (chunked-upload-kit: init → PUT chunks → complete) both end in `finalizeUpload()` and return identical JSON. Chunked exists because Cloudflare rejects any single request body > 100MB at the edge; keep `maxChunkSize` (32MB) well under that. In-flight sessions live in `data/chunks/<uploadId>/` and are swept after 24h.
- **HTTP range support**: `routes/files.ts` honours the `Range` header for video/large-file streaming.
- **JSON→SQLite migration**: on init, an existing `data/index.json` is migrated into SQLite then renamed `.bak`.

## Commands

| Command | Description |
|---------|-------------|
| `npm run dev` | Dev server with watch (`tsx watch src/index.ts`) |
| `npm start` | Run server (`tsx src/index.ts`) |
| `npm test` | Run the test suite (Node built-in `node:test` via tsx) |
| `pm2 start ecosystem.config.cjs` | Production (port 4009, autorestart) |
| `node scripts/create-account.cjs` | Provision a new project account + key |
| `node scripts/backup.cjs` | Back up the data dir |

**Tests** live in `test/*.test.mjs`, run on Node's built-in runner (`node --import tsx --test`, no extra deps). `storage.test.mjs` covers the core engine (path-traversal containment, atomic writes, tenant isolation, expired sweep, dedup); `auth.test.mjs` covers JWT verification + access helpers; `http.test.mjs` boots the Fastify app via `app.inject()` (no port) for request-path checks. `--test-force-exit` is required because the worker pools keep the loop alive; set `POKKIT_LOG=silent` to quiet request logs.

## Config (env / CLI)

Read in `config.ts` (env, or `--flag` overrides). No zod; plain parsing.

- `PORT` / `POKKIT_PORT` (default 8877; PM2 forces 4009) · `POKKIT_HOST` (default 0.0.0.0)
- `POKKIT_DATA_DIR` (default `./data`) · `POKKIT_API_KEY` (admin; empty = all endpoints public)
- `POKKIT_MAX_FILE_SIZE` (default 500 MB) · `POKKIT_PUBLIC_URL` · `POKKIT_PREMIUM_USERS` · `POKKIT_ADMIN_USERS`

## Coding rules

- **Immutability**: build new objects, don't mutate.
- **Small, feature-focused files**; functions short with clear names.
- **Errors**: wrap risky ops in try/catch, return user-friendly messages; optional deps (e.g. `@fastify/compress`) loaded defensively so a stale `node_modules` never blocks startup.
- **No `console.log`** for normal flow (`console.error` for real errors only).
- TS import paths keep the `.js` extension; `core/` stays CommonJS — don't ESM-ify it.
