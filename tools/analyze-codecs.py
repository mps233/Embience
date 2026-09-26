#!/usr/bin/env python3
"""
统计 Emby / Jellyfin 媒体库的编码分布，判断「客户端 wasm 软解」到底值不值得做。

只读脚本：只调用 /Items 查询接口，不修改任何数据。

用法：
    python3 tools/analyze-codecs.py --server http://192.168.1.10:8096 --api-key <你的 API Key>
    python3 tools/analyze-codecs.py --server http://... --api-key ... --types Movie,Episode
    python3 tools/analyze-codecs.py --from-json saved-items.json      # 离线分析已保存的响应
    python3 tools/analyze-codecs.py --selftest                        # 用内置样本验证聚合逻辑

API Key 获取：Emby/Jellyfin 后台 → 控制台 → API 密钥 → 新建。
"""

from __future__ import annotations

import argparse
import collections
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

# ---- 判定规则（与 Embience 现有策略对齐，见 src/services/player/videoService.ts）----

# 浏览器普遍能原生硬解的编码（不含 HEVC：Chrome/Firefox 多数机器不行，要看具体平台）
NATIVELY_PLAYABLE_VIDEO = {"h264", "avc", "avc1", "vp8", "vp9", "av1", "av01", "mpeg4"}

# HEVC 属于「看平台」：Safari/部分 Edge 可以，多数 Chrome/Firefox 不行
PLATFORM_DEPENDENT_VIDEO = {"hevc", "h265", "hvc1", "hev1"}

# 浏览器基本不能播、需要服务端处理或客户端软解的编码
NEEDS_CLIENT_OR_SERVER_VIDEO = {
    "mpeg2video", "mpeg1video", "vc1", "wmv", "wmv3", "msmpeg4", "theora",
    "vvc", "h266", "mpeg2", "dvvideo", "h261", "h263", "rv40", "rv30",
}

# 音频：Embience 目前用黑名单强制服务端处理（视频 copy + 音频转码）
AUDIO_NEEDS_HANDLING = {
    "dts", "dca", "dtshd_ma", "dtshd_hra", "truehd", "mlp", "pcm", "pcm_s16le",
    "pcm_s24le", "flac", "alac", "ape", "vorbis", "wma", "wmav2", "ra", "cook",
}

# wasm 软解能覆盖的视频编码（站点镜像里有对应解码器）
WASM_COVERED_VIDEO = {
    "h264", "hevc", "av1", "vp8", "vp9", "mpeg2video", "mpeg4", "msmpeg4",
    "theora", "vvc", "wmv", "dvvideo", "h261", "h263", "ra", "mjpeg",
}


def norm(codec: str | None) -> str:
    return (codec or "").strip().lower()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """不自动跟随重定向，用来观察 Emby 是否 302 到远端直链。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D102
        return None


def http_probe(url: str, headers: dict | None = None, follow: bool = False,
               timeout: int = 20) -> tuple[int, dict, str]:
    """带 Range 的探测请求：返回 (状态码, 响应头, 最终 URL)。出错时返回状态码 0。"""
    req = urllib.request.Request(url, method="GET")
    req.add_header("Range", "bytes=0-1")
    req.add_header("User-Agent", "Mozilla/5.0 (compatible; embience-probe/1.0)")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    opener = urllib.request.build_opener(
        urllib.request.HTTPRedirectHandler if follow else NoRedirect)
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers), resp.geturl()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers or {}), url
    except Exception as e:  # noqa: BLE001
        return 0, {"x-error": str(e)}, url


def _cors_of(headers: dict) -> str | None:
    for k, v in headers.items():
        if k.lower() == "access-control-allow-origin":
            return v
    return None


def _range_ok(status: int, headers: dict) -> bool:
    if status == 206:
        return True
    for k, v in headers.items():
        if k.lower() == "accept-ranges" and "bytes" in (v or "").lower():
            return True
    return False


def _safe_label(url: str) -> str:
    """只展示 host:port + 路径前缀，避免把签名 token 打印出来。"""
    try:
        u = urllib.parse.urlparse(url)
        path = (u.path or "/")[:36]
        return f"{u.scheme}://{u.netloc}{path}"
    except Exception:  # noqa: BLE001
        return url[:60]


def probe_raw_urls(urls: list[str]) -> list[dict]:
    """直接探测任意媒体 URL（不依赖 Emby）：CORS / Range / 重定向链。"""
    rows: list[dict] = []
    for url in urls:
        row: dict = {"input": _safe_label(url), "chain": [], "final": "", "status": 0,
                     "cors": None, "range": False, "type": ""}
        cur = url
        for _ in range(5):  # 最多跟 5 跳
            status, headers, _ = http_probe(cur)
            if status == 0:
                row["error"] = headers.get("x-error", "请求失败")
                break
            row["chain"].append(status)
            loc = next((v for k, v in headers.items() if k.lower() == "location"), None)
            if status in (301, 302, 303, 307, 308) and loc:
                cur = urllib.parse.urljoin(cur, loc)
                row["final"] = _safe_label(cur)
                continue
            row["status"] = status
            row["cors"] = _cors_of(headers)
            row["range"] = _range_ok(status, headers)
            row["type"] = next((v for k, v in headers.items()
                                if k.lower() == "content-type"), "") or ""
            row["final"] = row["final"] or _safe_label(cur)
            break
        rows.append(row)
    return rows


def report_raw_probe(rows: list[dict]) -> str:
    out = ["\n" + "=" * 68, "直链探测（CORS / Range）——决定 libmedia 能否直接取流", "=" * 68]
    ok = 0
    for r in rows:
        if r.get("error"):
            out.append(f"  · {r['input']} → ❌ {r['error']}")
            continue
        cors = f"✅ {r['cors']}" if r["cors"] else "❌ 无 ACAO"
        rng = "✅" if r["range"] else "❌"
        chain = " → ".join(str(c) for c in r["chain"])
        out.append(f"  · {r['input']}")
        out.append(f"      状态链 {chain} | 最终 {r['final']}")
        out.append(f"      CORS {cors} | Range {rng} | {r['type'] or '未标注类型'}")
        if r["cors"] and r["range"]:
            ok += 1
    usable = sum(1 for r in rows if r.get("cors") and r.get("range"))
    out.append("")
    out.append(f"  可直接被 libmedia 取流（有 CORS 且支持 Range）：{usable} / {len(rows)}")
    if rows and usable == len(rows):
        out.append("  结论：✅ 这条源可以直接上 libmedia 软解。")
    elif rows and usable == 0:
        out.append("  结论：❌ 缺 CORS 或缺 Range —— libmedia 取不了流（原生 <video> 却可能正常）。")
        out.append("        解法：① 源站加 Access-Control-Allow-Origin；② 自建 nginx 反代成同源。")
    elif rows:
        out.append("  结论：⚠️ 部分可用，需要针对不可用的那部分补反代或加头。")
    out.append("")
    out.append("  提示：原生 <video> 不需要 CORS，所以「现在能播」不代表「换成 libmedia 还能播」。")
    return "\n".join(out)


def short(path: str | None, keep: int = 2) -> str:
    """只保留路径末尾几段，避免把完整目录结构打出来。"""
    if not path:
        return ""
    parts = [p for p in path.replace("\\", "/").split("/") if p]
    return "/".join(parts[-keep:])


def analyze(items: list[dict]) -> dict:
    """把 MediaSources 列表聚合成统计结果。"""
    c = {
        "items": 0,
        "with_source": 0,
        "strm": 0,
        "video": collections.Counter(),
        "audio": collections.Counter(),
        "container": collections.Counter(),
        "resolution": collections.Counter(),
        "multichannel": 0,
        "unknown_video": 0,
        "video_needs_wasm_or_server": 0,
        "video_platform_dependent": 0,
        "video_native": 0,
        "audio_needs_handling": 0,
        "samples_wasm": [],
        "samples_audio": [],
    }

    for it in items:
        c["items"] += 1
        sources = it.get("MediaSources") or []
        if not sources:
            continue
        c["with_source"] += 1
        src = sources[0]
        path = src.get("Path") or it.get("Path") or ""
        is_strm = path.lower().endswith(".strm")
        if is_strm:
            c["strm"] += 1
        if src.get("Container"):
            c["container"][norm(src["Container"])] += 1

        streams = src.get("MediaStreams") or []
        v = next((s for s in streams if (s.get("Type") or "").lower() == "video"), None)
        a = next((s for s in streams if (s.get("Type") or "").lower() == "audio"), None)

        if v is None:
            c["unknown_video"] += 1
        else:
            vc = norm(v.get("Codec"))
            c["video"][vc or "?"] += 1
            h = v.get("Height") or 0
            if h:
                bucket = "4K+" if h >= 2000 else "1080p" if h >= 1000 else "720p" if h >= 700 else "<720p"
                c["resolution"][bucket] += 1
            if vc in NEEDS_CLIENT_OR_SERVER_VIDEO:
                c["video_needs_wasm_or_server"] += 1
                if len(c["samples_wasm"]) < 5:
                    c["samples_wasm"].append(f"{vc} {v.get('Width')}x{h} · {short(path)}")
            elif vc in PLATFORM_DEPENDENT_VIDEO:
                c["video_platform_dependent"] += 1
            elif vc in NATIVELY_PLAYABLE_VIDEO:
                c["video_native"] += 1
            else:
                c["video_needs_wasm_or_server"] += 1
                if len(c["samples_wasm"]) < 5:
                    c["samples_wasm"].append(f"{vc or '?'} {v.get('Width')}x{h} · {short(path)}")

        if a is not None:
            ac = norm(a.get("Codec"))
            c["audio"][ac or "?"] += 1
            ch = a.get("Channels") or 0
            layout = (a.get("ChannelLayout") or "").lower()
            if ch > 2 or "5.1" in layout or "7.1" in layout or "atmos" in layout:
                c["multichannel"] += 1
            if ac in AUDIO_NEEDS_HANDLING or ch > 2 or "5.1" in layout or "7.1" in layout:
                c["audio_needs_handling"] += 1
                if len(c["samples_audio"]) < 5:
                    c["samples_audio"].append(f"{ac} {ch}ch · {short(path)}")

    return c


def pct(n: int, d: int) -> str:
    return f"{(100.0 * n / d):5.1f}%" if d else "  n/a"


def report(c: dict) -> str:
    out: list[str] = []
    n = c["with_source"] or 1
    out.append("=" * 68)
    out.append(f"媒体项 {c['items']} 个，其中有媒体源 {c['with_source']} 个；STRM {c['strm']} 个 "
               f"({pct(c['strm'], n)})")
    out.append("=" * 68)

    def dist(title: str, counter: collections.Counter, top: int = 12) -> None:
        out.append(f"\n{title}")
        total = sum(counter.values()) or 1
        for k, v in counter.most_common(top):
            out.append(f"  {k:<16} {v:>6}  {pct(v, total)}")
        if len(counter) > top:
            out.append(f"  ...（另有 {len(counter) - top} 种）")

    dist("视频编码分布", c["video"])
    dist("音频编码分布", c["audio"])
    dist("容器分布", c["container"])
    dist("分辨率分布", c["resolution"])

    out.append("\n" + "-" * 68)
    out.append("判读")
    out.append("-" * 68)
    out.append(f"  视频：原生可播 {c['video_native']} ({pct(c['video_native'], n)})")
    out.append(f"        看平台(HEVC 等) {c['video_platform_dependent']} "
               f"({pct(c['video_platform_dependent'], n)})")
    out.append(f"        需要 wasm 软解或服务端转码 {c['video_needs_wasm_or_server']} "
               f"({pct(c['video_needs_wasm_or_server'], n)})")
    if c["unknown_video"]:
        out.append(f"        无视频流/未识别 {c['unknown_video']} ({pct(c['unknown_video'], n)})")
    out.append(f"  音频：需要处理（黑名单/多声道）{c['audio_needs_handling']} "
               f"({pct(c['audio_needs_handling'], n)})，其中多声道 {c['multichannel']}")

    if c["samples_wasm"]:
        out.append("\n  需要 wasm 软解的样本（最多 5 条）：")
        for s in c["samples_wasm"]:
            out.append(f"    · {s}")
    if c["samples_audio"]:
        out.append("\n  需要处理音轨的样本（最多 5 条）：")
        for s in c["samples_audio"]:
            out.append(f"    · {s}")

    # 结论
    out.append("\n" + "=" * 68)
    v_need = c["video_needs_wasm_or_server"] + c["video_platform_dependent"]
    if c["video_needs_wasm_or_server"] == 0 and c["video_platform_dependent"] == 0:
        out.append("结论：视频编码全是浏览器原生可播的 → 不需要 wasm 软解。")
        out.append("      STRM + 弱服务器的正解是「别触发转码」：让浏览器 DirectPlay 直链原片，")
        out.append("      只处理音轨（服务端纯音频转码很便宜，或客户端解音频）。")
    elif v_need / n >= 0.3:
        out.append(f"结论：{pct(v_need, n)} 的片源在多数浏览器上无法原生播放 → 客户端 wasm 软解有明确收益，")
        out.append("      值得按报告里的阶段 1→3 推进（先用官方 demo 验证直链可达性与软解实时性）。")
    else:
        out.append(f"结论：只有 {pct(v_need, n)} 的片源需要软解 → 收益面较窄，")
        out.append("      优先做「能力探测 + 直连优先」的低成本改造，wasm 软解可延后或只作为兜底。")
    out.append("=" * 68)
    return "\n".join(out)


def probe_strm_targets(server: str, api_key: str, items: list[dict], sample: int) -> dict:
    """探测 STRM/远程直链的可用性：Emby 是 302 直连还是自己代理？直链给不给 CORS？

    这决定了「客户端 wasm 软解（libmedia 走 fetch + byte-range）」到底能不能用：
    libmedia 对 CORS 是硬要求，而原生 <video> 不是。
    """
    base = server.rstrip("/")
    result = {
        "checked": 0,
        "redirect_to_remote": 0,
        "served_by_server": 0,
        "remote_has_cors": 0,
        "remote_no_cors": 0,
        "server_has_cors": 0,
        "server_no_cors": 0,
        "range_ok": 0,
        "range_missing": 0,
        "rows": [],
        "errors": [],
    }

    def fetch_head(url: str, follow: bool, auth: bool = False) -> tuple[int, dict, str]:
        """auth=True 只用于请求你自己的 Emby，避免把 API Key 泄露给第三方 CDN。"""
        headers = {}
        if auth:
            headers = {
                "X-Emby-Token": api_key,
                "Authorization": f'MediaBrowser Token="{api_key}"',
            }
        return http_probe(url, headers=headers, follow=follow)

    def host_of(url: str) -> str:
        try:
            u = urllib.parse.urlparse(url)
            return u.hostname or "?"
        except Exception:  # noqa: BLE001
            return "?"

    for it in items:
        if result["checked"] >= sample:
            break
        sources = it.get("MediaSources") or []
        if not sources:
            continue
        src = sources[0]
        item_id = it.get("Id")
        if not item_id:
            continue
        msid = src.get("Id") or ""
        q = urllib.parse.urlencode({
            "Static": "true",
            "EnableRedirection": "true",
            "MediaSourceId": msid,
            "api_key": api_key,
        })
        stream_url = f"{base}/Videos/{item_id}/stream?{q}"
        try:
            status, headers, _ = fetch_head(stream_url, follow=False, auth=True)
        except Exception as e:  # noqa: BLE001
            result["errors"].append(f"{item_id}: {e}")
            continue

        result["checked"] += 1
        row = {"id": item_id, "emby_status": status, "mode": "", "cors": "", "range": ""}

        location = headers.get("Location") or headers.get("location")
        if status in (301, 302, 303, 307, 308) and location:
            row["mode"] = "302 直连远端"
            result["redirect_to_remote"] += 1
            try:
                s2, h2, _ = fetch_head(location, follow=False)
            except Exception as e:  # noqa: BLE001
                row["cors"] = f"探测远端失败: {e}"
                result["errors"].append(f"{item_id} remote: {e}")
                result["rows"].append(row)
                continue
            acao = _cors_of(h2)
            row["remote_host"] = host_of(location)
            row["remote_status"] = s2
            if acao:
                result["remote_has_cors"] += 1
                row["cors"] = f"✅ {acao}"
            else:
                result["remote_no_cors"] += 1
                row["cors"] = "❌ 无 ACAO"
            if _range_ok(s2, h2):
                result["range_ok"] += 1
                row["range"] = "✅"
            else:
                result["range_missing"] += 1
                row["range"] = "❌"
        else:
            row["mode"] = "服务端代理"
            result["served_by_server"] += 1
            acao = _cors_of(headers)
            if acao:
                result["server_has_cors"] += 1
                row["cors"] = f"✅ {acao}"
            else:
                result["server_no_cors"] += 1
                row["cors"] = "❌ 无 ACAO"
            if _range_ok(status, headers):
                result["range_ok"] += 1
                row["range"] = "✅"
            else:
                result["range_missing"] += 1
                row["range"] = "❌"
        result["rows"].append(row)

    return result


def report_probe(p: dict) -> str:
    out = ["\n" + "=" * 68, "STRM / 直链探测结果（决定 libmedia 能不能直接用）", "=" * 68]
    if not p["checked"]:
        out.append("  没有探测到任何可用的媒体项（检查 API Key / 媒体库是否为空）。")
        for e in p["errors"][:5]:
            out.append(f"  错误：{e}")
        return "\n".join(out)

    out.append(f"  探测 {p['checked']} 条：Emby 302 直连远端 {p['redirect_to_remote']} 条，"
               f"服务端代理 {p['served_by_server']} 条")
    out.append("")
    for r in p["rows"]:
        host = r.get("remote_host") or "本机 Emby"
        out.append(f"  · [{r['mode']}] 远端 {host} | CORS {r['cors']} | Range {r['range']}")

    usable = p["remote_has_cors"] + p["server_has_cors"]
    out.append("")
    out.append(f"  带 CORS（libmedia 可直取）：{usable} / {p['checked']}")
    out.append(f"  缺 CORS（libmedia 播不了，原生 video 能播）：{p['checked'] - usable} / {p['checked']}")
    out.append("")
    if usable == p["checked"]:
        out.append("  结论：直链合规 ✅ —— libmedia 的 wasm 软解路径在你的链路上是通的。")
    elif usable == 0:
        out.append("  结论：全部缺 CORS ❌ —— 直接上 libmedia 会一条都播不了。")
        out.append("        必须先解决取流：① 让源站加 CORS 头；或 ② 自建 nginx 反代（同源，")
        out.append("        代价是流量走你的服务器，但不占 CPU，对弱服务器是可接受的交换）。")
    else:
        out.append("  结论：混合 ⚠️ —— 需要先补齐缺 CORS 的那部分（同样两条路：源站加头 / 自建反代）。")
    if p["range_missing"]:
        out.append(f"  另注意：{p['range_missing']} 条不支持 Range/206，软解的 seek 会受影响。")
    if p["errors"]:
        out.append("\n  探测中的错误（最多 5 条）：")
        for e in p["errors"][:5]:
            out.append(f"    · {e}")
    return "\n".join(out)


def fetch_items(server: str, api_key: str, types: str, page: int, max_items: int) -> list[dict]:
    base = server.rstrip("/")
    items: list[dict] = []
    start = 0
    while len(items) < max_items:
        q = urllib.parse.urlencode({
            "Recursive": "true",
            "IncludeItemTypes": types,
            "Fields": "MediaSources,Path",
            "Limit": page,
            "StartIndex": start,
            "api_key": api_key,
        })
        req = urllib.request.Request(f"{base}/Items?{q}")
        # 两种服务器的鉴权头都带上，互不冲突
        req.add_header("X-Emby-Token", api_key)
        req.add_header("Authorization", f'MediaBrowser Token="{api_key}"')
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                data = json.load(resp)
        except urllib.error.HTTPError as e:
            print(f"[错误] 服务器返回 HTTP {e.code}：{e.reason}", file=sys.stderr)
            print("       常见原因：API Key 无效、服务器地址不对、或该用户无权限。", file=sys.stderr)
            sys.exit(2)
        except Exception as e:  # noqa: BLE001
            print(f"[错误] 请求失败：{e}", file=sys.stderr)
            sys.exit(2)

        batch = data.get("Items") or []
        if not batch:
            break
        items.extend(batch)
        start += len(batch)
        print(f"  已取 {len(items)} / {data.get('TotalRecordCount', '?')} 项", file=sys.stderr)
        if start >= (data.get("TotalRecordCount") or 0):
            break
    return items[:max_items]


def selftest() -> int:
    fixture = [
        {"MediaSources": [{"Path": "/m/a.strm", "Container": "mkv", "MediaStreams": [
            {"Type": "Video", "Codec": "hevc", "Width": 1920, "Height": 1080},
            {"Type": "Audio", "Codec": "dts", "Channels": 6, "ChannelLayout": "5.1"}]}]},
        {"MediaSources": [{"Path": "/m/b.strm", "Container": "mp4", "MediaStreams": [
            {"Type": "Video", "Codec": "h264", "Width": 1920, "Height": 1080},
            {"Type": "Audio", "Codec": "aac", "Channels": 2}]}]},
        {"MediaSources": [{"Container": "mkv", "MediaStreams": [
            {"Type": "Video", "Codec": "mpeg2video", "Width": 720, "Height": 480},
            {"Type": "Audio", "Codec": "eac3", "Channels": 6, "ChannelLayout": "5.1"}]}]},
        {"MediaSources": []},
    ]
    c = analyze(fixture)
    ok = (
        c["items"] == 4 and c["with_source"] == 3 and c["strm"] == 2
        and c["video"]["hevc"] == 1 and c["video_native"] == 1
        and c["video_platform_dependent"] == 1
        and c["video_needs_wasm_or_server"] == 1
        and c["audio_needs_handling"] == 2
    )
    print(report(c))
    print("\n[selftest]", "通过 ✅" if ok else "失败 ❌")
    return 0 if ok else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="统计 Emby/Jellyfin 编码分布，判断是否需要客户端 wasm 软解")
    ap.add_argument("--server", help="例如 http://192.168.1.10:8096")
    ap.add_argument("--api-key", help="Emby/Jellyfin API Key")
    ap.add_argument("--types", default="Movie,Episode", help="默认 Movie,Episode")
    ap.add_argument("--page", type=int, default=500, help="每页条数，默认 500")
    ap.add_argument("--max-items", type=int, default=20000, help="最多扫描多少项")
    ap.add_argument("--from-json", help="直接分析已保存的 /Items 响应 JSON")
    ap.add_argument("--probe-strm", type=int, default=0, metavar="N",
                    help="额外探测 N 条 STRM/远程直链是否带 CORS、是否支持 Range（需要 Emby 服务器）")
    ap.add_argument("--probe-url", action="append", metavar="URL",
                    help="直接探测任意媒体直链的 CORS/Range（可重复；不需要 Emby 服务器）")
    ap.add_argument("--json", action="store_true", help="以 JSON 输出统计结果")
    ap.add_argument("--selftest", action="store_true", help="用内置样本验证聚合逻辑")
    args = ap.parse_args()

    if args.selftest:
        return selftest()

    if args.probe_url:
        raw = probe_raw_urls(args.probe_url)
        print(json.dumps(raw, ensure_ascii=False, indent=2) if args.json
              else report_raw_probe(raw))

    if args.from_json:
        with open(args.from_json, encoding="utf-8") as f:
            data = json.load(f)
        items = data.get("Items") if isinstance(data, dict) else data
    elif args.server and args.api_key:
        items = fetch_items(args.server, args.api_key, args.types, args.page, args.max_items)
    else:
        if not args.probe_url:
            ap.print_help()
            return 1
        return 0

    c = analyze(items)
    if args.json:
        print(json.dumps({k: (dict(v) if isinstance(v, collections.Counter) else v)
                          for k, v in c.items()}, ensure_ascii=False, indent=2))
    else:
        print(report(c))

    if args.probe_strm and args.server and args.api_key:
        probe = probe_strm_targets(args.server, args.api_key, items, args.probe_strm)
        if args.json:
            print(json.dumps(probe, ensure_ascii=False, indent=2))
        else:
            print(report_probe(probe))
    return 0


if __name__ == "__main__":
    sys.exit(main())
