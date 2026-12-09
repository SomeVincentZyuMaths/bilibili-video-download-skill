---
name: bilibili-video-download
description: Download a single Bilibili (哔哩哔哩/B站) video as one playable MP4 file together with its title metadata, with no login and no third-party dependencies, using the verified WBI-signed playurl protocol. Use when the user supplies a bilibili.com link, a BV number, an av number, or a b23.tv short link and wants the video file saved locally plus its title, uploader, and duration. Do not use for bulk/favorites downloading, re-uploading copyrighted content, bypassing VIP / charging-exclusive locks, or downloading danmaku/subtitles/audio-only.
metadata:
  when_to_use: 用户给出 B 站视频链接、BV 号、av 号或 b23.tv 短链，要下载视频文件
---

# Bilibili Video Download

## Overview

Fetch one Bilibili video as a **single playable MP4 (H.264 + AAC)** plus title metadata from
Bilibili's unofficial web endpoints. `scripts/bilibili_fetch.cjs` is plain Node (builtins only:
`crypto`, `fs`, `http`, `https`, `path`, `zlib`) and needs no install step and no ffmpeg.
Protocol constants, signature test vectors, and failure modes live in `references/protocol.md` —
read that file only when a request fails or you need to change the protocol.

Personal use only. If the API reports a charging-exclusive / preview lock, stop and tell the user.
Never forge a logged-in session to get around it.

## Quick start

```bash
# 1) 先探，不写盘：看标题、UP主、可用清晰度
node scripts/bilibili_fetch.cjs BV1GJ411x7h7 --probe

# 2) 正式下载到指定目录
node scripts/bilibili_fetch.cjs "https://www.bilibili.com/video/BV1GJ411x7h7" --out "D:/TMP/myproject"
```

Accepts a bare BV/av number, any bilibili.com video URL, or a b23.tv short link.
Options: `--out DIR` (output directory), `--qn N` (desired quality cap: 120|116|112|80|74|64|32|16;
guest max is 64 for MP4, 80 for DASH), `--probe` (metadata only), `--force` (overwrite existing).
Optional env `BILI_SESSDATA` unlocks higher qualities when set.

## Workflow

1. **Parse the id.** The script accepts BV/av/URL/short-link directly; don't pre-normalize it.
2. **Probe before committing.** Run `--probe` and read: 标题 (title matches what the user wants?),
   UP主, 可用清晰度 (is there a rung at or below the desired quality?), and 分P count.
   For multi-part videos the script takes part 1 only — say so when reporting.
3. **Download.** Run without `--probe`, pointing `--out` at the target directory. The script
   prefers the MP4 mode (single file with audio track) automatically and only escalates to
   DASH (silent video-only stream) when the user explicitly wants >720P.
4. **Verify the result, don't trust the exit code alone.** The script prints `校验:` with the
   sniffed container. Confirm it says `mp4 (ftyp ...)` and the size is plausible for the duration.
   With ffprobe available, a quick `-show_entries stream=codec_type` should list both `video`
   and `audio`.
5. **Report absolute paths.** Give the full path of the saved file and the video title.

## Output layout

Given `--out DIR` and the video 【官方 MV】Never Gonna Give You Up:

| File | Content |
| --- | --- |
| `DIR/【官方 MV】Never Gonna Give You Up.mp4` | best guest-accessible MP4 (H.264+AAC), title-sanitized filename |

Filenames are sanitized for Windows (`\/:*?"<>|` → space, trailing dots/spaces stripped, ≤120 chars).

## Non-obvious rules

- **MP4 mode is the default for a reason.** `platform=html5&fnval=1` returns a `durl` single
  file **with the audio track included** — guests get up to 720P this way. DASH mode reaches
  1080P for guests via `try_look`, but its video stream is **silent** (audio is a separate m4s
  requiring ffmpeg to merge). Unless the user explicitly needs >720P, stay on MP4.
- **`accept_quality` lies about what you can get.** It lists everything up to 1080P+, but the
  actual streams you receive as a guest are only qn 64/16 (MP4 mode) or 16/32 (+80 with
  try_look) (DASH). Always pick from the actual stream list, never from accept_quality.
- **A WBI failure is silent, not an error.** Missing/wrong `w_rid`/`wts` returns
  `data.v_voucher` with `code: 0` — it looks like success. A stable `-403` on signed endpoints
  means the salt (from `/x/web-interface/nav`, rotates daily) went stale: refresh once and
  retry once, nothing more.
- **WBI signing has exact-format traps.** `wts` must be **seconds** (milliseconds read as
  replay attacks). Space must encode as `%20` (not `+`). Values get `!'()*` stripped before
  encoding. Two official test vectors are pinned in `tests/run_tests.cjs` — run them before
  trusting any signature change.
- **b23.tv short links need the 302 itself.** If your HTTP layer treats 3xx as an error you
  never see the `Location` header. Resolve with redirects disabled and read the response.
- **Stream links expire in 120 minutes and always want headers.** Every request to a playurl
  link needs `Referer: https://www.bilibili.com/` plus a browser UA; without Referer you get
  403. Re-run playurl rather than reusing an old link.
- **Stable buvid beats fresh fingerprints.** `/x/frontend/finger/spi` mints buvid3/buvid4;
  cache them per-process and attach to every API request. Rotating device ids per request
  *raises* risk-control probability.
- **Charging-exclusive (`is_preview` non-zero) is a hard stop.** Guests only get a preview
  stream; tell the user instead of probing further.

## Failure handling

| Symptom | Meaning / action |
| --- | --- |
| signed endpoints stable `-403` | stale WBI salt → refresh nav keys, retry once |
| `code: 0` but `data.v_voucher` present | WBI signature missing/wrong → check w_rid/wts generation |
| `-412` | rate-limited → wait, don't retry in a loop; confirm buvid cookies are attached |
| 403 on the stream URL | missing Referer/UA, or link expired → re-run playurl, don't reuse old URLs |
| `-404` on view | wrong BV number or video deleted — ask user to re-check the link |
| `62012` | uploader-only visibility — stop |
| downloaded file has no audio stream | DASH video-only stream was picked → rerun with default MP4 mode; if the user needs >720P, download the audio m4s separately and merge with ffmpeg |
| `无法解析 b23.tv 短链` | the link may be revoked or non-video — ask for a full URL |

## Tests

```bash
node tests/run_tests.cjs            # 纯函数 + 1 首真实视频（probe + 完整下载 + ffprobe 断言）
node tests/run_tests.cjs --offline  # 只跑纯函数，无网络
node tests/run_tests.cjs --keep     # 保留临时输出目录以便检查
```

Zero dependencies; exit code 0 means all green. The offline suite pins the official WBI
signature vectors and av↔BV conversion pairs — run it after touching either. The live case
asserts: metadata matches the pinned BV (guards against a stale id silently downloading a
*different* video), a real MP4 lands on disk, and (with ffprobe present) the file carries both
`video` and `audio` streams.

## Resources

- `scripts/bilibili_fetch.cjs` — the downloader. Run it; don't paste its source into context.
  It also exports its pure functions (`av2bv`, `bv2av`, `parseVideoId`, `signWbi`,
  `buildSignedQuery`, `sanitizeFilename`, `selectVideoStream`, `isPreview`, `sniffVideo`) and
  only self-runs when invoked as `require.main`, so tests can drive it without a network.
- `references/protocol.md` — WBI algorithm + pinned vectors, av↔BV math, MP4 vs DASH modes,
  buvid, b23.tv, failure triage. Load it when a request fails or you must change the protocol.
- `tests/run_tests.cjs` — the suite described above.

## Verification status

Last measured 2026-12-09: 70/70 green (58 offline + 12 live). The live case downloads
BV1GJ411x7h7 (Rick Astley NGGYU official MV) at 720P guest MP4, ffprobe-confirmed H.264+AAC.
Not verified: multi-part (分P) beyond part 1, logged-in 1080P+/4K paths, charging-exclusive
content beyond a clean refusal.
