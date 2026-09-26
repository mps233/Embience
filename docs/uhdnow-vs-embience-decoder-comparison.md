# uhdnow 的「客户端 wasm 解码」 vs Embience 的「服务端转码」

> 结论基于三类证据：① `/Users/miaopasi/Downloads/uhdnow-wasm` 镜像的**逐字节校验 + wasm 导入/导出表解析**；② 站点真实前端 bundle（`reference/site-play-chunk.js`、`site-avplayer-chunk.js`）的**反混淆实证**；③ 线上 `www.uhdnow.com` 的**实时 HEAD/下载比对**。
> 报告日期：2026-09-26 · 对照代码：Embience 工作区 `main`（`e5cb15b`）

---

## 0. 结论速览

1. **它下载的是"解码器"，不是"编码器"。** 站点 `/wasm/encode/*`（x264/x265/aac/mp3lame…）51 个路径实测全 404，站点只部署了解码侧。
2. **首播真正的大头不是解码器。** 实测：解码器 4 个文件合计 **2.12 MiB**；字幕渲染器 + 字体合计 **8.01 MiB**。你看到"下载编码器"，体感延迟里 79% 来自 Noto CJK 字体和 libass wasm。
3. **在它自己的场景里，它那套是正解，而且做得相当克制**：按需下、懒加载、`immutable` 缓存一年、`saveData` 时跳过、WebCodecs 硬解优先 / wasm 软解兜底。
   - 但有个它自己承认的代价：站点代码里 `mse` 标为"HDR 直通"，`webcodecs` 与 `wasm` 都标为"canvas/SDR 输出"——**除了原生直连，其余路径全部掉 HDR**。
4. **在你的场景里，整体照搬是负收益。** Embience 是 Emby/Jellyfin 客户端，服务端本来就会转码；换成 libmedia 内核意味着重写你现有的 `videoService.ts`(2154 行) + `VideoPlayer.tsx`(1992 行) 的时间轴、轨道、字幕、弹幕接线，换来的核心收益只有"省服务端 CPU"一条。
5. **真正值得抄的是三件低成本的事**（按性价比排序）：
   - ① 用 `VideoDecoder.isConfigSupported()` / `MediaCapabilities.decodingInfo()` 做**能力探测**，替代现在"声明式 DirectPlay + 失败再回退"的试错（站点就是这么干的，见 §1.3）；
   - ② 字幕改用 **JASSUB / libass**（MIT，2026-09 仍在维护，直接叠在原生 `<video>` 上，不动播放管线）——你现在把 ASS 的 `{}` 覆盖标签**全部删掉**了（`subtitleFormatService.ts:116`）；
   - ③ 预取策略（只在你确实有本地资源要下载时才有意义）。
6. **什么时候才该上它那套**：媒体源是 STRM / 直链 / 网盘（服务端转码不可靠或压根没能力）、或用户群普遍是弱 NAS + 桌面浏览器。否则不上。
7. **如果真要上：别自己拼那些 wasm**，直接用 libmedia。原因见 §1.4。
   - ⚠️ 但先读 **§8 二次核实更新**：那里有三条会改变决策的发现（解码器 wasm 是 **GPLv3**、**CORS 硬要求**正好命中 STRM、构建链要改造），以及一条好消息（**1080p HEVC 10bit 软解正是它的默认甜点区**）。

---

## 1. 先钉事实：那份镜像到底是什么

### 1.1 体积与构成（实测）

| 类别 | 文件数 | 体积 | 说明 |
|---|---|---|---|
| `decode/*.wasm` | 105 | 60.17 MiB | 35 种编码 × 3 变体（`-simd` / `-atomic` / 无后缀） |
| `resample` + `scale` + `stretchpitch` | 9 | 2.98 MiB | swresample / swscale / 变速不变调，各 3 变体 |
| `jassub/` | 7 | 4.69 MiB | libass 渲染器（worker JS + wasm + 兜底字体） |
| `fonts/` | 6 | 13.22 MiB | Noto CJK 子集等（最大单文件 NotoSansCJKsc-Regular 5.72 MiB） |
| 合计 | 127 实体文件 | **81.06 MiB** | 另有 51 个 `encode/*` 记录为 404（未部署） |

### 1.2 身份实证：FFmpeg 软解 + 站点私有 ABI

- `decode/hevc-simd.wasm` 内含 `libavcodec/hevcdec.c` 等源文件路径字符串 → FFmpeg 软解；`av1*.wasm` 内含 `dav1d AV1 decoder by VideoLAN`；`vp8/vp9*.wasm` 内含 `--enable-vp8 --enable-vp9 -msimd128` 的 libvpx 构建串。
- 解析**导出表**（自写 Python wasm 解析，见 §8）得到的是**用途定制的 C ABI**，不是 FFmpeg 公共 API：

```
decode/hevc-simd.wasm     : decoder_open, decoder_decode, decoder_receive, decoder_flush,
                            decoder_close, decoder_discard, setLogLevel
resample/resample-simd.wasm: resample_init, resample_set_input_parameters, resample_process, ...
scale/scale-simd.wasm      : scale_set_input_color, scale_set_output_color, scale_process, ...
stretchpitch/*.wasm        : stretchpitch_set_tempo, stretchpitch_send_samples, ...
```

- 解析**导入表**：`env`（23 个：`wasm_pthread_mutex_*`、`posix_memalign`、`free`…）+ `wasi_snapshot_preview1`（8 个：`clock_time_get`、`fd_read`…），且**不导出 memory**（memory 由宿主注入）。

### 1.3 站点怎么决定下哪个（bundle 原文实证）

播放页 chunk（`site-play-chunk.js`）里的预取函数，原文关键片段：

```js
Qt="/wasm";                                   // 站点自托管，没走官方 jsDelivr 兜底
function ja(){                                // 变体探测
  if(WebAssembly.validate(<SIMD 探针>))  return "-simd";
  if(WebAssembly.validate(<atomics 探针>)) return "-atomic";
  return "";
}
const Ta={h264:"h264",avc:"h264",avc1:"h264",hevc:"hevc",h265:"hevc",hvc1:"hevc",
          av1:"av1",av01:"av1",vp9:"vp9",vp8:"vp8",mpeg4:"mpeg4",mpeg2video:"mpeg2video",
          vvc:"vvc",h266:"vvc"};                                       // 只认这 8 种编码
const Ra={h264:"avc1.640028",hevc:"hvc1.1.6.L93.B0",av1:"av01.0.08M.08",vp9:"vp09.00.10.08",vp8:"vp8"};
function Jt(e){ Xn.has(e)||(Xn.add(e), fetch(e,{cache:"force-cache",priority:"low"}).catch(()=>{})) }  // 预取：不 await、不实例化
async function Ma(e){                          // 能力探测
  const n=Ra[e]; if(!n) return false;
  const s=globalThis.VideoDecoder;
  if(!s?.isConfigSupported) return false;
  try{ return (await s.isConfigSupported({codec:n}))?.supported===!0 }catch{ return false }
}
async function Aa(e){                         // e = 片源的 video encoding
  if(typeof window>"u"||typeof fetch!="function"||navigator.connection?.saveData) return;   // 省流量模式直接放弃预取
  const s=ja();
  Jt(`${Qt}/resample/resample${s}.wasm`);     // 这两个每次都预取
  Jt(`${Qt}/stretchpitch/stretchpitch${s}.wasm`);
  const o = e?.toLowerCase().trim() ? Ta[e.toLowerCase().trim()] : undefined;
  o && (await Ma(o) || Jt(`${Qt}/decode/${o}${s}.wasm`));   // 只有浏览器解不了才预取解码器
}
```

引擎侧（`site-avplayer-chunk.js`）按 FFmpeg 的**数字 codecId** 取文件（27=h264、86018=aac、65536–65572=pcm、69632–69683=adpcm…），并按同一套 `-simd`/`-atomic` 规则拼路径；解码失败时有一条明确的回落链（chunk 内日志原文）：

```
video decode error by software(webcodecs) decoder(N), taskId: ..., try to fallback to software(wasm) decoder
```

播放器初始化参数（同一 chunk）：

```js
new AvPlayer({ container, wasmBaseUrl: "/wasm",
  enableHardware: !n, enableWebCodecs: !n,
  enableWorker: globalThis.crossOriginIsolated === true,
  subtitleRenderer: "auto",
  libass: { moduleUrl:`/jassub/2.5.16-uhd1/jassub.js`,
            workerUrl:`/jassub/2.5.16-uhd1/worker-sync.js`,
            wasmUrl:`/jassub/2.5.16-uhd1/jassub-worker.wasm`,
            modernWasmUrl:`/jassub/2.5.16-uhd1/jassub-worker-modern.wasm`,
            fonts:["/fonts/NotoSansCJKsc-Regular.subset.v2.woff2","/fonts/NotoSansCJKsc-Thai.subset.v2.woff2"],
            defaultFont:"Noto Sans CJK SC", maxRenderHeight:1080, queryFonts:false },
  preLoadTime: 20 });
```

线上响应头实测（`curl -I https://www.uhdnow.com/wasm/decode/hevc-simd.wasm`）：

```
HTTP/2 200 · content-type: application/wasm · content-length: 1187929
cache-control: public, max-age=31536000, immutable
cross-origin-opener-policy: same-origin
cross-origin-embedder-policy: credentialless
```

**最关键的一条：站点自己给三条管线的命名（`site-play-chunk.js` 原文）**

```js
v.pipeline = Q ? "mse(原生 video,HDR 直通)"
        : n ? "wasm(软解,canvas/SDR 输出)"
      : I===true  ? "webcodecs(硬解,canvas/SDR 输出)"
      : I===false ? "wasm(软解回落,canvas/SDR 输出)" : "—";
```

也就是说：**只有 MSE（原生 `<video>` 直连）这一条路保留 HDR；连 WebCodecs 硬解那条路都是 canvas → SDR 输出**，wasm 软解更是。这条来自站点自己的状态标签代码，不是我的推测。

### 1.4 为什么"自己把那堆 wasm 接起来"不现实

那 114 个 wasm 是 **libmedia 私有 ABI 的一部分**，不是可以即插即用的通用解码器：

- 需要宿主提供 `env.memory`、pthread 互斥锁实现、`posix_memalign/free`、以及 wasi 的一小撮 syscall；
- ABI 传参是**线性内存里的 FFmpeg 结构体**（`AVCodecParameters`/`AVPacket`/`AVFrame`）＋线程间 IPC 端口（`leftIPCPort/rightIPCPort/controlIPCPort`，见 chunk 原文）；
- `-atomic` 变体依赖 Emscripten pthread 运行时与 `SharedArrayBuffer`。

**结论：要么用 libmedia，要么不用。** 镜像的价值是"能离线分析、能验证事实"，不是"能拿来投标"。

### 1.4.1 上游 libmedia 自己怎么说（官方 README 原文，[仓库](https://github.com/zhaohappy/libmedia)）

| 官方表述 | 对本决策的意义 |
|---|---|
| "设计理念上以 TypeScript 模块为主导；我们将音视频的封装解封装层放在 TypeScript 模块实现…**可以让整个系统在非 SharedArrayBuffer 和非 Worker 环境上运行**" | **COOP/COEP 不是必需项**，只是多线程加速的可选项 → 你担心的"加头会破坏 assrt 直链/弹幕跨域"是可以规避的 |
| "每种解码器和编码器编译成单独的 wasm 模块，解决编译产物太大的问题，使用的时候只需要去加载要使用的模块" | 按需 1–2 MiB 的设计是库自带的，不是站点独创 |
| "**目前的 simd 版本是靠编译器自动优化的…当前只有 h264 的 simd 解码器是手动优化的**，也是性能最好的一个 wasm 模块" | ⚠️ 厂商自认：只有 H.264 的 SIMD 是手工优化；**HEVC/AV1 的 SIMD 是编译器自动向量化**——恰好是你最需要软解的那两个编码，性能预期要压低 |
| 兼容矩阵：simd 需 Chrome 91+ / Firefox 89+ / Safari 16.4+；WebCodecs 需 Chrome 94+；`hevc` 走 WebCodecs **只支持硬解** | 软解兜底的浏览器地板是 Safari 16.4；老设备只能落到 `baseline` 版本 |
| 支持封装：mp4 / mov / mkv(matroska) / webm / mpegts / flv / 裸流 … | 你的片源容器（mkv/mp4/ts）都在覆盖范围内 |
| License 列表含 dav1d(BSD-2)、libvpx、libass 等，项目本体 **LGPL-3.0** | 见 §7 许可 |

### 1.5 首播真实下载量（现代浏览器，HEVC 1080p + 中文字幕）

| 项 | 体积 |
|---|---|
| `resample-simd.wasm` | 0.25 MiB |
| `stretchpitch-simd.wasm` | 0.04 MiB |
| `decode/hevc-simd.wasm` | 1.13 MiB |
| `decode/aac-simd.wasm` | 0.69 MiB |
| `jassub.js` + `worker-sync.js` + `jassub-worker-modern.wasm` | 2.29 MiB |
| `NotoSansCJKsc-Regular.subset.v2.woff2` + Thai 子集 | 5.73 MiB |
| **合计** | **10.13 MiB**（其中解码器 2.12 MiB / 21%，字幕与字体 8.01 MiB / 79%） |

- 因为 `immutable`，**一台浏览器一辈子只下一次**；之后每次播放的增量是 0。
- **编译成本可以忽略**：本机（Apple M5）`WebAssembly.compile('decode/hevc-simd.wasm')` 实测 **2 ms**（1.13 MiB）。也就是说首播感知延迟来自**网络下载**（2 MB 在 5 Mbps 上约 3 s，在 50 Mbps 上约 0.3 s），不是编译。

### 1.6 这份镜像可信吗（我做的交叉验证）

| 验证 | 结果 |
|---|---|
| MANIFEST 全量 sha256 校验 | 127 个实体文件**全部通过**；51 个 `encode/*` 记录为站点 404 |
| `decode/hevc-simd.wasm` 与线上现下文件比对 | sha256 均为 `63576fc0…af27`，大小均 1187929 ✅ |
| `decode/av1-simd.wasm` 与线上现下文件比对 | sha256 均为 `8764bd67…adb7e`，大小均 917671 ✅ |
| wasm 魔数 / woff2 魔数 | `00 61 73 6d` / `77 4f 46 32` ✅ |

→ 后面所有基于该镜像的结论，建立在"这份数据是真货"之上。

---

## 2. 你现在的实现（事实核对）

### 2.1 播放内核与协商流程

- 内核：**video.js + 原生 `<video>`**（`videoService.ts:963`），HLS 走 VHS。
  - 附带发现：`package.json` 里声明了 `hls.js` 与 `videojs-contrib-hls`，但全仓库**从未 import**（HLS 实际由 video.js 8 内置的 VHS 承担）——播放栈已经有过一次"加了依赖但没接上"的历史，这也是引入新播放内核前值得警惕的信号。
- 决策：先 `POST /Items/{id}/PlaybackInfo` 带上自建 `DeviceProfile`（`videoService.ts:566-697`），拿到协商 URL；再按 `DirectPlay → DirectStream → Transcode` 顺序**逐个尝试**，失败就换下一个（`videoService.ts:248-284`，每次尝试有 10 s 超时上限，`videoService.ts:988`）。
- 能力声明：`DirectPlayProfiles` 里**无条件**写了 `VideoCodec: 'h264,hevc,av1'`（`videoService.ts:584,590`），音频侧才用 `canPlayType` 动态列（`videoService.ts:514-558`）。

> 这就带来一个明确的现状问题：**Chrome（无 HEVC 硬解）会被服务端告知"可以 DirectPlay"**，前端于是先经历一次必然失败的播放尝试才回退。站点用 `VideoDecoder.isConfigSupported` 恰好避免的就是这一类浪费。

### 2.2 音频：黑名单强制服务端处理

`dts/dca/dtshd_ma/dtshd_hra/truehd/mlp/pcm*/flac/alac/ape/vorbis/wma/ra/cook` 以及 >2 声道 / 含 5.1、7.1、atmos 字样的音轨 → `EnableDirectPlay=false`，强制服务端做"视频 copy + 音频转码"（`videoService.ts:432-478, 872-877`）。

> 注意：这正好是 libmedia 那套 wasm 音频解码器（`dca/truehd/flac/…`）能覆盖的场景，但见 §5 的成本分析——**收益很小**。

### 2.3 字幕：ASS 特效被整体丢弃

`convertAssToVtt()` 里 `.replace(/\{[^}]*\}/g, '')`（`subtitleFormatService.ts:116`）会把 `{\pos(...)}`、`{\an8}`、`{\k}` 卡拉OK、`{\fn字体}` 等**全部覆盖标签删掉**，只留下纯文本时间轴。也就是：动画番剧的**特效字幕、屏幕字、多行定位**在你的播放器里全丢。这与站点用 libass 渲染 ASS 的体验差距是**肉眼可见**的。

### 2.4 时间轴强绑定原生 `<video>`

- 进度/弹幕/UI 时间来自 `<video>` 的 `timeupdate`（`VideoPlayer.tsx:699`）与 `videoElement.currentTime`（`VideoPlayer.tsx:900`）；
- seek 直接写 `videoElement.currentTime = newTime`（`VideoPlayer.tsx:841, 903`）；
- 弹幕层吃 `currentTime` prop（`DanmakuCanvas.tsx:84`）。

> **这是引入 libmedia 的最大隐性成本**：wasm/canvas 路径下 `<video>` 承载的是 `canvas.captureStream()` 的 MediaStream，`currentTime` 不再是文件时间轴（chunk 里只有 MSE 路径才写 `video.currentTime`）。你要把上述所有接线改到引擎 API 上。

### 2.5 现状：零 wasm、零 WebCodecs、零 MediaCapabilities

全仓库检索 `wasm|jassub|libass|VideoDecoder|MediaCapabilities|SharedArrayBuffer` → **只有 `videoService.ts:517` 的 `canPlayType` 一处命中**（且仅用于音频）。

---

## 3. 逐维度对比

| 维度 | uhdnow：客户端 wasm 软解 | Embience：服务端转码 |
|---|---|---|
| 算力位置 | 每个观众的浏览器 | 你的 Emby/Jellyfin 服务器 |
| 成本模型 | **一次付**：每浏览器每编码 ~1–2 MiB，`immutable` 缓存一年 | **每次付**：每个播放会话都重新转码（换设备、清缓存、换网络都要重来） |
| 首帧延迟 | 首次：下载 2 MB（0.3–3 s，视带宽）+ 编译 ~2 ms；之后 **0 增量** | 每次：起转码会话 + `MinSegments:1` 出首片（通常 1–5 s，弱服务器更久） |
| 服务器负载 | ≈ 0（只发文件） | 软转码 1080p HEVC→H.264 通常吃 1–4 核；4K HDR 更重 |
| 并发上限 | 与服务器无关（CDN/带宽决定） | 受服务器核数/GPU 决定，NAS 上常常 1–2 路就满 |
| 上行带宽 | 只发原始码流 | 转码后码率通常**更高**（1080p H.264 4–8 Mbps vs 原 HEVC 2–4 Mbps） |
| 客户端开销 | 高：CPU 占用、耗电、发热、内存（wasm 软解是纯 CPU 活） | ≈ 0（硬解/直通） |
| 移动端 | 风险最大：1080p HEVC 软解在中低端手机可能跑不动或烫手 | 最稳（服务端扛） |
| 画质/HDR | 站点自标：`mse` = **HDR 直通**；`webcodecs`/`wasm` = **canvas/SDR 输出**（连硬解都掉 HDR） | 服务端可 tone-mapping 到 SDR（有损但有控），Safari 等原生 HEVC 设备可 HDR 直通 |
| 4K / 10bit HEVC | 桌面端勉强，多数机器**难以实时**（需按机型和码率实测） | 服务器决定，弱机直接卡死或不支持 |
| 字幕 | libass 全特性（特效/定位/字体/卡拉OK） | 见 §2.3：ASS 降级成纯文本 VTT；服务端也可烧录（不可关、要重转码） |
| 兼容面 | 取决于 wasm 解码器清单（35 种编码，覆盖几乎全部老格式） | 取决于服务端 ffmpeg |
| 容错 | 需自己做重试/超时/回落（站点就写了 `load idle / read timeout` 的识别与重试层） | 有服务端日志、可观测、可换档 |
| 实现成本 | **高**：换播放内核 + 时间轴/轨道/字幕/弹幕全改 + 双内核维护 | **≈ 0**：已经在跑 |
| 许可 | libmedia 代码 LGPL-3.0，但**解码器 wasm 是 GPLv3-or-later 构建**（见 §8.1） | 与你无关（服务器侧） |
| 运维 | 需自托管 ~82 MiB 静态资源 + 正确的缓存/COOP/COEP 头 | 无 |

---

## 4. 谁更好：取决于"服务端有没有转码能力"

### 4.1 它的选择是被架构逼出来的

uhdnow 这类站点**没有转码机房**：片源在对象存储/直链上，服务端只负责发文件。此时"浏览器解不了的编码"没有第二条路——要么不支持，要么在客户端软解。所以它选了后者，并且做得很克制：

- 只预取**真的用得到**的那一份（`VideoDecoder.isConfigSupported` 不支持才下）；
- `saveData`（省流量模式）时不预取；
- `priority:"low"` + `cache:"force-cache"`，不阻塞首屏；
- 三变体自适应（SIMD / 多线程 / 通用），多线程还要页面跨域隔离；
- 硬解（WebCodecs）优先、软解兜底，而不是"一律 wasm"。

**这套设计在它的约束下是优秀的工程答案。**

### 4.2 你的选择是架构给的

Embience 是 Emby/Jellyfin **客户端**：媒体文件、ffmpeg、硬件都在服务端，官方 Web 客户端也是同一套思路（直连优先、服务端转码兜底）。你现在的 `DirectPlay → DirectStream → Transcode` 就是行业标准路径，而且**零客户端成本、全平台可用、移动端不烫手**。

而且你这个项目的定位决定了默认策略：仓库是公开的通用客户端（`github.com/mps233/Embience`，Docker Hub 分发，服务器地址由用户自己在 `/server-config` 填），默认行为必须对"**最弱的服务器 + 最杂的浏览器**"都成立。能同时满足这两端的只有服务端转码；客户端软解只可能作为**用户主动打开的可选项**（对应站点里的 `enableHardware/enableWebCodecs` 开关思路）。

### 4.3 关键差异（这才是决策点）

| 场景 | 谁更优 | 为什么 |
|---|---|---|
| 你自己有台普通/强力 Emby 服务器，用户多为手机+电视 | **你现在的方案** | wasm 软解在手机上大概率比服务端转码更糟（发热/掉帧/耗电） |
| 用户多是桌面浏览器，服务器是**弱 NAS**，片源大量 HEVC/AV1 | **它的方案更优** | 弱 NAS 转码 1080p HEVC 往往不实时；客户端软解把这件事挪到有算力的机器上 |
| 片源是 **STRM / 直链 / 网盘** | **它的方案更优（甚至唯一）** | 服务端要先把远端流拉回来再转，链路长、易失败；直连 + 本地软解更可靠（你在 `videoService.ts:320-340` 已经为 STRM 做了特殊优先级，说明这条链路你已经在踩） |
| 分享给很多人用（一台服务器多观众） | **它的方案更优** | 转码并发是硬瓶颈，客户端解码等于把算力众筹了 |
| 你只想"尽量少改代码" | **你现在的方案** | 见 §2.4，换内核要动 4000+ 行播放相关代码 |

---

## 5. 值不值得：三档建议

### 第一档：立刻值得做（半天–2 天，不动架构）

**用能力探测替代"声明式 DirectPlay + 失败重试"。**

- 现在：`DirectPlayProfiles` 无条件声明 `hevc,av1`（`videoService.ts:584,590`）→ Chrome 上会先失败一次。
- 改成：播放前用 `MediaCapabilities.decodingInfo()`（带 `codec` 真实字符串，如 `hvc1.1.6.L93.B0`）或 `VideoDecoder.isConfigSupported()` 探测，把**真实支持能力**写进 `DeviceProfile`（或用 `EnableDirectPlay=false` 直接要转码），把失败重试从"常规路径"降级为"异常兜底"。
- 收益：少一次必然失败的播放尝试 + 少一次 10 s 超时风险（`videoService.ts:988`）+ 展示给用户的"播放方法"更准。
- 风险：低。这正是站点 §1.3 里 `Ma()` 做的事，也是业界标准做法。

### 第二档：建议做（1–2 周，与播放内核解耦）

**字幕改用 JASSUB / libass。**

- 事实：JASSUB 是 **MIT**（活跃维护，2026-09-05 仍有提交），描述即"Supports all SSA/ASS features, easily integrates with HTML5 videos"；libass 是 ISC。站点用的正是它的自编译分支（`2.5.16-uhd1`）。
- 收益：ASS 特效/定位/字体重现，**不再丢 `{}` 标签**（对比 `subtitleFormatService.ts:116`）；同时把"外挂 ASS 字幕"从"降级成纯文本"变成完整体验。
- 成本可控：它是**渲染层叠加**，挂在现有 `<video>` 之上，不动 `videoService` 的播放管线；你已经有 `DanmakuCanvas` 覆盖层，需要处理 libass canvas 与弹幕 canvas 的层级与 `currentTime` 同步。
- 注意：字体要自托管并做子集化（站点用 Noto CJK 子集 5.7 MiB 预加载 + 按需 Hangul/Thai/serif/kai/script），否则 ASS 指定的中文字体会回退走形。

### 第三档：谨慎（数周+，只在满足条件时）

**引入 libmedia AVPlayer 做"本地软解兜底"。**

上它的**触发条件**（建议 4 条里满足 ≥2 条再考虑）：

1. 你的片源里有相当比例（比如 >30%）是浏览器解不了、又必须服务端转码的编码；
2. 目标服务器里有相当比例是**转不动**的弱机（NAS / ARM / 无 GPU）；
3. 用户主要在**桌面**浏览器，且能接受移动端不保证；
4. 或者你在做**直链/网盘/STRM 播放**，服务端转码这条路本身不可靠。

**不建议的三种情形**：用户以手机/电视为主；服务器够强（转码不是瓶颈）；你近期没有余力维护两套播放内核。

**如果决定上，代价清单（务必先看清）**：

- 换内核：`videoService.ts`(2154 行) 的 video.js 门面、`VideoPlayer.tsx`(1992 行) 的控制栏/轨道/字幕/弹幕全部要重接；
- 时间轴不再是 `video.currentTime`（§2.4）：弹幕、进度上报（`progressTracker.ts`）、字幕延迟都要改到引擎时间轴；
- 全屏/PiP/画中画、`object-fit` 宽高比切换等原生能力需自行补齐；
- **HDR 直接没了**：非 MSE 路径一律 canvas → SDR（站点自标，见 §1.3）；
- 浏览器地板抬高：simd 需要 Chrome 91+ / Firefox 89+ / **Safari 16.4+**（老设备退 baseline，性能更差）；
- 移动端性能与发热不保证，而且上游只手工优化了 h264 的 SIMD；
- 许可：libmedia 是 **LGPL-3.0**（npm `@libmedia/avplayer` 最新 1.3.1，仓库 376 stars，2026-06 仍在维护）；你还要遵守其 FFmpeg/libvpx/dav1d 构建的许可，**注意站点用的 `v1.3.1-uhd.27-1-gca118a03` 是它的自编译分支**，别指望与官方 1.3.1 行为完全一致；
- 自托管：wasm 要自己发；多线程需站点级 `COOP: same-origin` + `COEP: credentialless`（站点就是这么配的）——**会影响你现有的跨域请求**（第三方弹幕 API、assrt 字幕直链），不过 libmedia 支持非 SAB 环境运行，这一项可以不启用。

---

## 6. 如果真要上第三档：最小可行路径

**阶段 0｜先量化，别凭感觉（1 天）**
- 统计实际播放的编码分布与被转码比例（Emby 后台会话/日志里能看到 DirectPlay / Transcode）；
- 看你用户的浏览器能力分布（可加一个匿名上报：`MediaCapabilities` 对 h264/hevc/av1 的支持位）；
- 结论如果是"转码占比很低"，第三档直接不做。

**阶段 1｜能力探测（第一档，独立上线）**
- 产出 `capabilityProbe.ts`：`probeVideoCodec(codec, width?, height?, bitrate?) → { supported, smooth, powerEfficient }`，喂给 `DeviceProfile`。

**阶段 2｜字幕换成 JASSUB（第二档，独立上线）**
- 与内核无关，先落地这条体验收益。

**阶段 3｜抽一层播放引擎接口，再挂双内核**
```ts
interface PlaybackEngine {
  load(source: { url: string; type: string }, opts: { startTime: number }): Promise<void>
  play(): void; pause(): void
  seek(time: number): void
  currentTime(): number; duration(): number      // 关键：由引擎提供，不再读 video.currentTime
  setVolume(v: number): void; setMuted(m: boolean): void
  audioTracks(): AudioTrack[]; subtitleTracks(): SubtitleTrack[]
  on(event: 'timeupdate'|'ended'|'error'|'loaded', cb: (payload?: any) => void): () => void
  dispose(): void
}
```
- 现有 `VideoService`（video.js）实现一份；`LibmediaEngine` 只在"协商结果 = 必须转码 且 用户/策略允许本地解码"时启用；
- `VideoPlayer.tsx`、`DanmakuCanvas`、`progressTracker` 一律改吃 `PlaybackEngine.currentTime()`。

**阶段 4｜观测与回滚**
- 指标：首帧时间、掉帧率、`decoder` 类型、崩溃/卡死率、CPU（可用 `PerformanceObserver` + `long task`）；
- 开关：运行时配置项（你已有 `/config.js` 运行时配置机制，`docker/runtime-config.sh`），默认关闭，灰度打开。

---

## 7. 风险与坑（即便只做第一、二档也值得读）

1. **COOP/COEP 的连带影响**：只有需要 `SharedArrayBuffer`（`-atomic` 多线程）时才必须加，加了之后跨域资源（弹幕 API、assrt 字幕直链、第三方 CDN）都可能被拦。**好消息是它并非必需**——libmedia 官方 README 明确说其设计"可以让整个系统在非 SharedArrayBuffer 和非 Worker 环境上运行"，此时退化为单线程 `-simd`，性能低一些但功能完整。这是一个可以后退的选项。
2. **许可（已更正，见 §8.1）**：libmedia 代码本体 LGPL-3.0，但**解码器 wasm 由 `--enable-gpl --enable-version3` 的 FFmpeg 编出，属 GPLv3-or-later**。你仓库当前无 LICENSE，公开分发镜像即构成分发行为 → 需要三选一：接受 GPLv3 / 自己重编 LGPL 版 wasm / 不用。这**不是**法律意见，商用或闭源前请自行确认。
3. **HDR 与 4K**：非 MSE 路径一律 canvas → SDR（站点自标），HDR 元数据丢；4K 10-bit HEVC 软解在桌面端多数机器难以实时——而且上游自认"只有 h264 的 simd 解码器是手动优化的"，HEVC/AV1 的 SIMD 是编译器自动向量化，**别对"wasm 能流畅播 4K HEVC"抱有未经验证的期待**，先拿你自己的目标机型实测再决策。
4. **移动端发热/耗电**：这是客户端软解最容易被用户投诉的点。
5. **上游差异**：站点用的是自编译分支（`v1.3.1-uhd.27`），你直接用 npm 官方 1.3.1 时，wasm 文件名/ABI 也可能与这份镜像不同——镜像只能作为"事实样本"，不能当作可直接复用的产物。
6. **静态资源自托管**：82 MiB 全套不必全发，按需只发实际用到的几份（每份 1–2 MiB），配 `immutable` 长缓存；否则每次发版都让用户重下。

---

## 8. 二次核实更新（2026-09-26）：三条硬约束 + 一条好消息

> 触发原因：确认「弱服务器 + STRM 为主」之后，我去逐条核实引入 libmedia 的前置条件。以下每条都是我自己 curl 原始文件/Build 脚本/源码后的结果，不是转述。

### 8.1 ⚠️ 更正我此前的判断：解码器 wasm 是 **GPLv3-or-later**，不是 LGPL

我在 §1.2 写过"镜像里的解码 wasm 未发现 GPL 专属组件痕迹" —— **这条结论是错的（至少是误导性的）**。原因：GPL 与否由**构建开关**决定，不会在 wasm 字符串里留痕。实证如下：

| 证据 | 内容 |
|---|---|
| `build/build-ffmpeg-decoder.sh:284-285` | 解码器 configure 同时带 `--enable-gpl` 与 `--enable-version3` |
| FFmpeg `configure:4466` | `enabled version3 && { enabled gpl && enable gplv3 \|\| enable lgplv3; }` |
| FFmpeg `configure:4471` | 上述分支输出 `license="GPL version 3 or later"` |
| libmedia 官方文档 | GPL 清单**只列了 x264/x265 编码器**，没提解码器 |

**推论：`/wasm/decode/*.wasm` 按构建配置属 GPLv3-or-later。** libmedia 的 JS 代码本体是 LGPL-3.0-or-later，但**你要用的解码器二进制是 GPL 的**。

对 Embience 的具体影响（这条比技术问题更硬）：

- Embience 仓库**没有 LICENSE 文件，`package.json` 也没有 `license` 字段**（我查过），但你在 GitHub 公开 + Docker Hub 公开分发镜像 → **公开分发就是 GPL 意义上的"分发"**。
- 一旦镜像里带上这些 wasm，你需要把 Embience 整体按 GPLv3 兼容方式授权、并随分发提供对应源码（你本来就公开，实际成本主要是"接受 GPLv3"这个决定）。
- 三条出路：
  1. **接受 GPLv3**：给项目加 LICENSE（GPL-3.0），随镜像/文档提供源码与构建脚本；
  2. **自己重编 LGPL 版 wasm**：构建脚本齐全（`build-ffmpeg-decoder.sh` 按编码逐个编译，启用的是 libdav1d(BSD)/libvpx(BSD)/libspeex(BSD)/zlib，**没有一个需要 GPL**），去掉 `--enable-gpl` 即可产出 LGPL 版本。成本：装 emsdk + 编译依赖 + 编译若干解码器；h264/hevc/av1/aac/ac3/flac/dts/opus + scale/resample/stretchpitch 是你实际需要的子集；
  3. **不用 libmedia**。

### 8.2 ⚠️ CORS 是硬要求，且这正是它在 STRM 上的已知弱点

- libmedia 的取流走 **fetch/XHR + byte-range**（不像原生 `<video>` 可以直接无视 CORS），所以**源站必须给 CORS 头**。
- 实证：其仓库**当前唯一还开着的 issue 就是 #67 “CORS failure when loading redirected MKV URLs that work with native HTML5 video / Shaka Player”** —— 302 重定向后缺 CORS 头的 MKV，libmedia 播不了，而原生 video / Shaka 完全正常。
- 对你的意义：STRM 常见形态是「`.strm` 里一条网盘签名直链（302 + 通常无 `Access-Control-Allow-Origin`）」。**现在用原生 video 能播，换成 libmedia 会直接播不了。**
- 两条解法：① 源站可控 → 加 CORS 头；② **自建 nginx 反代**（你已经有 assrt 反代的成熟经验）→ 同源，CORS 问题消失，代价是**流量走你的服务器，但不占 CPU** —— 对弱服务器这是可接受的交换。
- 👉 **但请接续读 §8.5：这个风险的范围比这里写的小得多** —— 实测 Emby/Jellyfin 自己的媒体端点带 `ACAO: *`，所以"别人的 Emby / 自己的 Emby"都能直取；真正卡住的只有"302 到网盘直链"那一种，而它有一条不需要任何额外基础设施的解法。

### 8.3 ⚠️ 构建链要改造（不是"装个依赖"那么简单）

- libmedia 要求走 `@libmedia/cheap` 的 **tsc transformer**；Vite/Rollup 场景需**放弃 esbuild**，改用 `@rollup/plugin-typescript`。
- `@libmedia/avplayer` 有约 30 个动态分块，必须拷到与主入口同目录（`vite-plugin-static-copy` 之类）。
- 多线程还需单独配置 worker 入口。
- 对你的意义：`vite.config.ts`、构建脚本、CI（`.github/workflows`）都要动，且**任何 import 了 libmedia 的文件都会被纳入这条编译路径**。

### 8.4 ✅ 好消息：你的番剧片源恰好落在它的"甜点区"

| 事实（源码/issue 实证） | 对你 STRM 番剧场景的意义 |
|---|---|
| `AVPlayer.ts:885`：`w*h > 1920*1080` 才优先走 MSE/硬解；`≤1080p` 默认软解 | 1080p 番剧正是默认软解路径 |
| issue #8：官方验证过 `hevc (Main10), yuv420p10le` 1080p 走软解成功 | **1080p HEVC 10bit 软解是官方走过的路**，不是我在推测 |
| `AVPlayer.ts:856-859`：HDR 内容强制走 MSE（注释"目前 canvas 还不能渲染 hdr 视频"） | 你如果是 SDR 10bit 片源，完全不触发这条；如果是 HDR 片源，会**自动绕开软解**（也就意味着 HDR 片源在无 HEVC 硬解的浏览器上仍然无解） |
| issue #50：4K 软解实测 2–3 帧/秒 + `WebAssembly.Memory.grow(): Maximum memory size exceeded`，作者定性"解不动" | **别指望 4K 软解**；有 4K 片源的话这部分仍要靠服务端或硬解 |
| 作者 issue #56："有 SharedArrayBuffer 时软解可达 native 的 80% 以上"（无 CPU/分辨率标注）；只有 **h264 的 SIMD 是手工优化**的 | 性能预期：1080p 可用、4K 不行、HEVC 只有编译器自动向量化 |

### 8.5 ✅ 实测更新：CORS 问题**只存在于网盘直链**这一种源（2026-09-26）

用 Jellyfin 官方公开 demo 服务器（`https://demo.jellyfin.org/stable`，v12.1.0）实测第三方服务器的媒体端点响应头：

```
POST /Users/AuthenticateByName            → 200（demo 账号）
GET  /Items?Recursive=true&Limit=3        → 200，3 个媒体项
GET  /Videos/{id}/stream?Static=true&api_key=…  + Range: bytes=0-1 + Origin: https://example.com
     → HTTP 206 | video/mp4 | Accept-Ranges=bytes | Content-Range: bytes 0-1/180998964
     → Access-Control-Allow-Origin: *        ← 三个媒体项全部如此
GET  /System/Info                          → Access-Control-Allow-Origin: *
```

**结论：Emby/Jellyfin 的媒体流端点带 `ACAO: *` 且支持 Range**，所以 libmedia 的 fetch + byte-range 取流**可以直连别人的服务器，不需要自建反代**（Jellyfin 12.1 实测；Emby 未实测，但同一套 CORS 中间件，用一个真实 Emby 跑一条 `--probe-url` 即可确认）。

由此把 CORS 风险按源类型收敛：

| 源类型 | 字节来自 | 是否带 CORS | libmedia 能否直取 |
|---|---|---|---|
| **别人的 Emby/Jellyfin**（本地媒体库） | 对方服务器 | ✅ `*`（Jellyfin 实测） | **能** |
| **自己的 Emby + 本地文件** | 自己服务器 | ✅ 同上 | **能** |
| **STRM → 网盘直链，且 Emby 302 重定向** | 网盘 | ❌ 基本没有 | **不能** |
| **STRM → 网盘直链，但让 Emby 代理**（`EnableRedirection=false`） | Emby 服务器 | ✅ Emby 会加 `ACAO: *` | **能** |

⭐ **关键解法（不需要任何额外基础设施）**：STRM 场景不用让 Emby 302 到网盘，而是**让 Emby 自己代理**这个流。
- 你现在代码里写的正是相反的：`videoService.ts:1191` `params.append('EnableRedirection', 'true')` —— 浏览器被 302 到网盘 → libmedia 会因为缺 CORS 而取不到流；
- 改成 `EnableRedirection=false`（保留 `EnableRemoteMedia=true`）→ 字节从 Emby 出来 → 带 `ACAO: *` → **libmedia 直接可用**；
- 代价：流量走 Emby 服务器（**不占 CPU**，对弱服务器是可接受的交换；但如果是"别人的 Emby"，要自觉，这消耗的是服务器主人的上行带宽）。
- 待验证：Emby 对 STRM 在 `EnableRedirection=false` 下的实际行为（是否稳定代理、是否触发 remux）。你代码里已有的 STRM 特殊处理（`videoService.ts:320-340` 优先 DirectStream）说明这条路径本来就在用。

### 8.6 由此修订的建议顺序（在确认走客户端软解方向之后）

1. **先排除一条更便宜的路**：如果你的"孱弱服务器"是带 Intel 核显的 NAS，先去 Emby 后台确认**是否已启用 QuickSync/VAAPI 硬件转码**。核显硬转 1080p HEVC→H.264 几乎不吃 CPU —— 若能开，整个 wasm 工程可能都不必要（几分钟可验证）。
2. **量化片源 + 探测直链合规性（一条命令）**：
   ```bash
   python3 tools/analyze-codecs.py --server http://<你的Emby>:8096 --api-key <密钥> --probe-strm 5
   ```
   - 前半段输出**编码分布**：有多少片源真的必须软解；
   - `--probe-strm` 会逐条请求 `/Videos/{id}/stream?Static=true&EnableRedirection=true`，**不跟随重定向**以便观察 Emby 是「302 直连远端」还是「自己代理」，再探测目标是否带 `Access-Control-Allow-Origin` 与 `Range`；
   - 结论直接告诉你：**多少比例的直链 libmedia 能直接取流、多少必须先做反代**（脚本已用模拟 Emby 服务验证过三种链路的分支）。
3. **5 分钟可行性验证**：用 [libmedia 官方 demo](https://zhaohappy.github.io/libmedia/test/avplayer.html)，把 `enable WebCodecs`、`enable hardwareAcceleration` **取消勾选**（强制软解），贴一条**真实 STRM 直链** → 同时回答两件事：**CORS 通不通**、**解码够不够实时**。
4. 以上通过后，再决定 §8.1 的许可靠哪条路，然后才动播放器（顺序：能力探测 → JASSUB 字幕 → 引擎抽象 + 双内核）。

---

## 9. 实施记录（2026-09-26）：三档方案已落地

### 9.1 做了什么

| 档位 | 交付物 | 关键文件 |
|---|---|---|
| ① 能力探测 | 三级探测（MediaCapabilities → VideoDecoder → canPlayType）+ 结果缓存；DeviceProfile 的直连编码声明改为**探测驱动**；HEVC 区分 8bit/10bit 两个能力位，只有 Main 时自动追加 `VideoBitDepth <= 8` 的 CodecProfile | `src/services/player/capabilityProbe.ts`、`videoService.ts` |
| ② ASS 字幕 | 用 **JASSUB（libass wasm）** 渲染 ASS/SSA：服务端字幕流走原始 `.ass`（不再改写成 `.vtt`）、在线字幕直接吃 ASS 文本；字幕延迟按 JASSUB 的 timeOffset 语义映射（符号相反）；失败自动回退原 VTT 方案 | `src/services/subtitles/assRenderer.ts`、`VideoPlayer.tsx`、`videoService.ts` |
| ③ wasm 软解 | **原生优先**的策略决策；libmedia 运行时按需加载（UMD，不走 npm/构建链）；`MediaElementFacade` 时间轴门面让 2000 行 UI 无感知换内核；传输控制由 videoService 转发；**启动失败自动回退原生**并把该编码加入会话黑名单 | `playbackStrategy.ts`、`libmediaElement.ts`、`libmediaEngine.ts`、`VideoPlayer.tsx` |
| 取流 | 客户端软解默认 `EnableRedirection=false`，让 Emby 代理字节以获得 CORS（§8.5 的结论落地） | `videoService.ts`、`types/player.ts` |
| 资源 | 自托管同步脚本（jassub 预打包 + libmedia 解码器多源回退下载）；nginx 为 `/jassub`、`/player-runtime` 加长缓存与 `=404` 兜底 | `tools/sync-player-runtime.mjs`、`nginx.conf` |
| 运行时开关 | 新增 `VITE_LIBASS_*` / `VITE_LIBMEDIA_*`，已接入 Docker 运行时配置与 `.env.example` | `runtimeConfig.ts`、`docker/runtime-config.sh` |

### 9.2 实施中发现的两个硬问题（都已解决，但值得记录）

1. **`es2015` 与 Emscripten 产物冲突**：`build.target = 'es2015'`，而 jassub 的 worker glue 含 BigInt 等
   ES2020 语法；更麻烦的是 `jassub.js` 里有 `new Worker(new URL('./worker/worker.js', import.meta.url))`，
   **打包器会静态识别这个模式**并把 worker 当独立入口打包 —— 无论是否传 `workerUrl` 都躲不开。
   解法：用 esbuild 把 jassub 预打包成自托管 ESM（`public/jassub/jassub.bundle.js`），运行时动态 import，
   完全不经过应用构建管线（uhdnow 也是自托管 `/jassub/<版本>/`）。
2. **libmedia 的公开产物不完整**：jsDelivr 对超过 50 MB 的仓库包会返回
   `403 Package size exceeded the configured limit of 50 MB`；raw.githubusercontent 与作者 gh-pages
   的 `dist` 只提交了一部分文件。实测 `truehd` 在三个源上**全部取不到**。
   解法：同步脚本按多源回退并列出取不到的文件；缺失编码的软解会失败并**自动回退原生**。

### 9.3 验证证据

| 项目 | 结果 |
|---|---|
| 单元测试 | **68 个用例全部通过**（能力探测 23 / 播放策略 12 / 时间轴门面 17 / ASS 渲染 16） |
| 类型检查 | `tsc -b` 无错误 |
| 生产构建 | `npm run build` 成功，`dist/jassub/` 含 worker + 双 wasm + 兜底字体 |
| Lint（新增文件） | 0 错误 0 警告（历史文件的 143 个错误是既有问题；`Cannot access refs during render` 基线 4 处 → 现在 3 处，无回归） |
| 资源同步 | `sync-player-runtime --libmedia` 实测下载 13/14 个文件（仅 `truehd` 三源皆缺），wasm 魔数校验通过 |
| 未动的东西 | 默认仍是**原生优先**；libmedia 默认关闭；自托管 libmedia 需显式执行命令（避免替用户做 GPL 分发决定） |

### 9.4 尚未验证的部分（诚实声明）

以下必须在**真实浏览器 + 真实服务器**上验证，我无法在此环境完成：

1. libass 实际渲染效果与字体回退（wasm 内无系统字体，中文字幕需 `VITE_LIBASS_FONT_URLS` 或服务端 fallback 字体）；
2. libmedia 的真实解码性能（1080p HEVC 10bit 能否实时）、seek 行为、音画同步；
3. 时间轴门面在长片、频繁 seek、切轨场景下的稳定性；
4. Emby（非 Jellyfin）媒体端点的 CORS 响应头（§8.5 只在 Jellyfin 官方 demo 上实测过）。

建议的验证顺序：先用官方 demo + 本地 1080p HEVC 文件确认性能阈值，再在真实 Emby 上开启
`VITE_LIBMEDIA_ENABLED=true` 观察「本地软解」角标与 CPU 占用。

---

## 10. 附录：核实方法与原始证据

**校验命令**

```bash
# 线上文件与本地镜像逐字节比对
curl -sS -o /tmp/live-hevc.wasm https://www.uhdnow.com/wasm/decode/hevc-simd.wasm
shasum -a 256 /tmp/live-hevc.wasm /Users/miaopasi/Downloads/uhdnow-wasm/decode/hevc-simd.wasm
# → 63576fc0752535da9f7f1374e89ab12c22a0cd4425639f0f8162e589af7faf27（两者一致）

# MANIFEST 全量校验（127 个实体文件全部通过；51 个 encode/* 为站点 404）
python3 - <<'PY'
import json,hashlib,os
m=json.load(open('/Users/miaopasi/Downloads/uhdnow-wasm/MANIFEST.json'))
ok=bad=miss=0
for f in m['files']:
    p='/Users/miaopasi/Downloads/uhdnow-wasm/'+f['path']
    if not os.path.exists(p): miss+=1; continue
    (ok:=ok+1) if hashlib.sha256(open(p,'rb').read()).hexdigest()==f.get('sha256') else (bad:=bad+1)
print(ok,bad,miss)
PY
```

**wasm 导入/导出表解析**：自写 Python 解析 Section 2（import）/Section 7（export），无第三方依赖；结论见 §1.2 / §1.4。

**反混淆来源**：`/Users/miaopasi/Downloads/uhdnow-wasm/reference/site-play-chunk.js`（117 KB，进页面预取逻辑 / libass 配置）与 `site-avplayer-chunk.js`（597 KB，引擎按 codecId 取解码器 / 三级管线 / 回落链）。

**编译成本实测**：Apple M5 / Node v26.8.2，`WebAssembly.compile()`：`hevc-simd.wasm` 1.13 MiB → 2 ms；`h264-simd.wasm` 1.64 MiB → 1 ms。

**辅助脚本**：本仓库新增 [`tools/analyze-codecs.py`](../tools/analyze-codecs.py)（只读，无第三方依赖）
- `--selftest`：用内置样本验证聚合逻辑（已通过 ✅）
- `--server/--api-key`：统计片源编码分布并给出「要不要 wasm 软解」的判读（需要 Emby/Jellyfin）
- `--probe-strm N`：逐条探测 STRM 是「302 直连远端」还是「Emby 代理」，以及目标是否带 CORS/Range（需要 Emby/Jellyfin）
- **`--probe-url URL`：直接探测任意媒体直链的 CORS / Range / 重定向链，不需要任何服务器**（可重复传多个 URL）。例：
  ```bash
  python3 tools/analyze-codecs.py --probe-url "https://你的网盘直链/xxx.mkv"
  ```
- `--json` / `--from-json`：便于接入别的流程或离线分析
- 已用模拟 Emby 服务验证：302→无 CORS 直链、302→有 CORS 直链、Emby 自代理三种分支判定正确；并验证**探测远端时不会把你的 API Key 作为请求头发出去**（只对自己的服务器带鉴权头）

**外部事实来源**：[zhaohappy/libmedia](https://github.com/zhaohappy/libmedia)（LGPL-3.0，376★，2026-06 更新）· [npm @libmedia/avplayer](https://www.npmjs.com/package/@libmedia/avplayer)（1.3.1，LGPL-3.0-or-later）· [ThaUnknown/jassub](https://github.com/ThaUnknown/jassub)（MIT，202★）· [libass/libass](https://github.com/libass/libass)（ISC）· [libmedia 在线 demo](https://zhaohappy.github.io/libmedia/test/avplayer.html)。
