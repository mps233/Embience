#!/usr/bin/env node
/**
 * 播放器运行时资源同步
 *
 * 为什么需要这个脚本：
 *   JASSUB（libass wasm）与 libmedia（FFmpeg wasm 软解）都由 Emscripten 产出，
 *   它们的 worker/glue 里含 BigInt 等 ES2020 语法，而本项目 build.target = 'es2015'
 *   （为了兼容更老的浏览器/电视盒子），一旦走打包器就会构建失败。
 *   因此这些资源必须以**静态文件**形式自托管，由前端按 URL 直接加载
 *   —— 这也是 uhdnow 等站点的实际做法（它自托管 /jassub/<版本>/ 与 /wasm/）。
 *
 * 用法：
 *   node tools/sync-player-runtime.mjs --jassub               # 从 node_modules 复制 jassub 资源（默认）
 *   node tools/sync-player-runtime.mjs --jassub --libmedia    # 额外下载 libmedia 运行时可子集
 *   node tools/sync-player-runtime.mjs --only-simd            # libmedia 只取 -simd 变体（推荐）
 *
 * 许可证提醒：
 *   - jassub 的 JS 层为 MIT，但打包进 wasm 的 FreeType/FriBidi 等为 FTL/LGPL 等，
 *     再分发前请阅读 node_modules/jassub/LICENSE。
 *   - libmedia 的 JS 层为 LGPL-3.0-or-later，但其预编译解码器 wasm 使用
 *     `--enable-gpl --enable-version3` 构建（GPLv3-or-later）。
 *     自托管这些 wasm 等于在你的部署里分发 GPL 软件，请自行确认合规性。
 *     不下载 libmedia 时，前端会走官方 jsDelivr 兜底地址（同样受上述许可约束）。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PUBLIC_DIR = join(ROOT, 'public')

const args = new Set(process.argv.slice(2))
const wantJassub = args.has('--jassub') || args.size === 0 || (!args.has('--libmedia') && !args.has('--only-simd'))
const wantLibmedia = args.has('--libmedia')
const onlySimd = args.has('--only-simd')
const quiet = args.has('--quiet')

function log(...parts) {
  if (!quiet) {
    console.log('[player-runtime]', ...parts)
  }
}

function ensureDir(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
}

function copyIfChanged(from, to) {
  if (!existsSync(from)) {
    throw new Error(`源文件不存在：${from}`)
  }
  if (existsSync(to)) {
    const a = statSync(from)
    const b = statSync(to)
    if (a.size === b.size) {
      const same = createHash('sha256').update(readFileSync(from)).digest('hex') ===
        createHash('sha256').update(readFileSync(to)).digest('hex')
      if (same) {
        return false
      }
    }
  }
  ensureDir(dirname(to))
  copyFileSync(from, to)
  return true
}

// ---------------------------------------------------------------------------
// 1) JASSUB（libass）静态资源
// ---------------------------------------------------------------------------
/**
 * 用 esbuild 把 jassub 预打包成一个自托管的 ESM 文件。
 *
 * 为什么必须这么做（而不是直接 import 'jassub'）：
 *   jassub.js 内部有一句 `new Worker(new URL('./worker/worker.js', import.meta.url))`，
 *   Vite/Rollup 会**静态识别这个模式**并把 worker 当作独立入口打包；
 *   而该 worker 是 Emscripten 产物（含 BigInt 等 ES2020 语法），
 *   在 build.target='es2015' 下 esbuild 会直接报错、构建失败。
 *   预打包成静态资源后，前端用动态 import 加载，完全不经过应用构建管线。
 */
async function bundleJassub(target) {
  const entry = join(ROOT, 'node_modules', 'jassub', 'dist', 'jassub.js')
  if (!existsSync(entry)) {
    return
  }

  const { build } = await import('esbuild')
  await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    // jassub 自身要求 Chrome 91+ / Safari 16.4+（SIMD），给 es2020 足够且不牵连应用其它部分
    target: 'es2020',
    minify: true,
    outfile: join(target, 'jassub.bundle.js'),
    logLevel: 'silent',
  })
  log('jassub 已预打包为 public/jassub/jassub.bundle.js')
}

function syncJassub() {
  const dist = join(ROOT, 'node_modules', 'jassub', 'dist')
  if (!existsSync(dist)) {
    log('未找到 node_modules/jassub，跳过（请先 npm install）')
    return
  }

  const target = join(PUBLIC_DIR, 'jassub')
  ensureDir(target)

  const files = [
    ['wasm/jassub-worker.js', 'jassub-worker.js'],
    ['wasm/jassub-worker.wasm', 'jassub-worker.wasm'],
    ['wasm/jassub-worker-modern.wasm', 'jassub-worker-modern.wasm'],
    ['default.woff2', 'default.woff2'],
  ]

  let copied = 0
  files.forEach(([from, to]) => {
    if (copyIfChanged(join(dist, from), join(target, to))) {
      copied += 1
    }
  })

  return bundleJassub(target).then(() => {
    log(`jassub 资源已同步到 public/jassub（更新 ${copied} 个文件）`)
  })
}

// ---------------------------------------------------------------------------
// 2) libmedia（wasm 软解）运行时 —— 可选，默认走 CDN
// ---------------------------------------------------------------------------
const LIBMEDIA_VERSION = 'v1.3.1'

/**
 * 可用的产物来源（按顺序尝试）。
 *
 * 现实情况（实测，2026-09）：
 *   - jsDelivr：仓库包体超过 50 MB 限制，会随机对部分文件返回 403
 *     （提示 "Package size exceeded the configured limit of 50 MB"）；
 *   - raw.githubusercontent：dist 只提交了一部分文件（truehd 等缺失，404）；
 *   - 作者自己的 gh-pages：同样不全（truehd 404）。
 *   因此这里逐个源回退，并把「所有源都取不到」的文件明确列出来。
 */
const LIBMEDIA_SOURCES = [
  `https://cdn.jsdelivr.net/gh/zhaohappy/libmedia@${LIBMEDIA_VERSION}/dist`,
  `https://zhaohappy.github.io/libmedia/dist`,
  `https://raw.githubusercontent.com/zhaohappy/libmedia/${LIBMEDIA_VERSION}/dist`,
]

/** 只需要覆盖实际会遇到的编码，避免把 63 MiB 全量拖下来 */
const DECODER_SUBSET = [
  'h264',
  'hevc',
  'av1',
  'vp9',
  'aac',
  'ac3',
  'eac3',
  // 注意：文件名用的是 FFmpeg 的解码器名，DTS 是 dca、TrueHD 是 truehd
  'dca',
  'truehd',
  'flac',
  'opus',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 下载单个文件，带重试。
 *
 * 注意：jsDelivr 在短时间内连续请求会返回 403（限流），不是文件不存在，
 * 因此 403/429/5xx 都按可重试处理，并逐步退避。
 */
async function download(url, to, attempt = 0) {
  const response = await fetch(url)
  if (!response.ok) {
    const retryable = response.status === 403 || response.status === 429 || response.status >= 500
    if (retryable && attempt < 3) {
      await sleep(1500 * (attempt + 1))
      return download(url, to, attempt + 1)
    }
    throw new Error(`下载失败 ${response.status}：${url}`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  ensureDir(dirname(to))
  writeFileSync(to, buffer)
  await sleep(250)
  return buffer.length
}

async function syncLibmedia() {
  const target = join(PUBLIC_DIR, 'player-runtime')
  ensureDir(target)

  const suffix = onlySimd ? '-simd' : '-simd'
  const files = [
    ...[...DECODER_SUBSET].map((codec) => `decode/${codec}${suffix}.wasm`),
    `resample/resample${suffix}.wasm`,
    `stretchpitch/stretchpitch${suffix}.wasm`,
    `scale/scale${suffix}.wasm`,
  ]

  const decoderBundle = 'decode/decoder.js'

  let total = 0
  const manifest = []
  const failed = []

  // libmedia 的 wasm 与 JS 都自托管时才算完全离线；这里只取解码器与辅助库，
  // avplayer 的 JS 仍由前端从 CDN 动态加载（也可用 --with-avplayer 一并下载）。
  for (const file of files) {
    const to = join(target, file)
    let saved = false
    let lastError = ''

    for (const base of LIBMEDIA_SOURCES) {
      const url = `${base}/${file}`
      try {
        const size = await download(url, to)
        total += size
        manifest.push({ file, size, url })
        log(`  ↓ ${file} (${(size / 1024).toFixed(0)} KiB)`)
        saved = true
        break
      } catch (error) {
        lastError = error.message
      }
    }

    if (!saved) {
      failed.push({ file, error: lastError })
      log(`  ✗ ${file} —— 所有源都取不到（${lastError}）`)
    }
  }

  if (args.has('--with-avplayer')) {
    for (const base of LIBMEDIA_SOURCES) {
      try {
        const url = `${base}/avplayer/avplayer.js`
        const size = await download(url, join(target, 'avplayer/avplayer.js'))
        total += size
        manifest.push({ file: 'avplayer/avplayer.js', size, url })
        log(`  ↓ avplayer/avplayer.js (${(size / 1024).toFixed(0)} KiB)`)
        break
      } catch (error) {
        log(`  ✗ avplayer.js @ ${base} —— ${error.message}`)
      }
    }
  }

  writeFileSync(
    join(target, 'MANIFEST.json'),
    JSON.stringify(
      {
        sources: LIBMEDIA_SOURCES,
        version: LIBMEDIA_VERSION,
        generatedAt: new Date().toISOString(),
        note: '预编译解码器 wasm 使用 --enable-gpl --enable-version3 构建，属 GPLv3-or-later，自托管即分发',
        files: manifest,
        unavailable: failed,
      },
      null,
      2
    )
  )

  log(`libmedia 运行时已同步到 public/player-runtime（共 ${(total / 1024 / 1024).toFixed(2)} MiB）`)
  if (failed.length > 0) {
    log(`⚠️ 有 ${failed.length} 个解码器在所有公开源上都取不到：`)
    failed.forEach((item) => log(`   - ${item.file}`))
    log('   影响：这些编码无法客户端软解（会上报错误并自动回退原生播放）')
  }
  if (!args.has('--with-avplayer')) {
    log('提示：未下载 avplayer.js，前端将从 jsDelivr 动态加载；用 --with-avplayer 可完全自托管')
  }
  void decoderBundle
}

async function main() {
  if (wantJassub) {
    await syncJassub()
  }
  if (wantLibmedia) {
    await syncLibmedia()
  }
}

main().catch((error) => {
  console.error('[player-runtime] 同步失败：', error.message)
  process.exitCode = 1
})
