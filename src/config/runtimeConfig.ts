interface RuntimeConfigShape {
  VITE_EMBY_SERVER_URL?: string
  VITE_DANMAKU_API_URL?: string
  /** 自建 danmu_api 的访问 token（对应它的 TOKEN 环境变量） */
  VITE_DANMAKU_TOKEN?: string
  VITE_APP_VERSION?: string
  VITE_APP_NAME?: string
  VITE_CLIENT_NAME?: string
  VITE_ASSRT_ENABLED?: string
  VITE_ASSRT_PROXY_URL?: string
  VITE_OPENSUBTITLES_ENABLED?: string
  VITE_OPENSUBTITLES_PROXY_URL?: string
  /** 是否启用客户端 libass（JASSUB）渲染 ASS/SSA 字幕，默认开启 */
  VITE_LIBASS_ENABLED?: string
  /** 额外提供给 libass 的字体 URL（逗号分隔）；wasm 内没有系统字体，中文需至少一个 CJK 字体 */
  VITE_LIBASS_FONT_URLS?: string
  /** libass（JASSUB）静态资源目录，默认 /jassub */
  VITE_LIBASS_ASSET_BASE?: string
  /** 是否启用客户端 wasm 软解（libmedia），默认关闭 */
  VITE_LIBMEDIA_ENABLED?: string
  /** libmedia 运行时资源基址（自托管时指向自己的 /player-runtime） */
  VITE_LIBMEDIA_ASSET_BASE?: string
}

declare global {
  interface Window {
    __APP_CONFIG__?: RuntimeConfigShape
  }
}

function getRuntimeValue(key: keyof RuntimeConfigShape): string | undefined {
  const buildValue = import.meta.env[key]?.trim()

  // 开发环境优先使用 Vite 注入的 env，避免浏览器缓存的旧 config.js 覆盖本地调试配置。
  if (import.meta.env.DEV && buildValue) {
    return buildValue
  }

  const runtimeValue = window.__APP_CONFIG__?.[key]?.trim();

  if (runtimeValue) {
    return runtimeValue
  }

  return buildValue || undefined
}

function normalizeOpenSubtitlesProxyUrl(value?: string): string {
  const fallback = '/api/opensubtitles'

  if (!value) {
    return fallback
  }

  const trimmedValue = value.trim()
  if (!trimmedValue) {
    return fallback
  }

  const normalizedPath = trimmedValue.replace(/\/+$/, '')

  if (
    normalizedPath === '/api/v1' ||
    normalizedPath === '/api/v1/subtitles' ||
    normalizedPath.endsWith('/api/v1')
  ) {
    return fallback
  }

  try {
    const url = new URL(trimmedValue, window.location.origin)

    if (
      url.hostname === 'api.opensubtitles.com' ||
      url.pathname === '/api/v1' ||
      url.pathname === '/api/v1/subtitles'
    ) {
      return fallback
    }

    return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
  } catch {
    return normalizedPath
  }
}

function normalizeAssrtProxyUrl(value?: string): string {
  const fallback = '/api/assrt'

  if (!value) {
    return fallback
  }

  const trimmedValue = value.trim()
  if (!trimmedValue) {
    return fallback
  }

  const normalizedPath = trimmedValue.replace(/\/+$/, '')

  try {
    const url = new URL(trimmedValue, window.location.origin)

    if (url.hostname === 'api.assrt.net' || url.pathname === '/v1') {
      return fallback
    }

    return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
  } catch {
    return normalizedPath
  }
}

function parseUrlList(value?: string): string[] {
  if (!value) {
    return []
  }
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

export const runtimeConfig = {
  embyServerUrl: getRuntimeValue('VITE_EMBY_SERVER_URL') || '',
  danmakuApiUrl: getRuntimeValue('VITE_DANMAKU_API_URL') || 'https://api.dandanplay.net',
  danmakuToken: getRuntimeValue('VITE_DANMAKU_TOKEN') || '',
  appVersion: getRuntimeValue('VITE_APP_VERSION') || '1.0.0',
  appName: getRuntimeValue('VITE_APP_NAME') || 'Embience',
  clientName: getRuntimeValue('VITE_CLIENT_NAME') || 'Embience Web',
  assrtEnabled: getRuntimeValue('VITE_ASSRT_ENABLED') === 'true',
  assrtProxyUrl: normalizeAssrtProxyUrl(getRuntimeValue('VITE_ASSRT_PROXY_URL')),
  openSubtitlesEnabled: getRuntimeValue('VITE_OPENSUBTITLES_ENABLED') === 'true',
  openSubtitlesProxyUrl: normalizeOpenSubtitlesProxyUrl(
    getRuntimeValue('VITE_OPENSUBTITLES_PROXY_URL')
  ),
  // 默认开启：只有显式设置成 'false' 才关闭（回退到原来的 VTT 方案）
  libassEnabled: getRuntimeValue('VITE_LIBASS_ENABLED') !== 'false',
  libassFontUrls: parseUrlList(getRuntimeValue('VITE_LIBASS_FONT_URLS')),
  libassAssetBase: (getRuntimeValue('VITE_LIBASS_ASSET_BASE') || '/jassub').replace(/\/+$/, ''),
  // 默认关闭：wasm 软解属于「服务端转不动时」的兜底能力，需要用户显式开启
  libmediaEnabled: getRuntimeValue('VITE_LIBMEDIA_ENABLED') === 'true',
  libmediaAssetBase: (getRuntimeValue('VITE_LIBMEDIA_ASSET_BASE') || '').replace(/\/+$/, ''),
}
