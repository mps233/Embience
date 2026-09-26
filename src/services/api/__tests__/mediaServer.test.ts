/**
 * 媒体服务器类型探测测试
 *
 * 背景（真实故障）：用户把 Embience 指向一个「改名后的 Emby」服务端时：
 *   - /System/Info 返回 200，但 ProductName 是自家名字（既不含 "emby" 也不含 "jellyfin"）
 *   - /Users/Public 被网关锁住，返回 401 {"error":"missing token"}
 * 旧实现的两个问题：
 *   1. 类型判断失败后回退到候选里的第一个（jellyfin），把 Emby 认成 Jellyfin；
 *   2. 探测只看 HTTP 200，不校验响应体 —— 任何返回 200 的站点都能"伪装"成媒体服务器
 *      （probeEndpoint 里 json() 失败还会返回 ok:true）。
 * 这里把关键场景固化成回归测试。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAuthorizationHeader, detectMediaServer } from '../mediaServer'

/** 构造一个最小的 Response 替身 */
function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as unknown as Response
}

function htmlResponse(status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON')
    },
  } as unknown as Response
}

function unauthorized(body: unknown = { error: 'missing token' }) {
  return jsonResponse(body, 401)
}

/** 真实抓取到的 UHD（改名后的 Emby 4.9.3）响应，字段裁剪过 */
const UHD_SYSTEM_INFO = {
  SystemUpdateLevel: 'Release',
  OperatingSystemDisplayName: 'Linux',
  SupportsLibraryMonitor: true,
  HardwareAccelerationRequiresPremiere: true,
  WakeOnLanInfo: [],
  LocalAddress: 'https://v1.uhdnow.com',
  ServerName: 'UHD',
  Version: '4.9.3.0',
  Id: 'UHD',
  ServerId: 'UHD',
  StartupWizardCompleted: true,
  ProductName: 'UHD Media Server',
}

const JELLYFIN_PUBLIC_USERS = [{ Name: 'demo', Id: '4ed1b8b42a7c4ea682f0fe5d08d4e278' }]

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('detectMediaServer：类型识别', () => {
  it('改名后的 Emby（ProductName 不含 emby 关键词）应识别为 emby', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/System/Info')) {
          return jsonResponse(UHD_SYSTEM_INFO)
        }
        return unauthorized()
      })
    )

    const connection = await detectMediaServer('https://v1.uhdnow.com')
    expect(connection.serverType).toBe('emby')
    expect(connection.serverUrl).toBe('https://v1.uhdnow.com')
  })

  it('标准 Jellyfin（/System/Info 需要鉴权 → 退回 /Users/Public）识别为 jellyfin', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/System/Info')) {
          return unauthorized({ error: 'Unauthorized' })
        }
        if (url.endsWith('/Users/Public')) {
          return jsonResponse(JELLYFIN_PUBLIC_USERS)
        }
        return jsonResponse({}, 404)
      })
    )

    const connection = await detectMediaServer('https://demo.jellyfin.org/stable')
    expect(connection.serverType).toBe('jellyfin')
  })

  it('ProductName 明确写着 Emby 时识别为 emby', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/System/Info')
          ? jsonResponse({ ProductName: 'Emby Server', ServerName: 'home', Version: '4.8.0.0' })
          : unauthorized()
      )
    )

    const connection = await detectMediaServer('https://emby.example.com')
    expect(connection.serverType).toBe('emby')
  })

  it('200 但返回 HTML 的站点不应被当成媒体服务器', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => htmlResponse()))

    await expect(detectMediaServer('https://example.com')).rejects.toThrow('无法识别服务器类型')
  })

  it('200 但返回无关 JSON 的接口不应被当成媒体服务器', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/System/Info') ? jsonResponse({ hello: 'world' }) : jsonResponse({ ok: true })
      )
    )

    await expect(detectMediaServer('https://api.example.com')).rejects.toThrow('无法识别服务器类型')
  })

  it('全部请求失败（网络不可达）时抛出可识别的错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      })
    )

    await expect(detectMediaServer('https://unreachable.invalid')).rejects.toThrow('无法识别服务器类型')
  })
})

describe('Authorization 头构造（令牌必须放在这里）', () => {
  const base = {
    client: 'Embience Web',
    device: 'macOS',
    deviceId: 'device-1',
    version: '1.0.0',
  }

  it('Emby 用 Emby scheme，并把令牌放进 Token 字段', () => {
    const header = buildAuthorizationHeader({
      ...base,
      serverType: 'emby',
      token: 'abc123',
    })

    expect(header.startsWith('Emby ')).toBe(true)
    expect(header).toContain('Client="Embience Web"')
    expect(header).toContain('Token="abc123"')
  })

  it('Jellyfin 用 MediaBrowser scheme', () => {
    const header = buildAuthorizationHeader({
      ...base,
      serverType: 'jellyfin',
      token: 'abc123',
    })

    expect(header.startsWith('MediaBrowser ')).toBe(true)
    expect(header).toContain('Token="abc123"')
  })

  it('不带令牌时不出现 Token 字段（用于 /Users/Public 这类免鉴权请求）', () => {
    const header = buildAuthorizationHeader({ ...base, serverType: 'emby' })

    expect(header).not.toContain('Token=')
  })

  it('不再产生 X-Emby-Token —— 它会被部分服务端的 CORS 白名单拒绝', () => {
    // 真实故障：UHD 的 Emby 网关只放行
    // Content-Type, Authorization, X-Requested-With, Sec-WebSocket-Protocol, Range
    const header = buildAuthorizationHeader({ ...base, serverType: 'emby', token: 'abc123' })

    expect(header.toLowerCase()).not.toContain('x-emby-token')
    expect(header.toLowerCase()).not.toContain('x-mediabrowser-token')
  })
})
