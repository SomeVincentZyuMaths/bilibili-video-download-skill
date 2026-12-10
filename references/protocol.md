# B站 weapi / playurl 协议要点

以下常量与行为在 `scripts/bilibili_fetch.cjs` 中已实测跑通（游客单曲元数据、720P MP4 带音轨下载；
登录态 1080P+ DASH 合流、弹幕、CC 字幕、二维码登录）。接口非官方，仅用于个人用途；
不要用于批量抓取或绕过付费/会员限制。

参考：bilibili-API collect（docs/video/videostream_url.md、docs/misc/sign/wbi.md）。

## 域名与身份

| 用途 | 值 |
| --- | --- |
| API 基址 | `https://api.bilibili.com` |
| Referer | `https://www.bilibili.com/` —— 取流直链缺它会被 403 |
| User-Agent | 普通桌面 Chrome UA 即可 |
| Cookie | 游客可空；`buvid3`/`buvid4` 设备指纹建议带上（降低风控概率）；`SESSDATA` 登录后可解锁更高清晰度 |

### buvid 设备指纹

- `GET /x/frontend/finger/spi` 返回 `{ b_3, b_4 }`，分别对应 buvid3/buvid4。
- 建议获取一次后进程内缓存，附加到每个 API 请求的 Cookie 上。
- 稳定的设备 id 是风控白名单思维：每次请求都换新 id 反而提高被拦概率。

## WBI 签名

适用：`/x/player/wbi/playurl` 等带 `wbi` 的路径。缺失/错误签名会返回 `v_voucher`（而不是报错）。

1. `GET /x/web-interface/nav`（未登录 `code=-101` 属正常），从 `data.wbi_img.img_url/sub_url` 取文件名（去 `.png`），得 `img_key`、`sub_key`。**每日更替**，建议缓存 30 分钟。
2. `mixin_key = 按 MIXIN_KEY_ENC_TAB 重排(img_key + sub_key) 截取前 32 位`。表长 64，值固定（脚本内 `MIXIN_KEY_ENC_TAB`）。
3. 参数加 `wts`（**秒**级时间戳；发毫秒会被当作重放拒绝），按键名升序排列，值过滤 `!'()*` 字符，`encodeURIComponent` 编码（空格必须是 `%20` 不能是 `+`），拼 `query + mixin_key` 取 MD5 即 `w_rid`。
4. 最终 query 追加 `&w_rid=<md5>&wts=<秒>`。

**离线测试向量**（写死在测试里，改签名逻辑前先跑）：

- `img=7cd084941338484aae1ad9425b84077c, sub=4932caff0ff746eab6f01bf08b70ac45` → `mixin=ea1db124af3c7062474693fa704f4ff8`
- `{foo:114, bar:514, zab:1919810}, wts=1702204169` → `w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4`
- 盐过期症状：签名接口稳定 `-403`。刷新盐重试一次即可，不要重试非签名接口。

## av ↔ BV 互转

纯 base58 + XOR，无需网络：

- `XOR = 23442827791579`，`MASK = 2251799813685247`，`MAX_AID = 2^51`，字母表 `FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf`。
- 编码：`tmp = (MAX_AID | aid) ^ XOR`，从低位到高位 base58 出 9 个字符填进 `BV1__________`（位置 3..11），再交换位置 3↔9、4↔7。
- 解码：交换回 3↔9、4↔7，去掉 `BV1` 前缀，base58 解码后 `(dec ^ XOR) & MASK`。
- 注意解码**不需要**替换首字符为 `1` 或 `F` —— 直接从索引 3（即去掉 `BV1`）开始解即可。实测对照：`BV1GJ411x7h7 ↔ av80433022`。

## 二维码生成（scripts/qrcode/，vendor）

自研 QR 编码器在 version≥7 的**版本信息**上踩过两个坑（手机扫不出、且无任何报错），最终
vendor 了 qrcode@1.5.4 的 core（MIT，Kazuhiko Arase/Ryan Day），只保留 byte 模式路径绕开
dijkstrajs 依赖（`dijkstrajs/` 是空 stub）。

若将来要改 QR 相关代码，记住实测结论：

1. **版本信息（v≥7）没有 XOR 掩码**：`verInfo = (version << 12) | BCH余位`（生成多项式
   `0x1f25`）。异或掩码是格式信息（`0x5412`）才有的，版本信息没有。
2. **版本信息位序**：bit i（LSB first）→ 右上块 `(row=floor(i/3), col=size-11+i%3)`，
   左下块为转置 `(col_row 互换)`。
3. **暗模块 (size-8, 8) 是黑（1）**，不是白。
4. 格式信息 ECC 位型不是 0/1/2/3：**L=01, M=00, Q=11, H=10**。
5. 验证方式：与上游 qrcode 包 `create()` 的矩阵逐模块 diff（tests 里有），**自解码一致
   不代表正确** —— 自家的写读对称 bug 会自我抵消。

另：B 站登录 URL 全部字符落在 byte 模式（含小写与符号），byte-only 不损失任何内容；
上游库对"纯字母数字"内容会自动选 alphanumeric 模式，那是为了省空间，不是正确性问题。

## b23.tv 短链

- `b23.tv/<7位码|BV...|av...>`，302 跳到 `www.bilibili.com/video/...`，只跳一跳。
- 解析要点：请求时 `maxRedirects=0` 且把 **302 响应本身 resolve 出来读 `Location`**（如果网络层把 302 当错误 reject，就拿不到 Location 了——这是第一版踩过的坑）。
- 非 302 的 200 响应是 HTML 页，从内容里正则抠 `BV[0-9A-Za-z]{10}` 兜底。

## 视频元数据（无需签名）

- `GET /x/web-interface/view?bvid=BVxxx`，游客可用。
- 关键返回：`title`、`owner.name`、`duration`（秒）、`cid`（1P 的 cid）、`aid`、`pages[]`（分P 列表，多 P 时每 P 一个 cid）。
- 错误码：`-404` 视频不存在、`62012` 仅UP主可见、`-403` 需要登录、`62002` 稿件不可见。
- 本 skill 只处理 1P（`data.cid`）；多 P 视频要下其他分 P 需拿对应 `pages[n].cid` 重新取流。

## 取流：MP4 与 DASH 两种模式

同一端点 `GET /x/player/wbi/playurl`（WBI 签名），模式由参数决定：

| 参数 | MP4 模式 | DASH 模式 |
| --- | --- | --- |
| `fnval` | `1` | `4048`（所有 DASH 位） |
| `platform` | `html5` | `pc` |
| `high_quality` | `1`（拉到 720P） | 不需要 |
| `fourk` / `try_look` | `1` / `1` | `1` / `1` |
| 返回形态 | `data.durl[0].url` 单文件（**自带音轨**） | `data.dash.video[]` + `data.dash.audio[]` 分轨 m4s |
| 游客实际画质上限 | **720P（qn=64）** | 1080P（qn=80，需 `try_look`） |

**实测结论（游客态，2026-12-09）：**

- MP4 模式 + `platform=html5&high_quality=1`：Rick Astley NGGYU 官方 MV 拿到 720P MP4，ffprobe 确认 `h264 + aac` 双流，直接可播。**这是默认路径**——单文件、带声音、兼容性最好。
- DASH 模式视频流是**无音轨**的画面流；要出有声完整视频必须同时下音频轨再 ffmpeg 合流（本 skill 不做，避免依赖 ffmpeg）。
- `accept_quality` 里会出现 112（1080P+）等高画质，但游客 `data.dash.video` 实际只给 32/16 档（MP4 模式给 64/16）；**以实际返回的流列表为准，别按 accept_quality 挑**。

## 选流规则（`selectVideoStream`）

1. `durl` 存在 → 直接用 `durl[0].url`（MP4/FLV 单文件）。
2. 否则 DASH：筛 `id <= qn` 的视频流取最高档；没有低于目标档时回退最低可用档。
3. 同档多编码时优先 `avc1`（兼容性），其次 `hev1`/`av01`。

## 常见症状与处置

| 症状 | 含义 / 动作 |
| --- | --- |
| 签名接口稳定 `-403` | WBI 盐过期 → 强制刷新 nav 重试一次 |
| 响应带 `v_voucher` | 签名缺失/错误（不是成功）→ 检查 w_rid/wts 生成 |
| `-412` | 风控/频率限制 → 停一会儿，别加并发；确认 buvid 已带上 |
| 直链 403 | 缺 `Referer: https://www.bilibili.com/` 或直链过期（有效期 120 分钟）→ 重新 playurl，别复用旧 URL |
| `is_preview` 非零 | 充电专属/试看，游客拿不到完整流 → 明确告知用户，不要绕 |
| 下载文件 ffprobe 只有 video 流 | 拿到的是 DASH 分轨画面流 → 用 MP4 模式（默认已是）或补下音频合流 |
| `code=-404` | BV 号打错或视频已删 |
| 下载 0 字节但 200 | 通常直链 CDN 异常 → 换 `backup_url` 重试 |

## 登录（二维码扫码）

| 端点 | 说明 |
| --- | --- |
| `GET passport.bilibili.com/x/passport-login/web/qrcode/generate` | 返回 `{ url, qrcode_key }`；**在 passport 域，不是 api 域**（api 走 404） |
| `GET passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=...` | data.code：`86101` 未扫码 / `86090` 已扫未确认 / `86038` 二维码失效 / `0` 成功 |

- `url` 是登录页链接（~120 字节），编码成 QR PNG 给用户扫；有效期 180 秒。
- 成功时**凭据在 Set-Cookie 响应头里**（不在 JSON body）：`SESSDATA`（URL 编码需 decode）、
  `bili_jct`、`DedeUserID`。三者都要存。
- 轮询间隔 2s 足够；失效（86038）就重新 generate，不要复用 key。
- 凭据存 `~/.bilibili-skill/credentials.json`（0600），后续请求拼
  `SESSDATA=..; bili_jct=..; DedeUserID=..`。env `BILI_SESSDATA` 优先于文件。

## 登录态画质实测（2026-12-10，大会员账号）

| 模式 | 登录后实际可得 |
| --- | --- |
| MP4（`fnval=1, platform=html5`） | **仍只有 720P**（qn=64）—— accept 列表显示 112/80 但 durl 只给 64/16。**登录不提升 MP4 上限** |
| DASH（`fnval=4048, platform=pc`） | 1080P+（qn=112）✔、1080P60 需更高级会员；4K(120)/HDR(125)/杜比(126) 需大会员+对应 fnval 位 |

结论：>720P 必须走 DASH 分轨。视频轨+音频轨（`dash.audio` 按 id 最大取）下载后用
`ffmpeg -i v -i a -c copy -movflags +faststart out.mp4` 合流（流复制不重编码）。

### 大坑：undefined 参数污染 WBI 签名

`fetchPlayurl` 里 `high_quality: isMp4 ? 1 : undefined` 曾把字符串 `"undefined"` 签进 query，
服务端回 **`-400 请求错误`** 且无任何提示。`buildSignedQuery` 必须过滤 `undefined/null/''`。

## 弹幕

- `GET comment.bilibili.com/<cid>.xml` —— 无需登录、无需签名。
- 返回 **zlib deflate** 压缩的 XML：先 `inflateSync`，失败再 `inflateRawSync`，再失败按原文。
- `<d p="时间,类型,字号,颜色,发送时间戳,池,发送者hash,dmid">内容</d>`；实时池上限 ~1200 条
  （`maxlimit` 字段），历史弹幕要登录走 protobuf 接口（本 skill 不做）。
- 直存 XML 即可（可被弹幕转换器/播放器读取）。

## CC 字幕

- 列表：`GET /x/player/wbi/v2?bvid=..&cid=..`（WBI 签名）。**游客 `subtitles` 恒为空数组**
  （`need_login_subtitle: true`）—— 想要字幕必须先登录。
- 每项 `{ lan, lan_doc, ai_status, subtitle_url }`；`subtitle_url` 指向一个 JSON：
  `{ body: [{ from, to, content }] }`，`from/to` 是**秒**（float），转 SRT 时 ×1000。
- SRT 输出加 UTF-8 BOM，语言代码做文件后缀（`zh-Hans` → 清洗成 `zh-Hans`）。
- AI 字幕（`ai_status: 1`）质量参差，文件名里标注 `(AI)` 供用户甄别。

## BILI_SESSDATA（可选）

设置环境变量后脚本会带上 `SESSDATA=<value>` Cookie（优先于凭据文件）：

- DASH 模式可拿 1080P+；4K/HDR/杜比需大会员。
- 拿不到的档会自然向下回退，不需要按账号类型分支处理。
- 只用于个人下载；不要伪造他人登录态。
