---
name: bilibili-video-download
description: Download a single Bilibili (哔哩哔哩/B站) video as a playable MP4 (up to 1080P+ via QR-code login), optionally with danmaku (XML) and CC subtitles (SRT), with no third-party dependencies, using the verified WBI-signed playurl protocol. Use when the user supplies a bilibili.com link, a BV number, an av number, or a b23.tv short link and wants the video file saved locally, with title/uploader metadata, danmaku, or subtitles. Also use when the user asks to log in to Bilibili for higher quality (generates a QR PNG to scan with the app). Do not use for bulk/favorites downloading, re-uploading copyrighted content, or bypassing VIP / charging-exclusive locks.
metadata:
  when_to_use: 用户给出 B 站视频链接、BV 号、av 号或 b23.tv 短链，要下载视频文件；或需要弹幕/CC字幕；或要扫码登录拿更高清晰度
---

# Bilibili Video Download

## Overview

Fetch one Bilibili video as a **playable MP4 (H.264 + AAC)** plus title metadata, optionally with
**danmaku (XML)** and **CC subtitles (SRT)**, from Bilibili's unofficial web endpoints.
`scripts/bilibili_fetch.cjs` and the vendored QR encoder (`scripts/qrcode/`, MIT) are plain Node —
no npm install. ffmpeg is optional: used to merge DASH tracks for >720P, auto-detected at runtime.

Two quality paths, chosen automatically:
- **qn ≤ 64 (720P and below): MP4 direct link** — single file with audio, works for guests.
- **qn > 64: DASH split tracks** — needs login for 1080P+/4K; the script downloads video+audio
  and merges them with ffmpeg if present (otherwise keeps both parts and prints the merge command).

Personal use only. Charging-exclusive (`is_preview`) content is a hard stop — tell the user.

## Login (QR code)

```bash
node scripts/bilibili_fetch.cjs --login
```

Generates a QR PNG (printed as an **absolute path**), then polls for ~180 s. Scan it with the
Bilibili app; on confirm the script saves credentials to `~/.bilibili-skill/credentials.json`
(mode 0600) and all later downloads carry the session. `--logout` clears it. Env `BILI_SESSDATA`
overrides saved credentials.

Ask the user before running `--login`, and remind them where the PNG is.

## Quick start

```bash
# 1) 先探，不写盘：标题、UP主、选定清晰度、有无音轨
node scripts/bilibili_fetch.cjs BV1GJ411x7h7 --probe

# 2) 默认下载（游客 720P MP4 单文件）
node scripts/bilibili_fetch.cjs "https://www.bilibili.com/video/BV1GJ411x7h7" --out "D:/TMP/myproject"

# 3) 登录态高画质（DASH 1080P+，ffmpeg 自动合流）+ 弹幕 + 字幕
node scripts/bilibili_fetch.cjs BV1GJ411x7h7 --out "D:/TMP/myproject" --qn 112 --danmaku --subtitle
```

Accepts a bare BV/av number, any bilibili.com video URL, or a b23.tv short link.
Options: `--out DIR`, `--qn N` (120|116|112|80|74|64|32|16, default 64), `--danmaku`, `--subtitle`,
`--probe`, `--force`, `--login`, `--logout`.

## Workflow

1. **Decide quality with the user.** Default `--qn 64` works without login and produces a single
   MP4. For 1080P+ the user must log in (`--login` first) and ffmpeg must exist (or you'll get
   separate tracks). Probe first to see what the video actually offers.
2. **Probe before committing.** Run `--probe` and read: 标题, UP主, 选定 quality, 形式
   (MP4 单文件 / DASH 分轨), and 分P count. Multi-part videos take part 1 only — say so.
3. **Download.** Run without `--probe`, pointing `--out` at the target directory.
4. **Verify, don't trust the exit code.** The `校验:` line shows container/size; for merged
   DASH it says `mp4 (dash merged)`. With ffprobe, confirm `video`+`audio` streams (and
   `1920x1080` when `--qn 112`).
5. **Report absolute paths** for every file written (video, danmaku XML, each SRT).

## Output layout

Given `--out DIR` for 【官方 MV】Never Gonna Give You Up with all options:

| File | Content |
| --- | --- |
| `DIR/【官方 MV】Never Gonna Give You Up.mp4` | video (merged if DASH), title-sanitized name |
| `DIR/【官方 MV】Never Gonna Give You Up.danmaku.xml` | live danmaku pool (~1200 rows for pinned sample) |
| `DIR/【官方 MV】Never Gonna Give You Up.<lan>.srt` | CC subtitle per language (login required to list) |
| `DIR/bilibili-login-qr.png` | (only during `--login`, written to CWD) |

Filenames sanitized for Windows (`\/:*?"<>|` → space, trailing dots stripped, ≤120 chars).
SRT files get a UTF-8 BOM for player compatibility.

## Non-obvious rules

- **Quality vs mode is a trade, not a ladder.** MP4 mode (`platform=html5&fnval=1`) is capped at
  720P **even when logged in** — measured: accept lists 112/80 but durl returns qn 64. Only DASH
  (`fnval=4048&platform=pc`) delivers 1080P+/4K, and its tracks are silent until merged. Pick MP4
  for ≤720P, DASH only when the user actually wants >720P.
- **`undefined` params must not enter WBI signing.** `buildSignedQuery` now filters
  `undefined/null/''` — passing `high_quality: undefined` used to sign the literal string
  `"undefined"` and playurl answered `-400` with no hint. Keep that filter.
- **`accept_quality` lies.** It lists everything up to 1080P+/4K regardless of entitlement;
  pick from the actual `dash.video[]` / `durl[]` lists only.
- **A WBI failure is silent.** Wrong `w_rid`/`wts` returns `data.v_voucher` with `code: 0`.
  A stable `-403` means the nav salt (rotates daily) went stale — refresh once, retry once.
- **WBI signing format traps.** `wts` is **seconds**; spaces encode as `%20`; `!'()*` stripped
  from values; two official vectors pinned in tests. Run offline suite after touching this.
- **Version info broke the QR once.** The vendored encoder's version info block must be
  `version<<12 | BCH-remainder` with **no XOR mask**, bits LSB-first at
  `row=floor(i/3), col=size-11+i%3`. Wrong placement → app can't scan. Pinned against the
  upstream `qrcode` package output (0-diff) in the offline suite.
- **Danmaku is deflate-compressed XML.** `comment.bilibili.com/<cid>.xml` returns zlib-deflate;
  try `inflateSync` → `inflateRawSync` → raw. `~1200` rows is the live-pool cap, not a bug.
- **CC subtitles need login to even list.** `/x/player/wbi/v2` returns `subtitles: []` for
  guests (`need_login_subtitle: true`). With credentials the list appears; each entry's
  `subtitle_url` is a JSON to convert to SRT (`from`/`to` are **seconds**, multiply by 1000).
- **b23.tv needs the 302 itself.** Resolve with redirects disabled and read `Location`.
- **Stream links expire in 120 min** and 403 without `Referer: https://www.bilibili.com/`.
  Re-run playurl instead of reusing URLs.
- **Charging-exclusive (`is_preview`) is a hard stop.** Tell the user; don't probe further.

## Failure handling

| Symptom | Meaning / action |
| --- | --- |
| `-400` on playurl after param change | a param was passed as `undefined` and signed literally → check buildSignedQuery filter |
| signed endpoints stable `-403` | stale WBI salt → refresh nav keys, retry once |
| `code: 0` but `v_voucher` present | WBI signature wrong → check w_rid/wts generation |
| `-412` | rate-limited → back off; confirm buvid cookies attached |
| 403 on stream URL | missing Referer/UA or expired link → re-run playurl |
| `-404` on view | wrong BV or deleted video |
| `62012` | uploader-only visibility — stop |
| QR app won't scan | version-info bits wrong (see protocol.md) → run offline QR diff test |
| 合流失败 / no ffmpeg | script keeps `.v.m4s` + `.a.m4s` and prints the merge command — surface both paths to the user |
| `无法解析 b23.tv 短链` | link revoked or non-video — ask for full URL |

## Tests

```bash
node tests/run_tests.cjs            # 纯函数 + 真实视频（probe/下载/弹幕/1080P 合流断言）
node tests/run_tests.cjs --offline  # 只跑纯函数（WBI 向量、QR 矩阵、SRT 转换等）
node tests/run_tests.cjs --keep     # 保留临时输出目录以便检查
```

97 checks (75 offline + 22 live) as of 2026-12-10. The live suite pins BV1GJ411x7h7 (Rick Astley
NGGYU official MV): guest 720P MP4 with ffprobe-confirmed audio, danmaku ≥1200 rows, and — when
credentials exist — the 1080P+ DASH merge asserting a 1920x1080 dual-stream file. Offline pins
the official WBI vectors, av↔BV pairs, and QR matrices against the upstream `qrcode` package.

## Resources

- `scripts/bilibili_fetch.cjs` — the downloader. Run it; don't paste its source. Exports pure
  functions (`av2bv`, `parseVideoId`, `signWbi`, `selectVideoStream`, `subtitleJsonToSrt`,
  `qrMatrixToPng`, ...) for tests; self-runs only as `require.main`.
- `scripts/qrcode/` — vendored QR encoder (qrcode@1.5.4 core, MIT, byte-only; `dijkstrajs/` is a
  stub). `makeQR(text, ecc)` → `{ size, data }`; render via `qrMatrixToPng`.
- `references/protocol.md` — WBI vectors, av↔BV math, MP4 vs DASH, QR login, danmaku/subtitle
  endpoints, failure triage. Load it when a request fails or the protocol must change.
- `tests/run_tests.cjs` — the suite described above.

## Verification status

Last measured 2026-12-10: 97/97 green (75 offline + 22 live). Live-verified on BV1GJ411x7h7:
guest 720P MP4 (H.264+AAC), 1080P+ DASH merge (1920x1080 h264 + aac, ffmpeg), danmaku XML
(1200 rows). QR login verified end-to-end with a real app scan (credentials cached, `vipType:2`).
Not verified: multi-part (分P) beyond part 1, 4K/Dolby/HDR tiers, charging-exclusive beyond a
clean refusal, AI subtitles for a video that has them.
