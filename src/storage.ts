import { Moderation } from './moderation.js'
import { createRequire } from 'node:module'
import { existsSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

const require = createRequire(import.meta.url)
const PokkitStore = require('../core/index.js')
const bcrypt = require('bcryptjs')

export interface FileEntry {
  id: string
  bucket: string
  filename: string
  stored_name: string
  mime: string
  size: number
  hash: string | null
  is_directory: boolean
  uploaded_at: number
  metadata: object | null
  password_hash: string | null
  expires_at: number | null
  download_count: number
  media_type: string
  user_id?: string | null
}

export interface PhotoEntry extends FileEntry {
  album_id: string | null
  taken_at: number | null
  width: number | null
  height: number | null
  duration: number | null
  thumb_stored_name: string | null
  status: string
  notes: string | null
  deduplicated?: boolean
  rawPath?: string
}

export interface Album {
  id: string
  name: string
  cover_file_id: string | null
  created_at: number
  updated_at: number
  user_id?: string | null
  photo_count?: number
  total_size?: number
}

export interface SaveOptions {
  password?: string
  expiresIn?: string
  userId?: string
  /** 內容一樣也另存一份:呼叫端之後會照 id 刪,不能刪到別人在用的 */
  unique?: boolean
}

export interface StorageStats {
  totalFiles: number
  totalBytes: number
  dataDir: string
  buckets?: Record<string, { totalFiles: number; totalBytes: number }>
}

export interface Account {
  id: string
  name: string
  key_prefix: string
  is_admin: number
  quota_files: number | null
  created_at: number
  last_used_at: number | null
}

export interface AccountUsage extends Account {
  file_count: number
  total_bytes: number
}

export class Storage {
  private store: InstanceType<typeof PokkitStore>
  readonly moderation: Moderation

  constructor(private dataDir: string) {
    this.store = new PokkitStore({
      dataDir,
      buckets: {
        default: { mode: 'uuid-dir' },
      },
    })
    this.moderation = new Moderation((this.store as any)._db)
  }

  async init(): Promise<void> {
    // Migrate from JSON index if it exists and DB is empty
    const indexPath = join(this.dataDir, 'index.json')
    if (existsSync(indexPath)) {
      const stats = this.store.stats()
      if (stats.totalFiles === 0) {
        this.migrateFromJson(indexPath)
      }
    }
  }

  async save(filename: string, mime: string, buffer: Buffer, opts?: SaveOptions): Promise<FileEntry> {
    return this.store.save(filename, mime, buffer, this.shareOptions(opts))
  }

  // 已經在磁碟上的檔案(分塊上傳組好的那一份):直接搬進儲存區,不讀進記憶體。
  // 密碼、期限、去重規則跟 save() 完全一樣。
  async saveFromFile(filename: string, mime: string, srcPath: string, opts?: SaveOptions): Promise<FileEntry> {
    return this.store.saveFromFile(filename, mime, srcPath, this.shareOptions(opts))
  }

  // 分享連結的保護設定 → 儲存層的欄位。密碼只存雜湊。
  private shareOptions(opts?: SaveOptions): Record<string, unknown> {
    const storeOpts: Record<string, unknown> = { bucket: 'default' }

    if (opts?.password) {
      storeOpts.password_hash = bcrypt.hashSync(opts.password, 10)
    }

    if (opts?.expiresIn && opts.expiresIn !== 'forever') {
      const durations: Record<string, number> = {
        '1h': 60 * 60 * 1000,
        '3h': 3 * 60 * 60 * 1000,
        '6h': 6 * 60 * 60 * 1000,
        '12h': 12 * 60 * 60 * 1000,
        '1d': 24 * 60 * 60 * 1000,
        '7d': 7 * 24 * 60 * 60 * 1000,
        '30d': 30 * 24 * 60 * 60 * 1000,
      }
      const ms = durations[opts.expiresIn]
      if (ms) {
        storeOpts.expires_at = Date.now() + ms
      }
    }

    if (opts?.userId) {
      storeOpts.user_id = opts.userId
    }
    if (opts?.unique) storeOpts.unique = true

    return storeOpts
  }

  verifyPassword(entry: FileEntry, password: string): boolean {
    if (!entry.password_hash) return true
    return bcrypt.compareSync(password, entry.password_hash)
  }

  isExpired(entry: FileEntry): boolean {
    if (!entry.expires_at) return false
    return Date.now() > entry.expires_at
  }

  incrementDownloads(id: string): void {
    this.store.incrementDownloads(id)
  }

  getStream(id: string, _filename?: string): Readable | null {
    return this.store.getStream(id)
  }

  getPath(id: string): string | null {
    return this.store.getPath(id)
  }

  // 原始檔(_raw.*)路徑;沒有回 null(呼叫端退回 getPath 的展示版)
  private guestDb() {
    const db = (this.store as any)._db
    db.exec('CREATE TABLE IF NOT EXISTS guest_daily_uploads (guest_key TEXT NOT NULL, day TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (guest_key, day))')
    return db
  }

  private today(): string {
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  }

  // 先佔額度再收檔,同時丟 15 個也只會放行 10 個。單一 SQL 敘述,沒有競態。
  reserveGuestUpload(guestKey: string, limit: number): boolean {
    const result = this.guestDb().prepare(
      'INSERT INTO guest_daily_uploads (guest_key, day, count) VALUES (?, ?, 1) ON CONFLICT(guest_key, day) DO UPDATE SET count = count + 1 WHERE count < ?'
    ).run(guestKey, this.today(), limit)
    return result.changes > 0
  }

  releaseGuestUpload(guestKey: string): void {
    this.guestDb().prepare(
      'UPDATE guest_daily_uploads SET count = count - 1 WHERE guest_key = ? AND day = ? AND count > 0'
    ).run(guestKey, this.today())
  }

  pruneGuestUploads(): void {
    this.guestDb().prepare('DELETE FROM guest_daily_uploads WHERE day < ?').run(this.today())
  }

  setRawSize(id: string, bytes: number): boolean {
    return this.store.setRawSize(id, bytes)
  }

  getEntryDir(id: string): string | null {
    return this.store.getEntryDir(id)
  }

  getOriginalPath(id: string): string | null {
    return this.store.getOriginalPath(id)
  }

  async getSize(id: string, _filename?: string): Promise<number | null> {
    const entry = this.store.find(id)
    return entry ? entry.size : null
  }

  find(id: string): FileEntry | undefined {
    const entry = this.store.find(id)
    return entry ?? undefined
  }

  // All files matching a content hash (rows carry user_id at runtime).
  findByHash(hash: string): Array<FileEntry & { user_id?: string | null }> {
    return this.store.findByHash(hash)
  }

  list(opts?: { limit?: number; offset?: number; order?: string; excludeAccounts?: boolean; userId?: string; q?: string }): FileEntry[] {
    const { limit = 50, offset = 0, order, excludeAccounts, userId, q } = opts || {}
    return this.store.list({ bucket: 'default', limit, offset, order, excludeAccounts, userId, q })
  }

  softDelete(id: string): boolean {
    return this.store.softDelete(id)
  }

  restore(id: string): boolean {
    return this.store.restore(id)
  }

  listTrash(opts?: { userId?: string; limit?: number }): FileEntry[] {
    return this.store.listTrash(opts || {})
  }

  findAny(id: string): FileEntry | undefined {
    return this.store.findAny(id)
  }

  purgeOldTrash(limit?: number): number {
    return this.store.purgeOldTrash(Date.now(), undefined, limit)
  }

  setAlbumShareToken(id: string, token: string | null): boolean {
    return this.store.setAlbumShareToken(id, token)
  }

  findAlbumByShareToken(token: string): AlbumEntry | undefined {
    return this.store.findAlbumByShareToken(token)
  }

  async remove(id: string): Promise<boolean> {
    return this.store.remove(id)
  }

  /** Delete all files past their expiry (disk + DB). Returns count removed. */
  sweepExpired(now: number = Date.now(), limit?: number): number {
    return this.store.sweepExpired(now, limit)
  }

  stats(): StorageStats {
    const s = this.store.stats('default')
    return {
      totalFiles: s.totalFiles,
      totalBytes: s.totalBytes,
      dataDir: this.dataDir,
    }
  }

  // ── Photo Operations ──

  isImage(mime: string): boolean {
    const imageTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/avif']
    return imageTypes.includes(mime.toLowerCase())
  }

  isVideo(mime: string): boolean {
    const videoTypes = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-msvideo', 'video/x-matroska', 'video/3gpp', 'video/avi']
    return videoTypes.includes(mime.toLowerCase())
  }

  savePhoto(filename: string, mime: string, buffer: Buffer, opts?: { album_id?: string; userId?: string; metadata?: object }): PhotoEntry {
    return this.store.saveRawPhoto(filename, mime, buffer, {
      bucket: 'default',
      album_id: opts?.album_id,
      user_id: opts?.userId,
      metadata: opts?.metadata,
    })
  }

  saveVideo(filename: string, mime: string, buffer: Buffer, opts?: { album_id?: string; userId?: string; metadata?: object }): PhotoEntry {
    return this.store.saveRawPhoto(filename, mime, buffer, {
      bucket: 'default',
      album_id: opts?.album_id,
      user_id: opts?.userId,
      metadata: opts?.metadata,
      media_type: 'video',
    })
  }

  // File-path variants (chunked uploads): zero-copy into storage, nothing buffered.
  savePhotoFromFile(filename: string, mime: string, srcPath: string, opts?: { album_id?: string; userId?: string; metadata?: object }): Promise<PhotoEntry> {
    return this.store.saveRawPhotoFromFile(filename, mime, srcPath, {
      bucket: 'default',
      album_id: opts?.album_id,
      user_id: opts?.userId,
      metadata: opts?.metadata,
    })
  }

  saveVideoFromFile(filename: string, mime: string, srcPath: string, opts?: { album_id?: string; userId?: string; metadata?: object }): Promise<PhotoEntry> {
    return this.store.saveRawPhotoFromFile(filename, mime, srcPath, {
      bucket: 'default',
      album_id: opts?.album_id,
      user_id: opts?.userId,
      metadata: opts?.metadata,
      media_type: 'video',
    })
  }

  getPhotoStatus(id: string): string | null {
    const entry = this.store.find(id)
    return entry?.status ?? null
  }

  // Fresh status + the fields the grid needs to finalize a cell once processing
  // completes (duration only exists after the video worker has run).
  getPhotoMeta(
    id: string,
  ): { status: string; duration: number | null; media_type: string } | null {
    // 含垃圾桶查詢:入庫自動去重會把重複條目送進垃圾桶,但它代表的內容
    // 確實在雲端(保留的那份)— 狀態查詢/上傳驗證點名時回 'duplicate',
    // 前端收掉格子、驗證計入「已在雲端」。
    const entry = (this.store as unknown as { findAny(id: string): PhotoEntry & { deleted_at?: number } }).findAny(id)
    if (!entry || !entry.status) return null
    return {
      status: entry.deleted_at ? 'duplicate' : entry.status,
      duration: entry.duration ?? null,
      media_type: entry.media_type,
    }
  }

  getThumbPath(id: string): string | null {
    return this.store.getThumbPath(id)
  }

  // ── Album Operations ──

  createAlbum(name: string, userId: string | null = null, parentId: string | null = null): Album {
    return this.store.createAlbum(name, userId, parentId)
  }

  getAlbum(id: string): Album | null {
    return this.store.getAlbum(id)
  }

  listAlbums(opts?: { userId?: string; includeUnowned?: boolean }): Album[] {
    return this.store.listAlbums(opts || {})
  }

  updateAlbum(id: string, updates: { name?: string; cover_file_id?: string; parent_id?: string | null }): boolean {
    return this.store.updateAlbum(id, updates)
  }

  deleteAlbum(id: string): boolean {
    return this.store.deleteAlbum(id)
  }

  listPhotosByAlbum(
    albumId: string,
    opts?: { limit?: number; offset?: number; order?: string; sortBy?: string },
  ): PhotoEntry[] {
    return this.store.listPhotosByAlbum(albumId, opts)
  }

  moveToAlbum(fileId: string, albumId: string | null): boolean {
    return this.store.moveToAlbum(fileId, albumId)
  }

  bulkMoveToAlbum(
    photoIds: string[],
    albumId: string,
    opts?: { userId?: string },
  ): { changes: number } {
    return this.store.bulkMoveToAlbum(photoIds, albumId, opts || {})
  }

  listAllPhotos(opts?: { limit?: number; offset?: number; mediaType?: string; order?: string; sortBy?: string; excludeAccounts?: boolean; userId?: string }) {
    return this.store.listAllPhotos(opts)
  }

  updatePhotoNotes(id: string, notes: string | null): boolean {
    return this.store.updatePhotoNotes(id, notes)
  }

  moveToTop(id: string, at?: number): boolean {
    return this.store.moveToTop(id, at)
  }

  renameFile(id: string, filename: string): boolean {
    return this.store.renameFile(id, filename)
  }

  userStats(userId: string): { totalFiles: number; totalBytes: number } {
    return this.store.userStats(userId)
  }

  userMediaCounts(userId: string): Array<{ media_type: string; c: number; b: number }> {
    return this.store.userMediaCounts(userId)
  }

  backfillUserId(userId: string): number {
    return this.store.backfillUserId(userId)
  }

  // ── Accounts (multi-tenant) ──

  createAccount(name: string, opts?: { isAdmin?: boolean }): { account: Account; key: string } {
    return this.store.createAccount(name, opts)
  }

  resolveAccountByKey(key: string): Account | null {
    return this.store.resolveAccountByKey(key)
  }

  getAccount(id: string): Account | null {
    return this.store.getAccount(id)
  }

  listAccounts(): AccountUsage[] {
    return this.store.listAccounts()
  }

  rotateAccountKey(id: string): { key: string } | null {
    return this.store.rotateAccountKey(id)
  }

  countFilesByUser(userId: string): number {
    return this.store.countFilesByUser(userId)
  }

  listFilesByUser(userId: string, opts?: { limit?: number; offset?: number; order?: string }): PhotoEntry[] {
    return this.store.listFilesByUser(userId, opts)
  }

  deleteAccount(id: string, opts?: { wipeFiles?: boolean }): boolean {
    return this.store.deleteAccount(id, opts)
  }

  close(): void {
    this.store.close()
  }

  private migrateFromJson(indexPath: string): void {
    try {
      const raw = readFileSync(indexPath, 'utf-8')
      const data = JSON.parse(raw) as { files: Array<{ id: string; filename: string; mime: string; size: number; uploadedAt: number }> }

      if (!data.files || data.files.length === 0) {
        // Empty index — just rename and move on
        renameSync(indexPath, indexPath + '.bak')
        return
      }

      console.log(`[Pokkit] Migrating ${data.files.length} files from index.json to SQLite...`)

      for (const f of data.files) {
        try {
          this.store.adopt('default', f.filename, f.mime, {
            id: f.id,
            metadata: { migratedFrom: 'index.json', originalUploadedAt: f.uploadedAt },
          })
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err)
          console.warn(`[Pokkit] Skip migrate ${f.id}: ${msg}`)
        }
      }

      renameSync(indexPath, indexPath + '.bak')
      console.log(`[Pokkit] Migration complete. index.json renamed to index.json.bak`)
    } catch (err) {
      console.error('[Pokkit] Migration error:', err)
    }
  }
}
