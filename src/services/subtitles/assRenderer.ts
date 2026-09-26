/**
 * ASS / SSA 字幕渲染（libass via JASSUB）
 *
 * 背景：
 *   原实现把 ASS 交给 `<track>`，而浏览器只认 WebVTT，所以走了两步有损转换：
 *     1. 服务端把 .ass 转成 .vtt（videoService.buildSubtitleDeliveryUrl 主动改写扩展名）
 *     2. 前端 convertAssToVtt() 再把 `{}` 覆盖标签全部删掉
 *   结果是字幕组的特效、定位、字体、卡拉OK全部丢失。
 *
 *   Jellyfin Web 与 Emby Web 的做法都是「客户端用 libass wasm 渲染 ASS/SSA」，
 *   并把 DeviceProfile 里的 ass/ssa 声明为 External 以避免服务端烧录
 *   （烧录 = 视频重编码 + 字幕叠加，是最贵的转码形态）。
 *   本模块即为此实现，默认挂在原生 `<video>` 上，不改变播放管线。
 *
 * 已知限制（务必知悉）：
 *   - libass 跑在 wasm 里，**没有系统字体**。如果不提供字体，中文/日文字幕会显示为豆腐块。
 *     因此这里会尽力收集：服务端 fallback 字体 + 运行时配置的字体 URL。
 *   - JASSUB 多线程依赖 SharedArrayBuffer（需要 COOP/COEP 响应头），
 *     不具备时自动降级单线程，功能不受影响。
 *   - jassub 的 npm 包声明为复合许可（JS 为 MIT，打包进 wasm 的 FreeType/FriBidi 等
 *     为 FTL/LGPL 等），再分发前请阅读其 LICENSE。
 */
import { runtimeConfig } from '@/config/runtimeConfig'

/**
 * JASSUB 静态资源目录（由 tools/sync-player-runtime.mjs 同步到 public/jassub）。
 *
 * 为什么不用打包器 import：
 *   jassub 的 worker 是 Emscripten 产物，含 BigInt 等 ES2020 语法，
 *   而本项目 build.target = 'es2015'，走打包会直接构建失败。
 *   自托管静态文件是正解（uhdnow 也是自托管 /jassub/<版本>/）。
 */
const DEFAULT_JASSUB_ASSET_BASE = '/jassub'

export function resolveJassubAssetUrls(base?: string): {
  workerUrl: string
  wasmUrl: string
  modernWasmUrl: string
  defaultFontUrl: string
} {
  const normalized = (base || DEFAULT_JASSUB_ASSET_BASE).replace(/\/+$/, '')

  return {
    workerUrl: `${normalized}/jassub-worker.js`,
    wasmUrl: `${normalized}/jassub-worker.wasm`,
    modernWasmUrl: `${normalized}/jassub-worker-modern.wasm`,
    defaultFontUrl: `${normalized}/default.woff2`,
  }
}

/** 需要 libass 渲染的字幕编码 */
export const LIBASS_CODECS = ['ass', 'ssa'] as const

export interface AssRendererOptions {
  video: HTMLVideoElement
  /** 与 subUrl 二选一 */
  subContent?: string
  /** 与 subContent 二选一 */
  subUrl?: string
  /** 附加字体（URL 列表），通常来自服务端 fallback 字体与运行时配置 */
  fonts?: string[]
  /** 字幕延迟（秒，正数 = 字幕更晚出现，与播放器 UI 语义一致） */
  delaySeconds?: number
  maxRenderHeight?: number
  signal?: AbortSignal
}

export interface AssRendererHandle {
  readonly engine: 'libass'
  /** 设置字幕延迟（秒，正数 = 更晚出现） */
  setDelaySeconds(seconds: number): void
  /** 视频尺寸/布局变化后调用 */
  resize(): void
  destroy(): void
  readonly destroyed: boolean
}

/** 判断某个字幕编码是否应该走 libass 渲染 */
export function shouldUseLibassRenderer(codec?: string, enabled = true): boolean {
  if (!enabled) {
    return false
  }
  const normalized = (codec || '').trim().toLowerCase()
  return (LIBASS_CODECS as readonly string[]).includes(normalized)
}

/**
 * 把播放器 UI 的字幕延迟映射为 JASSUB 的 timeOffset。
 *
 * JASSUB 内部是 `renderer._draw(mediaTime + timeOffset)`：
 * timeOffset 为正会让渲染时间「提前」，即字幕更早出现。
 * 而 UI 上的「字幕延迟 +0.5s」表示字幕更晚出现，因此符号相反。
 */
export function resolveJassubTimeOffset(delaySeconds: number): number {
  if (!Number.isFinite(delaySeconds) || delaySeconds === 0) {
    // 注意归一化 -0：Object.is(-0, 0) 为 false，会污染后续比较
    return 0
  }
  return -delaySeconds
}

/**
 * 解析服务端 `/FallbackFont/Fonts` 的返回体。
 *
 * 各版本服务端返回形状不一致，这里都兜住：
 *   ["Font.ttf"]                        → ["Font.ttf"]
 *   [{ Name: "Font.ttf" }]              → ["Font.ttf"]
 *   { Fonts: ["Font.ttf"] }             → ["Font.ttf"]
 *   其他                                → []
 */
export function parseFallbackFontList(payload: unknown): string[] {
  if (!payload) {
    return []
  }

  let list: unknown = payload
  if (typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>
    list = record.Fonts ?? record.fonts ?? []
  }

  if (!Array.isArray(list)) {
    return []
  }

  return list
    .map((item) => {
      if (typeof item === 'string') {
        return item.trim()
      }
      if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>
        const name = record.Name ?? record.name ?? record.FileName ?? record.fileName
        return typeof name === 'string' ? name.trim() : ''
      }
      return ''
    })
    .filter((name) => name.length > 0)
}

/** 构造单个 fallback 字体文件的下载地址（仅在路径中含特殊字符时编码） */
export function buildFallbackFontUrl(
  serverUrl: string,
  fontName: string,
  apiKey?: string
): string {
  const base = serverUrl.replace(/\/+$/, '')
  const encodedName = fontName
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const url = `${base}/FallbackFont/Fonts/${encodedName}`
  return apiKey ? `${url}?api_key=${encodeURIComponent(apiKey)}` : url
}

/** 合并去重字体列表（服务端字体优先，随后是运行时配置） */
export function mergeFontSources(...sources: Array<string[] | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []

  sources.forEach((source) => {
    ;(source || []).forEach((url) => {
      const trimmed = url?.trim()
      if (!trimmed || seen.has(trimmed)) {
        return
      }
      seen.add(trimmed)
      result.push(trimmed)
    })
  })

  return result
}

/**
 * 拉取服务端 fallback 字体列表。
 * 任何失败都退化为空数组（不阻塞字幕渲染）。
 */
export async function fetchServerFallbackFonts(options: {
  serverUrl: string
  apiKey?: string
  signal?: AbortSignal
}): Promise<string[]> {
  const { serverUrl, apiKey, signal } = options
  if (!serverUrl) {
    return []
  }

  const base = serverUrl.replace(/\/+$/, '')
  const url = apiKey
    ? `${base}/FallbackFont/Fonts?api_key=${encodeURIComponent(apiKey)}`
    : `${base}/FallbackFont/Fonts`

  try {
    const response = await fetch(url, { signal })
    if (!response.ok) {
      return []
    }
    const payload = await response.json()
    return parseFallbackFontList(payload).map((name) =>
      buildFallbackFontUrl(base, name, apiKey)
    )
  } catch {
    return []
  }
}

/**
 * 创建 libass 字幕渲染器。
 *
 * 失败时返回 null（调用方应回退到原有的 VTT 方案），不抛异常。
 */
export async function createAssRenderer(
  options: AssRendererOptions
): Promise<AssRendererHandle | null> {
  const { video, subContent, subUrl, fonts, delaySeconds = 0, maxRenderHeight = 1080, signal } = options

  if (!subContent && !subUrl) {
    return null
  }

  if (typeof Worker === 'undefined') {
    return null
  }

  try {
    // 运行时加载自托管的 jassub 预打包产物（见 tools/sync-player-runtime.mjs）。
    // 不走应用构建管线：jassub 内部的 worker 会触发打包器静态分析，
    // 与 build.target='es2015' 冲突。
    const moduleUrl = `${(runtimeConfig.libassAssetBase || DEFAULT_JASSUB_ASSET_BASE).replace(/\/+$/, '')}/jassub.bundle.js`
    const module = (await import(/* @vite-ignore */ moduleUrl)) as {
      default: new (options: Record<string, unknown>) => {
        ready: Promise<void>
        timeOffset: number
        resize(forceRepaint?: boolean): Promise<void>
        destroy(): void
      }
    }
    if (signal?.aborted) {
      return null
    }

    const JASSUB = module.default
    const assetUrls = resolveJassubAssetUrls(runtimeConfig.libassAssetBase)

    const instance = new JASSUB({
      video,
      // 二选一：文本内容优先（例如在线字幕搜索得到的 ASS 文本）
      ...(subContent ? { subContent } : { subUrl: subUrl as string }),
      workerUrl: assetUrls.workerUrl,
      wasmUrl: assetUrls.wasmUrl,
      modernWasmUrl: assetUrls.modernWasmUrl,
      // 顺序即优先级：服务端 fallback 字体在前，运行时配置在后
      fonts: mergeFontSources(fonts, [assetUrls.defaultFontUrl]),
      // 不查询本地字体（需要 Local Font Access 权限，且国内浏览器支持差）
      queryFonts: false,
      prescaleFactor: 0.8,
      prescaleHeightLimit: 1080,
      maxRenderHeight,
      libassMemoryLimit: 64,
      libassGlyphLimit: 128,
      timeOffset: resolveJassubTimeOffset(delaySeconds),
      debug: false,
    })

    await instance.ready

    if (signal?.aborted) {
      instance.destroy()
      return null
    }

    let destroyed = false

    return {
      engine: 'libass',
      get destroyed() {
        return destroyed
      },
      setDelaySeconds(seconds: number) {
        if (destroyed) {
          return
        }
        instance.timeOffset = resolveJassubTimeOffset(seconds)
      },
      resize() {
        if (destroyed) {
          return
        }
        void instance.resize(true)
      },
      destroy() {
        if (destroyed) {
          return
        }
        destroyed = true
        try {
          instance.destroy()
        } catch {
          // 忽略销毁期异常（worker 可能已被浏览器回收）
        }
      },
    }
  } catch (error) {
    console.warn('[字幕] libass 渲染器初始化失败，将回退到 VTT 方案', error)
    return null
  }
}
