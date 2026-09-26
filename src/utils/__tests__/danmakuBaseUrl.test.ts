/**
 * 弹幕 API baseUrl 解析测试
 *
 * 背景（真实故障）：客户端原本直接用常量 DANMAKU_API_URL（构建期/环境变量值），
 * 完全绕过了用户在「连接服务」页填写的弹幕服务器，于是永远请求默认的
 * api.dandanplay.net，用户自建实例根本用不上。
 *
 * 另外 danmu_api 的 token 是**路径首段**而不是查询参数/请求头，
 * 拼接规则错了会直接 401，这里一并锁住。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  buildDanmakuBaseUrl,
  DANMAKU_API_URL,
  getDanmakuApiToken,
  getDanmakuApiUrl,
  STORAGE_KEYS,
} from '../constants'
// 用应用自己的写入函数，保证与真实路径一致（getStorageItem 内部是 JSON.parse）
import { setStorageItem } from '../storage'

describe('弹幕服务器地址解析优先级', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('没有本地设置时回落到环境默认值', () => {
    expect(getDanmakuApiUrl()).toBe(DANMAKU_API_URL)
  })

  it('用户在设置页填的地址优先于默认值', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_SERVER_URL, 'https://danmu.example.com')
    expect(getDanmakuApiUrl()).toBe('https://danmu.example.com')
  })

  it('token 同样优先取本地设置', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_TOKEN, 'my-token')
    expect(getDanmakuApiToken()).toBe('my-token')
  })
})

describe('buildDanmakuBaseUrl：token 作为路径首段拼接', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('没有 token 时只返回地址（并去掉尾部斜杠）', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_SERVER_URL, 'https://danmu.example.com/')
    expect(buildDanmakuBaseUrl()).toBe('https://danmu.example.com')
  })

  it('有 token 时拼成 https://host/<token>', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_SERVER_URL, 'https://danmu.tangfan.one')
    setStorageItem(STORAGE_KEYS.DANMAKU_TOKEN, 'abc123')
    expect(buildDanmakuBaseUrl()).toBe('https://danmu.tangfan.one/abc123')
  })

  it('token 两端多余的斜杠与空白会被清理', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_SERVER_URL, 'https://danmu.example.com/')
    setStorageItem(STORAGE_KEYS.DANMAKU_TOKEN, '  /abc123/  ')
    expect(buildDanmakuBaseUrl()).toBe('https://danmu.example.com/abc123')
  })

  it('token 含特殊字符时会被 URL 编码（避免路径被拆开）', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_SERVER_URL, 'https://danmu.example.com')
    setStorageItem(STORAGE_KEYS.DANMAKU_TOKEN, 'a b/c')
    expect(buildDanmakuBaseUrl()).toBe('https://danmu.example.com/a%20b%2Fc')
  })

  it('带子路径的反代地址也能正确拼接', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_SERVER_URL, 'https://example.com/danmu')
    setStorageItem(STORAGE_KEYS.DANMAKU_TOKEN, 'tok')
    expect(buildDanmakuBaseUrl()).toBe('https://example.com/danmu/tok')
  })

  it('地址为空时返回空串，不产生 "/token" 这种坏地址', () => {
    setStorageItem(STORAGE_KEYS.DANMAKU_SERVER_URL, '   ')
    setStorageItem(STORAGE_KEYS.DANMAKU_TOKEN, 'abc')
    expect(buildDanmakuBaseUrl()).toBe('')
  })
})
