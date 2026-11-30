/**
 * 跨页面共享的视觉常量。
 *
 * 抽出来的目的：同一套样式在多处手抄后必然逐渐漂移（本次统一前，
 * 搜索页与收藏页的类型筛选胶囊各写了一份，选中态还不一致）。
 * 颜色一律引用 src/index.css 里定义的语义类，不写死 hex。
 */

/**
 * 类型筛选胶囊（全部 / 电影 / 电视剧 / 音乐）。
 *
 * 选中与未选中都保留 1px border，避免切换时盒子尺寸跳动；
 * 选中态走主题色，未选中态为中性白。
 */
export const FILTER_BASE =
  'rounded-lg border px-4 py-2 text-sm font-medium transition-all duration-200'
export const FILTER_ACTIVE = 'border-theme/40 bg-theme/15 text-theme'
export const FILTER_IDLE =
  'border-white/[0.12] bg-white/[0.04] text-white/85 hover:bg-white/[0.08]'

export const filterClass = (active: boolean) =>
  `${FILTER_BASE} ${active ? FILTER_ACTIVE : FILTER_IDLE}`
