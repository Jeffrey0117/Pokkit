import { isSelfHosted } from './self-host.js'
import { publicBaseUrl } from './public-url.js'
import { statSync, statfsSync } from 'node:fs'
import { markIngest } from './avif-sweeper.js'
import type { FastifyRequest } from 'fastify'
import type { Storage } from './storage.js'
import { GUEST_MAX_FILE_BYTES, GUEST_USER_ID, type PokkitConfig } from './config.js'
import { canAccessAlbum, type AuthUser } from './auth.js'
import { processPhoto } from './photo-worker.js'
import { processVideo, hasFfmpeg } from './video-worker.js'
import { checkPremium } from './subscription.js'

// Shared "last mile" for every upload path (single-request /upload and the
// chunked route): quota check, then photo / video / plain-file branching.
// Both routes return exactly this shape so the front-end handles one format.

export interface UploadFields {
  password?: string
  expiresIn?: string
  album_id?: string
  /** 🆕 11-06 keep_duplicate=1: 入庫感知去重 (dHash) 不要把這份自動丟垃圾桶 —
   *  給「刻意跟既有影片長得一樣」的上傳用, 例如拍吧燒好字幕的成品回存 (畫面 = 原片 + 字幕)。 */
  keepDuplicate?: boolean
  /** as_file=1: 專案帳號用 —— 圖片原樣存成檔案,不進相片庫、不轉成 WebP (圖鴨的圖床用)。 */
  asFile?: boolean
}

// Exactly one of buffer / filePath. filePath (chunked uploads: the assembled
// file already on disk) keeps large videos out of process memory entirely —
// photo/video branches move the file into storage with zero copies.
export interface FinalizeInput {
  filename: string
  mime: string
  buffer?: Buffer
  filePath?: string
  fields: UploadFields
}

export type FinalizeResult =
  | { status: number; body: Record<string, unknown> }

const VALID_EXPIRY = ['1h', '3h', '6h', '12h', '1d', '7d', '30d', 'forever']
export const EXPIRY_OPTIONS: readonly string[] = VALID_EXPIRY

// 有給期限、但不是認得的選項。沒給(undefined / null / 空字串)不算錯 = 永久。
// 這要在收檔之前擋下來:以前不認得的值會被默默丟掉,呼叫端以為設了期限,
// 實際上連結永久有效 (2026-11-11 稽核:expiresIn=5m → 200、沒有期限)。
export function invalidExpiry(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === '') return false
  return typeof raw !== 'string' || !VALID_EXPIRY.includes(raw)
}

// 有給密碼、但不是字串(例如用 JSON 型別送了一個數字)。normalizeFields 只認字串,
// 不擋的話密碼會被丟掉、檔案存成沒鎖 —— 跟不認得的期限是同一種「默默失效」。
export function invalidPassword(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === '') return false
  return typeof raw !== 'string'
}

/** 上傳欄位有沒有「給了但不能用」的值。有 → 回要給使用者的 400 內容;沒有 → null。 */
export function uploadFieldProblem(raw: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!raw) return null
  if (invalidExpiry(raw.expiresIn)) return badExpiryBody()
  if (invalidPassword(raw.password)) return { error: 'The password must be sent as text.', code: 'bad_password' }
  return null
}

/** 這次上傳有沒有要求密碼或期限(「forever」不算期限)。 */
export function isShareLink(fields: Pick<UploadFields, 'password' | 'expiresIn'>): boolean {
  return Boolean(fields.password) || Boolean(fields.expiresIn && fields.expiresIn !== 'forever')
}

export function albumShareConflict(): Record<string, unknown> {
  return {
    error: 'Albums only hold library photos. Remove the password, expiry and as_file, or upload outside the album.',
    code: 'album_share_conflict',
  }
}

export function badExpiryBody(): Record<string, unknown> {
  return {
    error: `Unknown expiresIn. Use one of: ${VALID_EXPIRY.join(', ')}.`,
    code: 'bad_expiry',
    allowed: [...VALID_EXPIRY],
  }
}

export function normalizeFields(raw: Record<string, unknown> | null | undefined): UploadFields {
  const out: UploadFields = {}
  if (!raw) return out
  if (typeof raw.password === 'string' && raw.password.length > 0) out.password = raw.password
  if (typeof raw.expiresIn === 'string' && VALID_EXPIRY.includes(raw.expiresIn)) out.expiresIn = raw.expiresIn
  if (typeof raw.album_id === 'string' && raw.album_id.length > 0) out.album_id = raw.album_id
  if (raw.keep_duplicate === true || raw.keep_duplicate === '1' || raw.keep_duplicate === 'true') out.keepDuplicate = true
  if (raw.as_file === true || raw.as_file === '1' || raw.as_file === 'true') out.asFile = true
  return out
}

export function resolveBaseUrl(request: FastifyRequest, config: PokkitConfig): string {
  return publicBaseUrl(request, config)
}

// Bytes-based quota (2026-10-04 容量制). Shared by /upload (finalize, knows the
// buffer) and the chunked route (init, knows the declared size — refuse before
// a single byte lands). Items stay as a sanity ceiling only.
// Guest: per-file cap, no account quota — guest files force-expire in ≤7 days.
// Global fuse: the home box's disk is finite; past the line every non-admin
// upload 507s LOUDLY instead of quietly filling the disk to death.

const FUSE_CACHE_TTL = 60 * 1000
// Keyed per Storage instance (not module-global) so tests with fake storages
// and any future multi-store setup can't read each other's cached totals.
const fuseCache = new WeakMap<object, { totalBytes: number; at: number }>()

function globalBytes(storage: Storage): number {
  const hit = fuseCache.get(storage)
  if (hit && Date.now() - hit.at < FUSE_CACHE_TTL) return hit.totalBytes
  const stats = storage.stats() as { totalBytes?: number }
  const entry = { totalBytes: stats.totalBytes ?? 0, at: Date.now() }
  fuseCache.set(storage, entry)
  return entry.totalBytes
}

function fmtGB(bytes: number): string {
  return (bytes / (1024 * 1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 * 1024 ? 0 : 1) + ' GB'
}

// 硬碟比全站上限更早滿的時候,這條才是真正的保險絲。影片會留原檔再多一份
// 轉檔版,所以預留兩倍。量不到就放行並留紀錄,別因為監測失敗把上傳全擋掉。
function diskTooFull(config: PokkitConfig, incomingBytes: number): boolean {
  const minFree = config.minFreeDiskBytes
  if (!minFree) return false
  try {
    const disk = statfsSync(config.dataDir)
    const free = Number(disk.bavail) * Number(disk.bsize)
    if (free - incomingBytes * 2 >= minFree) return false
    console.error(`[Pokkit] ⛔ DISK FUSE: ${fmtGB(free)} free, need ${fmtGB(minFree)} after this upload`)
    return true
  } catch (err) {
    console.error('[Pokkit] disk check failed:', (err as Error).message)
    return false
  }
}

export async function checkQuota(
  user: AuthUser,
  storage: Storage,
  config: PokkitConfig,
  incomingBytes = 0,
): Promise<{ status: number; body: Record<string, unknown> } | null> {
  // Admin (LetMeUse admin / global key) = unlimited — the owner must never be
  // locked out of their own box by the per-user quota (2026-10-04 實案: Jeff
  // 4.3GB 既有資料被新 Free 2GB 制當場鎖死)。
  if (user.isAdmin) return null
  if (diskTooFull(config, incomingBytes)) {
    return {
      status: 507,
      body: { error: 'Server storage is full — uploads are temporarily paused. Please try again later.' }
    }
  }
  const globalCap = config.globalCapacityBytes ?? Number.POSITIVE_INFINITY
  if (globalBytes(storage) + incomingBytes > globalCap) {
    console.error(`[Pokkit] ⛔ GLOBAL CAPACITY FUSE: ${fmtGB(globalBytes(storage))} stored, cap ${fmtGB(config.globalCapacityBytes)} — rejecting uploads`)
    return {
      status: 507,
      body: { error: 'Server storage is full — uploads are temporarily paused. Please try again later.' },
    }
  }

  // 專案帳號 (pk_ key) = 生態系自己的內部服務 (CheckCut、reelo-relay…),不是零售
  // 客戶,不該被「免費 2GB / Pro 20GB」這種賣給真人的方案額度管 —— 它們只受上面
  // 的磁碟與全站容量保險絲限制。2026-11-20:CheckCut 幫各店存課程影片存過 2GB,
  // Pokkit 回 413,害整個 classroo 的影片上傳全被這條零售方案牆擋死。
  if (user.isProject) return null

  if (user.userId === GUEST_USER_ID) {
    if (incomingBytes > GUEST_MAX_FILE_BYTES) {
      return {
        status: 413,
        body: { error: `Guest uploads are limited to ${fmtGB(GUEST_MAX_FILE_BYTES)} per file. Sign up free for more.`, guest: true },
      }
    }
    return null
  }

  // 自架的站沒有方案:專案帳號只受上面的磁碟與全站容量限制,也不去問任何訂閱服務
  if (isSelfHosted(config)) return null

  const sub = await checkPremium(user.email, user.userId, config.premiumUserIds)
  const userStats = storage.userStats(user.userId)
  if (userStats.totalBytes + incomingBytes > sub.maxBytes) {
    return {
      status: 413,
      body: {
        error: `Storage full. ${sub.tier} plan: ${fmtGB(sub.maxBytes)}. Upgrade for more space.`,
        tier: sub.tier,
        usedBytes: userStats.totalBytes,
        maxBytes: sub.maxBytes,
      },
    }
  }
  if (userStats.totalFiles >= sub.maxPhotos) {
    return {
      status: 413,
      body: {
        error: `Item limit reached. ${sub.tier} plan: ${sub.maxPhotos.toLocaleString()} items.`,
        tier: sub.tier,
        photoCount: userStats.totalFiles,
        maxPhotos: sub.maxPhotos,
      },
    }
  }
  return null
}

// Guest files must never outlive 7 days — clamp whatever the form sent.
const GUEST_ALLOWED_EXPIRY = new Set(['1h', '3h', '6h', '12h', '1d'])
export function clampGuestExpiry(expiresIn: string | undefined): string {
  return expiresIn && GUEST_ALLOWED_EXPIRY.has(expiresIn) ? expiresIn : '1d'
}

export async function finalizeUpload(
  input: FinalizeInput,
  user: AuthUser,
  request: FastifyRequest,
  storage: Storage,
  config: PokkitConfig,
): Promise<FinalizeResult> {
  const { filename, mime, filePath, fields } = input
  if (user.email && user.userId !== GUEST_USER_ID && !user.isProject) {
    storage.moderation.rememberProfile(user.userId, user.email)
  }
  markIngest() // AVIF sweeper 讓路訊號:有人在上傳,閒時歸檔停手
  let buffer = input.buffer
  if (!buffer && !filePath) return { status: 400, body: { error: 'No upload content' } }
  const inputSize = buffer ? buffer.length : statSync(filePath as string).size
  const isGuest = user.userId === GUEST_USER_ID
  if (isGuest) {
    // Guests: no albums, forced expiry, and ALWAYS the plain-file branch below —
    // no thumbnail/transcode worker time for anonymous uploads (the /f/ share
    // page previews images and videos from the raw file just fine).
    fields.album_id = undefined
    fields.expiresIn = clampGuestExpiry(fields.expiresIn)
  }

  let albumId: string | undefined
  if (fields.album_id) {
    const album = storage.getAlbum(fields.album_id)
    // Tenants may only file into their own albums (admins anywhere).
    if (!album || !canAccessAlbum(user, album)) return { status: 400, body: { error: 'Album not found' } }
    albumId = fields.album_id
  }

  const quota = await checkQuota(user, storage, config, inputSize)
  if (quota) return quota

  const baseUrl = resolveBaseUrl(request, config)
  const metadata = fields.keepDuplicate ? { keep_duplicate: true } : undefined

  // 帶了密碼或期限 = 這是一個「分享連結」,不是相片庫裡的一張照片。
  // 相片庫那條路不處理這兩個欄位 —— 以前會默默丟掉,檔案變成沒鎖、永久有效
  // (2026-11-11 實案)。所以跟訪客一樣走下面一般檔案那條路:密碼、期限、到期
  // 清除都在那裡,相片庫裡也不會出現一張會自己消失或縮圖打不開的照片。
  const inLibrary = !isGuest && !isShareLink(fields) && !(user.isProject && fields.asFile)

  // 相簿只裝相片庫裡的照片。指定了相簿又帶密碼或期限,兩個要求互相衝突 ——
  // 明講,不要回成功卻讓這張照片既不在相簿、也不在相片庫。
  if (albumId && !inLibrary && (storage.isImage(mime) || storage.isVideo(mime))) {
    return { status: 400, body: albumShareConflict() }
  }

  // Photo branch: images get deferred processing
  if (inLibrary && storage.isImage(mime)) {
    const entry = filePath
      ? await storage.savePhotoFromFile(filename, mime, filePath, { album_id: albumId, userId: user.userId, metadata })
      : storage.savePhoto(filename, mime, buffer as Buffer, { album_id: albumId, userId: user.userId, metadata })
    if (!entry.deduplicated && entry.rawPath) {
      processPhoto(entry.id, entry.rawPath)
    }
    // 已經有的照片又傳一次 = 在找它:排回最上面(大批或裝置端沒先比對時走這裡)
    if (entry.deduplicated) storage.moveToTop(entry.id)
    return {
      status: 200,
      body: {
        id: entry.id,
        filename: entry.filename,
        mime: entry.mime,
        size: entry.size,
        status: entry.status,
        deduplicated: !!entry.deduplicated,
        photoUrl: `${baseUrl}/photos/${entry.id}/photo.webp`,
        thumbUrl: `${baseUrl}/photos/${entry.id}/thumb.webp`,
        statusUrl: `${baseUrl}/api/photos/${entry.id}/status`,
      },
    }
  }

  // Video branch: videos get deferred processing (ffmpeg)
  if (inLibrary && storage.isVideo(mime)) {
    if (!hasFfmpeg()) {
      return { status: 400, body: { error: 'Video upload not available — ffmpeg not installed on server' } }
    }
    const entry = filePath
      ? await storage.saveVideoFromFile(filename, mime, filePath, { album_id: albumId, userId: user.userId, metadata })
      : storage.saveVideo(filename, mime, buffer as Buffer, { album_id: albumId, userId: user.userId, metadata })
    if (entry.deduplicated) storage.moveToTop(entry.id)
    if (entry.rawPath) {
      try {
        processVideo(entry.id, entry.rawPath)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        request.log.error(`Failed to queue video ${entry.id}: ${msg}`)
      }
    }
    return {
      status: 200,
      body: {
        id: entry.id,
        filename: entry.filename,
        mime: entry.mime,
        size: entry.size,
        status: entry.status,
        videoUrl: `${baseUrl}/photos/${entry.id}/video.mp4`,
        thumbUrl: `${baseUrl}/photos/${entry.id}/thumb.webp`,
        statusUrl: `${baseUrl}/api/photos/${entry.id}/status`,
      },
    }
  }

  // Normal file branch — every share link ends here. A chunked upload arrives as
  // a file on disk and is moved into storage (never read into memory); a
  // single-request upload arrives as the buffer it was already read into.
  const shareOptions = { password: fields.password, expiresIn: fields.expiresIn, userId: user.userId, unique: Boolean(user.isProject && fields.asFile) }
  const entry = buffer
    ? await storage.save(filename, mime, buffer, shareOptions)
    : await storage.saveFromFile(filename, mime, filePath as string, shareOptions)
  return {
    status: 200,
    body: {
      url: `${baseUrl}/f/${entry.id}`,
      directUrl: `${baseUrl}/files/${entry.id}/${encodeURIComponent(entry.filename)}`,
      id: entry.id,
      filename: entry.filename,
      mime: entry.mime,
      size: entry.size,
      uploaded_at: entry.uploaded_at,
      has_password: !!entry.password_hash,
      expires_at: entry.expires_at,
    },
  }
}
