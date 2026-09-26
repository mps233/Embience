/**
 * 媒体服务器适配工具
 *
 * 用于统一处理 Emby 和 Jellyfin 之间的 API 根路径、认证头和 URL 构造差异。
 */

export type MediaServerType = 'emby' | 'jellyfin'

export interface MediaServerConnection {
  serverUrl: string
  serverType: MediaServerType
}

type QueryValue = string | number | boolean | null | undefined

/**
 * 格式化服务器 URL
 */
export function formatServerUrl(url: string): string {
  return url.trim().replace(/\/$/, '')
}

/**
 * 获取 API 根路径
 */
export function getApiBaseUrl(serverUrl: string, serverType: MediaServerType): string {
  const normalizedUrl = formatServerUrl(serverUrl)

  if (serverType === 'emby' && !normalizedUrl.toLowerCase().endsWith('/emby')) {
    return `${normalizedUrl}/emby`
  }

  return normalizedUrl
}

/**
 * 获取 Authorization 头前缀
 */
export function getAuthorizationScheme(serverType: MediaServerType): 'Emby' | 'MediaBrowser' {
  return serverType === 'jellyfin' ? 'MediaBrowser' : 'Emby'
}

/**
 * 获取 token 头名称
 */
/**
 * ⚠️ 已不再用于 API 请求。
 *
 * 令牌统一放进 `Authorization: Emby ..., Token="..."` 头，原因：
 * 部分服务端（实测 UHD 的 Emby 网关）返回的 Access-Control-Allow-Headers 只放行
 * `Content-Type, Authorization, X-Requested-With, Sec-WebSocket-Protocol, Range`，
 * 带 X-Emby-Token 会让浏览器 CORS 预检失败，表现为所有接口都报 CORS 错误。
 */
export function getTokenHeaderName(serverType: MediaServerType): 'X-Emby-Token' | 'X-MediaBrowser-Token' {
  return serverType === 'jellyfin' ? 'X-MediaBrowser-Token' : 'X-Emby-Token'
}

/**
 * 构造 Emby/Jellyfin 的 Authorization 头。
 *
 * 令牌必须放在这个头里（`Token="..."`），**不要**再用 X-Emby-Token：
 * 浏览器对自定义请求头会先发 CORS 预检，而部分服务端（实测 UHD 的 Emby 网关）
 * 的 Access-Control-Allow-Headers 只放行
 * `Content-Type, Authorization, X-Requested-With, Sec-WebSocket-Protocol, Range`，
 * 因此带 X-Emby-Token 会导致**所有接口**预检失败、页面什么都拉不到。
 */
export function buildAuthorizationHeader(options: {
  serverType: MediaServerType
  client: string
  device: string
  deviceId: string
  version: string
  token?: string
}): string {
  const parts = [
    `Client="${options.client}"`,
    `Device="${options.device}"`,
    `DeviceId="${options.deviceId}"`,
    `Version="${options.version}"`,
  ]

  if (options.token) {
    parts.push(`Token="${options.token}"`)
  }

  return `${getAuthorizationScheme(options.serverType)} ${parts.join(', ')}`
}

/**
 * 获取 token 查询参数名称
 */
export function getTokenQueryParamName(serverType: MediaServerType): 'api_key' | 'ApiKey' {
  return serverType === 'jellyfin' ? 'ApiKey' : 'api_key'
}

/**
 * 获取兼容 Emby/Jellyfin 的 token 查询参数
 */
export function getCompatibleTokenQueryParams(token: string): Record<'api_key' | 'ApiKey', string> {
  return {
    api_key: token,
    ApiKey: token,
  }
}

/**
 * 构建完整 API URL
 */
export function buildApiUrl(
  serverUrl: string,
  path: string,
  serverType: MediaServerType,
  query?: Record<string, QueryValue>
): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const url = new URL(`${getApiBaseUrl(serverUrl, serverType)}${normalizedPath}`)

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value))
      }
    }
  }

  return url.toString()
}

/**
 * 构建带认证查询参数的 API URL
 */
export function buildAuthenticatedApiUrl(
  serverUrl: string,
  path: string,
  token: string,
  serverType: MediaServerType,
  query?: Record<string, QueryValue>
): string {
  return buildApiUrl(serverUrl, path, serverType, {
    ...query,
    ...getCompatibleTokenQueryParams(token),
  })
}

function inferServerTypeFromPayload(payload: unknown): MediaServerType | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null
  }

  const record = payload as Record<string, unknown>
  const productName = String(record.ProductName || record.productName || '')
  const serverName = String(record.ServerName || record.serverName || '')
  const combined = `${productName} ${serverName}`.toLowerCase()

  if (combined.includes('jellyfin')) {
    return 'jellyfin'
  }

  if (combined.includes('emby')) {
    return 'emby'
  }

  // 改名/自建发行版（例如把 ProductName 改成自家名字的 Emby）两个关键词都不匹配，
  // 这里按字段特征判断 —— 否则会被误判成候选里的第一个类型。
  // Emby 独有字段：
  if (
    'HardwareAccelerationRequiresPremiere' in record ||
    'SystemUpdateLevel' in record ||
    'CanSelfUpdate' in record
  ) {
    return 'emby'
  }

  // Jellyfin 独有字段：
  if ('HasPendingRestart' in record || 'CompletedInstallations' in record) {
    return 'jellyfin'
  }

  return null
}

/** /System/Info 的响应至少要像 Emby/Jellyfin 的系统信息（避免把任意 JSON 接口当成媒体服务器） */
function looksLikeSystemInfo(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false
  }
  const record = payload as Record<string, unknown>
  return (
    'ServerName' in record ||
    'ProductName' in record ||
    'Version' in record ||
    'ServerId' in record ||
    'Id' in record
  )
}

/** /Users/Public 的响应必须是用户数组 */
function looksLikePublicUserList(payload: unknown): boolean {
  return Array.isArray(payload)
}

/**
 * 探测媒体服务器类型
 */
export async function detectMediaServer(serverUrl: string): Promise<MediaServerConnection> {
  const normalizedUrl = formatServerUrl(serverUrl)
  const preferEmby = normalizedUrl.toLowerCase().endsWith('/emby')
  const candidates: MediaServerType[] = preferEmby ? ['emby', 'jellyfin'] : ['jellyfin', 'emby']

  for (const serverType of candidates) {
    const apiBaseUrl = getApiBaseUrl(normalizedUrl, serverType)

    const systemInfo = await probeEndpoint(`${apiBaseUrl}/System/Info`)
    if (systemInfo.ok && looksLikeSystemInfo(systemInfo.payload)) {
      return {
        serverUrl: normalizedUrl,
        serverType: inferServerTypeFromPayload(systemInfo.payload) || serverType,
      }
    }

    const publicUsers = await probeEndpoint(`${apiBaseUrl}/Users/Public`)
    if (publicUsers.ok && looksLikePublicUserList(publicUsers.payload)) {
      return {
        serverUrl: normalizedUrl,
        serverType: inferServerTypeFromPayload(publicUsers.payload) || serverType,
      }
    }
  }

  throw new Error('无法识别服务器类型，请确认输入的是有效的 Emby 或 Jellyfin 服务器地址')
}

async function probeEndpoint(
  url: string,
  timeoutMs = 8000
): Promise<{ ok: boolean; payload?: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: controller.signal,
    })

    if (!response.ok) {
      return { ok: false }
    }

    try {
      return {
        ok: true,
        payload: await response.json(),
      }
    } catch {
      // 200 但不是 JSON（例如 SPA 兜底返回 HTML）：不是媒体服务器接口
      return { ok: false }
    }
  } catch {
    // 网络错误 / 被中止（超时）
    return { ok: false }
  } finally {
    clearTimeout(timer)
  }
}
