// 站長卡(brand-footer-kit):頁尾放「切版職人」那張卡,推他在推的東西。
// 清單在作品站的 brand.json,改那一份各站就跟著變;這裡在伺服器端拿,寫進 HTML。
// 一開始先用內建的那份,背景每 10 分鐘更新一次,連不到就留著舊的。
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createBrandFooter, createBrandSource } = require('brand-footer-kit') as {
  createBrandFooter: (data: BrandData) => { ownerCard: (o: { currentUrl?: string }) => string; css: () => string }
  createBrandSource: (url: string, o: { fallback: BrandData }) => { get: () => Promise<BrandData> }
}

type BrandData = {
  brand: { name: string; home: string; github?: string }
  owner?: { name: string; bio?: string; avatar?: string; links: { label: string; url: string }[] }
  tools?: { name: string; blurb?: string; url: string }[]
}

const DEFAULT_BRAND_URL = 'https://jeffrey0117.github.io/brand.json'
const CURRENT_URL = 'https://pokkit.pipee.tw/'
const REFRESH_MS = 10 * 60 * 1000

// 作品站連不到時用這份
const FALLBACK: BrandData = {
  brand: { name: '切版職人', home: 'https://jeffrey0117.github.io/' },
  owner: {
    name: '切版職人',
    links: [
      { label: 'Pipee：拖放部署，即時上線', url: 'https://pipee.tw/' },
      { label: '我做的所有東西', url: 'https://jeffrey0117.github.io/' },
    ],
  },
}

function render(data: BrandData): string {
  const footer = createBrandFooter(data)
  const card = footer.ownerCard({ currentUrl: CURRENT_URL })
  return card ? `<style>${footer.css()}</style>${card}` : ''
}

export type OwnerCard = { html: () => string; stop: () => void }

export function startOwnerCard(url = process.env.POKKIT_BRAND_URL || DEFAULT_BRAND_URL): OwnerCard {
  const source = createBrandSource(url, { fallback: FALLBACK })
  let html = render(FALLBACK)
  const refresh = () => {
    source.get().then((data) => { html = render(data) }).catch(() => {})
  }
  refresh()
  const timer = setInterval(refresh, REFRESH_MS)
  timer.unref()
  return { html: () => html, stop: () => clearInterval(timer) }
}
