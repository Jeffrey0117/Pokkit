import type { PokkitConfig } from './config.js'
import type { Storage } from './storage.js'
import { checkPremium } from './subscription.js'

// 貼圖常見的格式。storage.isImage 是「要不要進相片處理」,不含 GIF,不能拿來用
const EMBED_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])

interface EmbedEntry {
  mime?: string | null
  user_id?: string | null
}

/**
 * 這張圖能不能貼在別的網站上:Pro 會員的圖可以,其他照舊擋外連。
 * 只開放圖片 —— 影片與檔案被別站嵌走,吃的是家用頻寬。
 */
export async function mayEmbed(entry: EmbedEntry | null | undefined, storage: Storage, config: PokkitConfig): Promise<boolean> {
  const owner = entry?.user_id
  const mime = String(entry?.mime ?? '').toLowerCase().split(';')[0].trim()
  if (!owner || !EMBED_TYPES.has(mime)) return false
  const email = storage.moderation.profileEmail(owner) ?? ''
  return (await checkPremium(email, owner, config.premiumUserIds)).isPremium
}
