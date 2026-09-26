/**
 * 弹幕客户端取弹幕的边界测试
 *
 * 重点：danmu_api 在「该集没有弹幕」时返回 404 + {count:0, comments:[]}
 * （见其 apis/dandan-api.js），必须按空列表处理。
 * 若当错误抛出，界面会显示"加载失败"，而正确表现是"暂无弹幕"。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDanmakuClient } from '../danmakuClient'

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 404 ? 'Not Found' : 'OK',
    json: async () => payload,
  } as unknown as Response
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DanmakuApiClient.getDanmaku', () => {
  it('404 视为「该集没有弹幕」，返回空列表而不是抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ count: 0, comments: [] }, 404)))
    const client = createDanmakuClient({ baseUrl: 'https://danmu.example.com' })

    await expect(client.getDanmaku('ep-1')).resolves.toEqual([])
  })

  it('200 且有弹幕时正常解析 p/m 字段', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          count: 1,
          comments: [{ p: '12.5,1,16777215,user1', m: '测试弹幕' }],
        })
      )
    )
    const client = createDanmakuClient({ baseUrl: 'https://danmu.example.com' })

    const list = await client.getDanmaku('ep-1')
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ time: 12.5, type: 'scroll', text: '测试弹幕' })
  })

  it('401 仍然抛错（token/地址配错要能被发现）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ errorCode: 401, errorMessage: 'Unauthorized' }, 401))
    )
    const client = createDanmakuClient({ baseUrl: 'https://danmu.example.com' })

    await expect(client.getDanmaku('ep-1')).rejects.toThrow('401')
  })

  it('token 作为路径首段拼接（danmu_api 的约定）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ count: 0, comments: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const client = createDanmakuClient({ baseUrl: 'https://danmu.example.com/MyToken' })

    await client.getDanmaku('ep-1')
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://danmu.example.com/MyToken/api/v2/comment/ep-1?format=json'
    )
  })
})
