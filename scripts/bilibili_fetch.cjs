#!/usr/bin/env node
/**
 * B站视频下载（零第三方依赖，Node >= 16）
 *
 * 用法:
 *   node bilibili_fetch.cjs <BV号|av号|b23.tv短链|完整链接> [选项]
 *
 * 选项:
 *   --out DIR      输出目录（默认当前目录）
 *   --qn N         期望清晰度上限（120|116|112|80|74|64|32|16）
 *                  游客：MP4 模式最高 720P；登录后 MP4 最高 1080P，DASH 可到 4K（需大会员）
 *   --danmaku      同时下载弹幕（XML）
 *   --subtitle     同时下载 CC 字幕（SRT，需登录才可见字幕列表）
 *   --login        扫码登录：生成二维码 PNG，打印绝对路径，轮询直至确认
 *   --logout       清除已保存的登录凭据
 *   --probe        只查询元数据 / 可用清晰度，不写任何文件
 *   --force        覆盖已存在的文件
 *
 * 退出码: 0 成功 / 1 失败
 *
 * 协议要点见 references/protocol.md：
 *   - WBI 签名（w_rid + wts），盐从 nav 接口的 wbi_img 取
 *   - buvid3/buvid4 设备指纹（/x/frontend/finger/spi）
 *   - 登录：passport 二维码 + poll，凭据存 ~/.bilibili-skill/credentials.json
 *   - 弹幕：comment.bilibili.com/<cid>.xml（deflate）
 *   - 字幕：/x/player/v2 的 subtitle.subtitles[].subtitle_url（json 转 SRT）
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const http = require('http');
const https = require('https');
const qr = require('./qrcode');

// ---- 常量 ----
const API = 'https://api.bilibili.com';
const PASSPORT = 'https://passport.bilibili.com';
const WEB = 'https://www.bilibili.com/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/124.0.0.0 Safari/537.36';
const CRED_DIR = path.join(os.homedir(), '.bilibili-skill');
const CRED_FILE = path.join(CRED_DIR, 'credentials.json');

// WBI 重排映射表（官方文档固定值）
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

// 清晰度代码 -> 名称
const QN_NAME = {
  127: '8K 超高清',
  126: '杜比视界',
  125: 'HDR 真彩色',
  120: '4K 超清',
  116: '1080P60',
  112: '1080P+ 高码率',
  100: '智能修复',
  80: '108P 高清',
  74: '720P60',
  64: '720P 高清',
  32: '480P 清晰',
  16: '360P 流畅',
  6: '240P 极速',
};

const AV_BV = 0; // XOR 常量（av <-> bv 互转）
const XOR_CODE = 23442827791579n;
const MASK_CODE = 2251799813685247n;
const MAX_AID = 1n << 51n;
const ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';

// ---- 纯函数：av <-> bv 互转 ----
// 算法来自 bilibili-API collect（BV_av_converter），已实测互转一致
function av2bv(avid) {
  const aid = BigInt(avid);
  const bytes = ['B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0'];
  let bvIndex = bytes.length - 1;
  let tmp = (MAX_AID | aid) ^ XOR_CODE;
  while (tmp > 0) {
    bytes[bvIndex] = ALPHABET[Number(tmp % 58n)];
    tmp /= 58n;
    bvIndex -= 1;
  }
  // 交换字符（固定位置）
  [bytes[3], bytes[9]] = [bytes[9], bytes[3]];
  [bytes[4], bytes[7]] = [bytes[7], bytes[4]];
  return bytes.join('');
}

function bv2av(bvid) {
  const bytes = Array.from(bvid);
  [bytes[3], bytes[9]] = [bytes[9], bytes[3]];
  [bytes[4], bytes[7]] = [bytes[7], bytes[4]];
  // 去掉 'BV1' 前缀后 base58 解码，再还原 XOR/MASK
  let dec = 0n;
  for (let i = 3; i < bytes.length; i++) {
    dec = dec * 58n + BigInt(ALPHABET.indexOf(bytes[i]));
  }
  return (dec ^ XOR_CODE) & MASK_CODE;
}

// ---- 纯函数：从用户输入解析视频 id ----
// 支持：BV1xxx / av170001 / b23.tv 短链（需网络解析）/ 完整 URL 带参数
// 返回 { kind: 'bvid'|'aid'|'url', value }
function parseVideoId(input) {
  const text = String(input || '').trim();
  if (!text) return null;

  // 短链交给网络层
  if (/^https?:\/\/b23\.tv\//i.test(text) || /^b23\.tv\//i.test(text)) {
    return { kind: 'short', value: text.startsWith('http') ? text : 'https://' + text };
  }

  // 完整 URL：从 query/path 里抠 id
  if (/^https?:\/\//i.test(text)) {
    let m = text.match(/[?&](?:bvid|b_id)=?(BV[0-9A-Za-z]{10})/i);
    if (m) return { kind: 'bvid', value: m[1] };
    m = text.match(/[?&]aid=(\d+)/i) || text.match(/[?&]av=(\d+)/i);
    if (m) return { kind: 'aid', value: m[1] };
    m = text.match(/\/video\/(BV[0-9A-Za-z]{10})/i);
    if (m) return { kind: 'bvid', value: m[1] };
    m = text.match(/\/video\/av(\d+)/i);
    if (m) return { kind: 'aid', value: m[1] };
    return null;
  }

  // 裸 id
  let m = text.match(/^(BV[0-9A-Za-z]{10})$/);
  if (m) return { kind: 'bvid', value: m[1] };
  m = text.match(/^(?:av)?(\d{1,15})$/i);
  if (m) return { kind: 'aid', value: m[1] };
  // 允许从更长文本里抠（用户可能整段粘贴）
  m = text.match(/BV[0-9A-Za-z]{10}/);
  if (m) return { kind: 'bvid', value: m[0] };
  return null;
}

// 校验 bvid 字符形状
function isValidBvid(value) {
  return /^BV[0-9A-Za-z]{10}$/.test(value);
}

// ---- 纯函数：WBI 签名 ----
// 从 img_url / sub_url 提取 key（文件名去扩展名）
function wbiKeysFromUrls(imgUrl, subUrl) {
  const base = (u) => {
    const clean = u.split('?')[0];
    const name = clean.slice(clean.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    return dot === -1 ? name : name.slice(0, dot);
  };
  return { imgKey: base(imgUrl), subKey: base(subUrl) };
}

function getMixinKey(imgKey, subKey) {
  const raw = imgKey + subKey;
  let out = '';
  for (let i = 0; i < 32; i++) out += raw[MIXIN_KEY_ENC_TAB[i]];
  return out;
}

// 官方测试向量：img=7cd084941338484aae1ad9425b84077c sub=4932caff0ff746eab6f01bf08b70ac45
// mixin -> ea1db124af3c7062474693fa704f4ff8
function signWbi(params, imgKey, subKey, wts) {
  const mixinKey = getMixinKey(imgKey, subKey);
  const all = Object.assign({}, params, { wts });
  const keys = Object.keys(all).sort();
  const chrFilter = /[!'()*]/g;
  const query = keys
    .map((k) => {
      const v = String(all[k]).replace(chrFilter, '');
      return encodeURIComponent(k) + '=' + encodeURIComponent(v);
    })
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey, 'utf8').digest('hex');
  return { wts, w_rid: wRid };
}

// ---- 文件名清洗 ----
function sanitizeFilename(name, maxLen = 120) {
  let s = String(name || '').trim();
  // 去掉 Windows 非法字符与控制字符
  s = s.replace(/[\\/:*?"<>|\x00-\x1f]/g, ' ');
  // 合并空白
  s = s.replace(/\s+/g, ' ').trim();
  // Windows 下结尾不能是点或空格
  s = s.replace(/[. ]+$/g, '');
  if (s.length > maxLen) s = s.slice(0, maxLen).trim();
  return s || 'video';
}

// ---- 网络层 ----
function fetchStream(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 30000,
    maxRedirects = 5,
  } = options;

  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const transport = urlObj.protocol === 'http:' ? http : https;
    const req = transport.request(
      urlObj,
      {
        method,
        headers: Object.assign(
          {
            'User-Agent': UA,
            Accept: '*/*',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
          headers
        ),
      },
      (res) => {
        // 手动跟随重定向（b23.tv 会 302）
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) {
            // 到达上限：把最后一个 30x 响应原样交给调用方（它带 Location）
            resolve(res);
            return;
          }
          const next = new URL(res.headers.location, url).toString();
          fetchStream(next, Object.assign({}, options, { maxRedirects: maxRedirects - 1 }))
            .then(resolve, reject);
          return;
        }
        resolve(res);
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('请求超时: ' + url));
    });
    if (body) req.write(body);
    req.end();
  });
}

async function readJsonBody(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error('响应不是 JSON: ' + text.slice(0, 200));
  }
}

async function getJson(url, extraHeaders = {}) {
  const res = await fetchStream(url, {
    headers: Object.assign(
      {
        Referer: WEB,
        Accept: 'application/json, text/plain, */*',
        Cookie: buildCookie(),
      },
      extraHeaders
    ),
  });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error('HTTP ' + res.statusCode + ' on ' + url);
  }
  return readJsonBody(res);
}

// ---- 设备指纹（buvid）----
// 稳定设备 id 是降低风控概率的关键；进程内缓存一次即可
let buvidCache = null;
async function ensureBuvid() {
  if (buvidCache !== null) return buvidCache;
  try {
    const body = await getJson(API + '/x/frontend/finger/spi');
    if (body && body.code === 0 && body.data) {
      const parts = [];
      if (body.data.b_3) parts.push('buvid3=' + body.data.b_3);
      if (body.data.b_4) parts.push('buvid4=' + body.data.b_4);
      buvidCache = parts.join('; ');
    } else {
      buvidCache = '';
    }
  } catch (e) {
    buvidCache = '';
  }
  return buvidCache;
}

// ---- 登录凭据管理 ----
let envSessdata = process.env.BILI_SESSDATA || '';

function loadCredentials() {
  try {
    const raw = fs.readFileSync(CRED_FILE, 'utf8');
    const cred = JSON.parse(raw);
    if (cred && cred.sessdata && cred.biliJct && cred.dedeUserId) return cred;
  } catch (e) {
    // 未登录
  }
  return null;
}

function saveCredentials(cred) {
  fs.mkdirSync(CRED_DIR, { recursive: true });
  fs.writeFileSync(CRED_FILE, JSON.stringify(cred, null, 2), { mode: 0o600 });
}

function clearCredentials() {
  try {
    fs.rmSync(CRED_FILE, { force: true });
    return true;
  } catch (e) {
    return false;
  }
}

function buildCookie() {
  const parts = [];
  const cred = loadCredentials();
  const sessdata = envSessdata || (cred && cred.sessdata) || '';
  if (sessdata) parts.push('SESSDATA=' + sessdata);
  if (cred && cred.biliJct) parts.push('bili_jct=' + cred.biliJct);
  if (cred && cred.dedeUserId) parts.push('DedeUserID=' + cred.dedeUserId);
  return parts.join('; ');
}

function isLoggedIn() {
  if (envSessdata) return true;
  return loadCredentials() !== null;
}

async function cookieHeader() {
  const buvid = await ensureBuvid();
  const own = buildCookie();
  if (buvid && own) return own + '; ' + buvid;
  return buvid || own;
}

// ---- WBI 盐获取与签名请求 ----
let wbiSaltCache = null; // { mixinKey, at }
const WBI_TTL_MS = 30 * 60 * 1000;

async function getWbiMixinKey() {
  const now = Date.now();
  if (wbiSaltCache && now - wbiSaltCache.at < WBI_TTL_MS) return wbiSaltCache.mixinKey;
  const body = await getJson(API + '/x/web-interface/nav');
  // 未登录时 code=-101，但 wbi_img 仍然返回
  const wbi = body && body.data && body.data.wbi_img;
  if (!wbi || !wbi.img_url || !wbi.sub_url) {
    throw new Error('无法获取 WBI 盐（nav 响应异常）');
  }
  const { imgKey, subKey } = wbiKeysFromUrls(wbi.img_url, wbi.sub_url);
  wbiSaltCache = { mixinKey: getMixinKey(imgKey, subKey), at: now };
  return wbiSaltCache.mixinKey;
}

// WBI 签名 GET：自动加 wts/w_rid；-403 时刷新盐重试一次
async function wbiGet(apiPath, params) {
  const mixinKey = await getWbiMixinKey();
  const wts = Math.floor(Date.now() / 1000);
  const signed = signWbi(params, mixinKey.slice(0, 0) || mixinKey, '', wts);
  // 注意：signWbi 需要完整 imgKey+subKey，这里缓存的是 mixinKey 本身
  // 为了离线可测，真正签名用下面的内部函数
  const query = buildSignedQuery(params, mixinKey, wts);
  const url = API + apiPath + '?' + query;
  const cookie = await cookieHeader();
  const body = await getJson(url, { Cookie: cookie || undefined });
  if (body && body.code === -403) {
    // 盐过期：强制刷新重试一次
    wbiSaltCache = null;
    const freshKey = await getWbiMixinKey();
    const retryQuery = buildSignedQuery(params, freshKey, Math.floor(Date.now() / 1000));
    return getJson(API + apiPath + '?' + retryQuery, { Cookie: cookie || undefined });
  }
  return body;
}

// 直接用 mixinKey 签名（mixinKey = getMixinKey(imgKey, subKey) 截取后的 32 字符）
// 与官方算法等价：md5(sorted_query + mixinKey)
function buildSignedQuery(params, mixinKey, wts) {
  const all = Object.assign({}, params, { wts });
  const keys = Object.keys(all)
    .filter((k) => all[k] !== undefined && all[k] !== null && all[k] !== '')
    .sort();
  const chrFilter = /[!'()*]/g;
  const query = keys
    .map((k) => {
      const v = String(all[k]).replace(chrFilter, '');
      return encodeURIComponent(k) + '=' + encodeURIComponent(v);
    })
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey, 'utf8').digest('hex');
  return query + '&w_rid=' + wRid + '&wts=' + wts;
}

// ---- b23.tv 短链解析 ----
// maxRedirects=0 意味着 fetchStream 会把 302 响应原样 resolve 出来，直接读 Location
async function resolveShortLink(url) {
  const res = await fetchStream(url, {
    method: 'GET',
    headers: { 'User-Agent': UA, Referer: WEB },
    maxRedirects: 0,
  });
  if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
    res.resume();
    return res.headers.location;
  }
  // 没给 Location（200 HTML 页）：从内容里抠 BV 号
  if (res.statusCode === 200) {
    const chunks = [];
    for await (const c of res) chunks.push(c);
    const html = Buffer.concat(chunks).toString('utf8');
    const m = html.match(/BV[0-9A-Za-z]{10}/);
    if (m) return 'https://www.bilibili.com/video/' + m[0];
  }
  res.resume();
  throw new Error('无法解析 b23.tv 短链: HTTP ' + res.statusCode);
}

// ---- 二维码登录 ----
// PNG 生成：QR 矩阵 -> 8-bit grayscale PNG（零依赖）
function crc32(buf) {
  if (!crc32.table) {
    crc32.table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc32.table[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const b of buf) crc = crc32.table[(crc ^ b) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

// 纯函数：QR 矩阵 -> PNG Buffer（scale 倍放大 + quiet 区）
// matrix: { size, data } —— data[r*size+c] 为 1 表示黑模块（vendor qrcode 的 BitMatrix 布局）
function qrMatrixToPng(matrix, scale = 8, quiet = 4) {
  const n = matrix.size;
  const dim = (n + quiet * 2) * scale;
  const raw = [];
  for (let y = 0; y < dim; y++) {
    const row = [0]; // filter: none
    const mr = Math.floor(y / scale) - quiet;
    for (let x = 0; x < dim; x++) {
      const mc = Math.floor(x / scale) - quiet;
      const dark = mr >= 0 && mr < n && mc >= 0 && mc < n && matrix.data[mr * n + mc];
      row.push(dark ? 0 : 255);
    }
    raw.push(Buffer.from(row));
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  return {
    png: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(Buffer.concat(raw))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
    dim,
  };
}

// 生成登录二维码 PNG 并保存，返回 { qrcodeKey, imagePath }
async function generateLoginQr(outDir) {
  const res = await fetchStream(PASSPORT + '/x/passport-login/web/qrcode/generate', {
    headers: { Referer: WEB },
  });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error('二维码生成失败: HTTP ' + res.statusCode);
  }
  const body = await readJsonBody(res);
  if (body.code !== 0) throw new Error('二维码生成失败: ' + body.message);
  const { url: loginUrl, qrcode_key: qrcodeKey } = body.data;

  const { size, data } = qr.makeQR(loginUrl, 'M');
  const { png } = qrMatrixToPng({ size, data }, 8, 4);
  fs.mkdirSync(outDir, { recursive: true });
  const imagePath = path.join(outDir, 'bilibili-login-qr.png');
  fs.writeFileSync(imagePath, png);
  return { qrcodeKey, imagePath, loginUrl };
}

// 轮询扫码状态；成功时从 Set-Cookie 提取凭据
async function pollLogin(qrcodeKey) {
  const res = await fetchStream(
    PASSPORT + '/x/passport-login/web/qrcode/poll?qrcode_key=' + qrcodeKey,
    { headers: { Referer: WEB } }
  );
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error('poll 失败: HTTP ' + res.statusCode);
  }
  const setCookies = res.headers['set-cookie'] || [];
  res.resume();
  const body = JSON.parse(
    await new Promise((resolve, reject) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    })
  );
  const state = body.data && body.data.code;
  if (state === 0) {
    // 从 Set-Cookie 提取 SESSDATA / bili_jct / DedeUserID
    const cred = { sessdata: '', biliJct: '', dedeUserId: '', savedAt: Date.now() };
    for (const line of setCookies) {
      let m = line.match(/SESSDATA=([^;]+)/);
      if (m) cred.sessdata = decodeURIComponent(m[1]);
      m = line.match(/bili_jct=([^;]+)/);
      if (m) cred.biliJct = m[1];
      m = line.match(/DedeUserID=([^;]+)/);
      if (m) cred.dedeUserId = m[1];
    }
    if (!cred.sessdata) throw new Error('登录成功但未收到 SESSDATA cookie');
    return { ok: true, cred };
  }
  return { ok: false, state, message: (body.data && body.data.message) || '' };
}

// 完整登录流程
async function loginFlow() {
  console.log('生成登录二维码...');
  const { qrcodeKey, imagePath, loginUrl } = await generateLoginQr(process.cwd());
  console.log('');
  console.log('================================================');
  console.log('请用哔哩哔哩 APP 扫描二维码并确认登录：');
  console.log('');
  console.log('  二维码图片: ' + path.resolve(imagePath));
  console.log('  （也可在浏览器打开: ' + loginUrl.slice(0, 80) + '...）');
  console.log('');
  console.log('二维码 180 秒内有效，等待扫码中...');
  console.log('================================================');
  const deadline = Date.now() + 180 * 1000;
  let lastState = -1;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    let result;
    try {
      result = await pollLogin(qrcodeKey);
    } catch (e) {
      process.stderr.write('poll 出错: ' + e.message + '，重试...\n');
      continue;
    }
    if (result.ok) {
      saveCredentials(result.cred);
      console.log('登录成功！凭据已保存到 ' + CRED_FILE);
      console.log('之后下载会自动带上登录态，可获取 1080P 等更高清晰度。');
      return;
    }
    if (result.state === 86038) {
      console.error('二维码已失效，请重新运行 --login。');
      process.exit(1);
    }
    if (result.state === 86090 && lastState !== 86090) {
      console.log('已扫码，请在手机上确认登录...');
    }
    lastState = result.state;
  }
  console.error('等待超时（180 秒），请重新运行 --login。');
  process.exit(1);
}

// ---- 弹幕 ----
// 下载实时弹幕 XML（deflate 压缩）
async function fetchDanmakuXml(cid) {
  const res = await fetchStream('https://comment.bilibili.com/' + cid + '.xml', {
    headers: { Referer: WEB, 'Accept-Encoding': 'identity' },
  });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error('弹幕获取失败: HTTP ' + res.statusCode);
  }
  const chunks = [];
  for await (const c of res) chunks.push(c);
  const raw = Buffer.concat(chunks);
  // 接口返回 deflate 压缩；依次尝试 inflate / inflateRaw / 原文
  let xml;
  try {
    xml = zlib.inflateSync(raw).toString('utf8');
  } catch (e1) {
    try {
      xml = zlib.inflateRawSync(raw).toString('utf8');
    } catch (e2) {
      xml = raw.toString('utf8');
      if (!xml.includes('<i>')) throw new Error('弹幕内容既非 deflate 也非 XML');
    }
  }
  return xml;
}

// 纯函数：从弹幕 XML 统计条数（供校验）
function countDanmaku(xml) {
  return (xml.match(/<d /g) || []).length;
}

// ---- CC 字幕 ----
// 从 player/v2 拿字幕列表（游客返回空数组；需要登录）
async function fetchSubtitleList(bvid, cid) {
  const body = await wbiGet('/x/player/wbi/v2', { bvid, cid });
  if (body.code !== 0) {
    throw new Error('player/v2 code=' + body.code + ' ' + (body.message || ''));
  }
  const sub = (body.data && body.data.subtitle) || {};
  return sub.subtitles || [];
}

// 纯函数：字幕 json（subtitle_url 的 json body）转 SRT
function subtitleJsonToSrt(json) {
  const body = json && json.body;
  if (!Array.isArray(body)) throw new Error('字幕 json 无 body 数组');
  const fmt = (ms) => {
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    const msec = Math.floor(ms % 1000);
    return (
      String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ':' +
      String(s).padStart(2, '0') + ',' + String(msec).padStart(3, '0')
    );
  };
  const lines = [];
  body.forEach((item, i) => {
    lines.push(String(i + 1));
    lines.push(fmt(item.from * 1000) + ' --> ' + fmt(item.to * 1000));
    lines.push(String(item.content || '').trim());
    lines.push('');
  });
  return lines.join('\n');
}

// ---- 视频 API ----
// 取视频元数据（含分P列表）。用普通 view 接口（无需签名，游客可用）
async function fetchView(bvid) {
  const cookie = await cookieHeader();
  const body = await getJson(API + '/x/web-interface/view?bvid=' + bvid, {
    Cookie: cookie || undefined,
  });
  if (body.code !== 0) {
    const err = new Error('view 接口 code=' + body.code + ' ' + (body.message || ''));
    err.code = body.code;
    throw err;
  }
  return body.data;
}

// 取 DASH 播放地址（WBI 签名）
// mode: 'dash' -> DASH 分轨（fnval=4048，画质上限更高但视频无音轨）
//       'mp4'  -> MP4 直链（fnval=1 + platform=html5，游客可拿 720P 且自带音轨，单文件直接可播）
async function fetchPlayurl(bvid, cid, qn, mode) {
  const isMp4 = mode === 'mp4';
  const body = await wbiGet('/x/player/wbi/playurl', {
    bvid,
    cid,
    qn,
    fnval: isMp4 ? 1 : 4048,
    fnver: 0,
    fourk: 1,
    platform: isMp4 ? 'html5' : 'pc',
    high_quality: isMp4 ? 1 : undefined,
    try_look: 1, // 未登录尝试拉高画质
  });
  if (body.code !== 0) {
    const err = new Error('playurl 接口 code=' + body.code + ' ' + (body.message || ''));
    err.code = body.code;
    throw err;
  }
  return body.data;
}

// ---- DASH 流选择（纯函数，方便测试）----
// 从 playurl data 里选出目标清晰度的流：<= qn 的最高档；DASH 时同档优先 avc
function selectVideoStream(data, qn) {
  if (data.durl && data.durl.length) {
    // MP4/FLV 直链（自带音轨，单文件可播）
    const d = data.durl[0];
    return { type: 'durl', url: d.url, size: d.size, qn: data.quality, format: data.format };
  }
  const dash = data.dash;
  if (!dash || !Array.isArray(dash.video) || dash.video.length === 0) {
    return null;
  }
  // 收集所有 <= qn 的档，取最高
  const candidates = dash.video
    .filter((v) => v.id <= qn)
    .sort((a, b) => b.id - a.id);
  let pool = candidates.length ? candidates : dash.video.slice().sort((a, b) => a.id - b.id).slice(0, 1);
  const bestQn = pool[0].id;
  pool = pool.filter((v) => v.id === bestQn);
  // 同档优先 avc（兼容性最好），其次 hevc
  const byCodec = (codecs) => pool.find((v) => (v.codecs || '').toLowerCase().startsWith(codecs));
  const picked = byCodec('avc') || byCodec('hev') || byCodec('av01') || pool[0];
  // 音轨：普通 aac 音轨按 id 最大（码率最高）选；flac/dolby 不自动取（兼容性）
  let audio = null;
  if (Array.isArray(dash.audio) && dash.audio.length > 0) {
    audio = dash.audio.slice().sort((a, b) => (b.id || 0) - (a.id || 0))[0];
  }
  return {
    type: 'dash-video',
    url: picked.baseUrl || picked.base_url,
    backupUrl: picked.backupUrl || picked.backup_url || [],
    qn: picked.id,
    codecs: picked.codecs,
    width: picked.width,
    height: picked.height,
    bandwidth: picked.bandwidth,
    mimeType: picked.mimeType || picked.mime_type || 'video/mp4',
    audioUrl: audio ? (audio.baseUrl || audio.base_url) : null,
    audioBandwidth: audio ? audio.bandwidth : 0,
    audioCodecs: audio ? audio.codecs : null,
  };
}

// 纯函数：DASH 选流结果摘要（供测试与日志）
function describePicked(picked) {
  if (!picked) return 'none';
  if (picked.type === 'durl') return 'durl qn=' + picked.qn + ' ' + (picked.format || '');
  return (
    'dash qn=' + picked.qn + ' ' + (picked.codecs || '') +
    (picked.audioUrl ? ' +audio(' + (picked.audioCodecs || 'aac') + ')' : ' NO-AUDIO')
  );
}

// 检测充电专属/试看
function isPreview(data) {
  const flag = data.is_preview;
  if (flag === true) return true;
  if (typeof flag === 'number' && flag !== 0) return true;
  if (typeof flag === 'string' && flag !== '' && flag !== '0' && flag !== 'false') return true;
  return false;
}

// ---- 下载 ----
async function downloadToFile(url, destPath, headers = {}) {
  const res = await fetchStream(url, {
    headers: Object.assign(
      {
        // 直链必须带 Referer + UA，否则 403
        Referer: WEB,
        'User-Agent': UA,
      },
      headers
    ),
    timeoutMs: 60000,
  });
  if (res.statusCode !== 200) {
    res.resume();
    throw new Error('HTTP ' + res.statusCode + ' 下载失败: ' + url.slice(0, 100));
  }
  const total = parseInt(res.headers['content-length'] || '0', 10);
  const tmp = destPath + '.part';
  const ws = fs.createWriteStream(tmp);
  let received = 0;
  let lastPct = -1;
  res.on('data', (chunk) => {
    received += chunk.length;
    if (total > 0) {
      const pct = Math.floor((received / total) * 100);
      if (pct !== lastPct && pct % 10 === 0) {
        process.stderr.write('\r下载中 ' + pct + '% (' + fmtSize(received) + '/' + fmtSize(total) + ')');
        lastPct = pct;
      }
    }
  });
  for await (const chunk of res) ws.write(chunk);
  ws.end();
  await new Promise((resolve, reject) => {
    ws.on('finish', resolve);
    ws.on('error', reject);
  });
  if (total > 0) process.stderr.write('\r下载完成 ' + fmtSize(total) + '          \n');
  fs.renameSync(tmp, destPath);
  return { size: received, path: destPath };
}

function fmtSize(n) {
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

function sniffVideo(buf) {
  if (buf.length >= 12) {
    const s = buf.slice(4, 8).toString('binary');
    if (s === 'ftyp') {
      const brand = buf.slice(8, 12).toString('binary');
      return 'mp4 (ftyp ' + brand + ')';
    }
  }
  if (buf.length >= 3 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'matroska/webm';
  }
  if (buf.length >= 4 && buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56) {
    return 'flv';
  }
  return 'unknown';
}

// ---- 主流程 ----
async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(
      [
        '用法: node bilibili_fetch.cjs <BV号|av号|b23.tv短链|链接> [选项]',
        '',
        '选项:',
        '  --out DIR    输出目录（默认当前目录）',
        '  --qn N       期望清晰度（120|116|112|80|74|64|32|16），默认 64',
        '  --danmaku    同时下载弹幕（XML）',
        '  --subtitle   同时下载 CC 字幕（SRT，字幕列表需登录才可见）',
        '  --probe      只查询元数据与可用清晰度，不下载',
        '  --force      覆盖已存在的文件',
        '',
        '登录:',
        '  --login      扫码登录（生成二维码 PNG，打印绝对路径，APP 扫码确认）',
        '  --logout     清除已保存的登录凭据',
        '',
        '环境变量 BILI_SESSDATA: 可直接注入会话（优先于保存的凭据）',
      ].join('\n')
    );
    process.exit(0);
  }

  // 无参数登录模式：--login 可单独运行
  if (argv.includes('--logout')) {
    if (clearCredentials()) {
      console.log('已清除登录凭据: ' + CRED_FILE);
    } else {
      console.log('没有已保存的凭据。');
    }
    process.exit(0);
  }
  if (argv.includes('--login')) {
    const rest = argv.filter((a) => a !== '--login');
    if (rest.length === 0) {
      await loginFlow();
      process.exit(0);
    }
    // 带视频 id 的 --login：先登录再继续下载
    await loginFlow();
  }

  const input = argv[0];
  const opts = { out: process.cwd(), qn: 64, probe: false, force: false, danmaku: false, subtitle: false };
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--out') opts.out = argv[++i];
    else if (argv[i] === '--qn') opts.qn = parseInt(argv[++i], 10) || 64;
    else if (argv[i] === '--probe') opts.probe = true;
    else if (argv[i] === '--force') opts.force = true;
    else if (argv[i] === '--danmaku') opts.danmaku = true;
    else if (argv[i] === '--subtitle') opts.subtitle = true;
    else if (argv[i] === '--login') { /* 已处理 */ }
  }

  // 1. 解析 id（可能是短链）
  let parsed = parseVideoId(input);
  if (!parsed) {
    console.error('无法从输入解析视频 id: ' + input);
    process.exit(1);
  }
  if (parsed.kind === 'short') {
    process.stderr.write('解析 b23.tv 短链...\n');
    const target = await resolveShortLink(parsed.value);
    parsed = parseVideoId(target);
    if (!parsed) {
      console.error('短链指向的不是视频页: ' + target);
      process.exit(1);
    }
  }

  // 统一转 bvid
  let bvid;
  if (parsed.kind === 'bvid') {
    bvid = parsed.value;
  } else if (parsed.kind === 'aid') {
    bvid = av2bv(BigInt(parsed.value));
  } else {
    console.error('未知 id 类型');
    process.exit(1);
  }
  if (!isValidBvid(bvid)) {
    console.error('无效的 BV 号: ' + bvid);
    process.exit(1);
  }

  // 2. 元数据
  process.stderr.write('获取视频信息 ' + bvid + ' ...\n');
  let view;
  try {
    view = await fetchView(bvid);
  } catch (e) {
    if (e.code === -404) {
      console.error('视频不存在（-404）。BV 号可能有误或视频已删除。');
    } else if (e.code === 62012) {
      console.error('视频仅 UP 主自己可见（62012）。');
    } else if (e.code === -403) {
      console.error('无权访问该视频（-403），可能需要登录。可设置 BILI_SESSDATA 环境变量。');
    } else {
      console.error('获取视频信息失败: ' + e.message);
    }
    process.exit(1);
  }

  const cid = view.cid;
  const title = view.title;
  const pages = view.pages || [];
  const safeTitle = sanitizeFilename(title);

  console.log('标题: ' + title);
  console.log('UP主: ' + (view.owner ? view.owner.name : '?'));
  console.log('时长: ' + Math.round(view.duration / 60) + ' 分 ' + (view.duration % 60) + ' 秒');
  console.log('BV: ' + bvid + '  av: ' + view.aid + '  cid: ' + cid);
  if (pages.length > 1) {
    console.log('分P: 共 ' + pages.length + ' P，本次取第 1 P（cid=' + cid + '）');
    console.log('      如需其他分P，请用 cid 参数：node bilibili_fetch.cjs ' + bvid + ' --cid ' + pages[1].cid);
  }

  // 3. 取流策略：
  //    - qn <= 64：MP4 模式优先（单文件自带音轨，直接可播）
  //    - qn > 64 或 MP4 画质不达标：DASH 分轨（登录可到 1080P+/4K），ffmpeg 自动合流
  const wantsHigh = opts.qn > 64;
  let playdata;
  let picked;
  if (wantsHigh) {
    process.stderr.write('获取播放地址（qn=' + opts.qn + '，DASH 模式）...\n');
    playdata = await fetchPlayurl(bvid, cid, opts.qn, 'dash');
    if (isPreview(playdata)) {
      console.error('该视频是充电专属/试看内容，无法获取完整流。跳过下载。');
      process.exit(1);
    }
    picked = selectVideoStream(playdata, opts.qn);
  } else {
    process.stderr.write('获取播放地址（qn=' + opts.qn + '，mp4 优先）...\n');
    playdata = await fetchPlayurl(bvid, cid, opts.qn, 'mp4');
    if (isPreview(playdata)) {
      console.error('该视频是充电专属/试看内容，无法获取完整流。跳过下载。');
      process.exit(1);
    }
    picked = selectVideoStream(playdata, opts.qn);
    // MP4 画质不达标（低于期望）且用户可接受 DASH -> 升级
    const mp4TooLow = !picked || (picked.qn || 0) < Math.min(opts.qn, 64);
    if (mp4TooLow && opts.qn >= 64) {
      process.stderr.write('MP4 画质不足，改用 DASH 模式...\n');
      playdata = await fetchPlayurl(bvid, cid, opts.qn, 'dash');
      if (isPreview(playdata)) {
        console.error('该视频是充电专属/试看内容，无法获取完整流。跳过下载。');
        process.exit(1);
      }
      picked = selectVideoStream(playdata, opts.qn);
    }
  }
  if (!picked || !picked.url) {
    console.error('无法选出可用的视频流（playurl 响应缺少 dash/durl）。');
    process.exit(1);
  }
  const qnLabel = QN_NAME[picked.qn] || picked.qn;
  console.log(
    '选定: ' +
      qnLabel +
      (picked.width ? ' ' + picked.width + 'x' + picked.height : '') +
      (picked.codecs ? ' ' + picked.codecs : '') +
      (picked.bandwidth ? ' ~' + Math.round(picked.bandwidth / 1000) + ' kbps' : '')
  );
  if (picked.type === 'dash-video') {
    console.log(picked.audioUrl
      ? '形式: DASH 分轨（视频+音频），ffmpeg ' + ((await findFfmpeg()) ? '已检测到，将自动合流' : '未安装，将保留两个分轨文件')
      : '形式: DASH 仅画面流（该视频无可用音轨）');
  } else {
    console.log('形式: MP4 单文件（自带音轨）');
  }
  if (picked.qn < opts.qn && playdata.accept_quality && playdata.accept_quality.length) {
    console.log('提示: 期望 ' + (QN_NAME[opts.qn] || opts.qn) + '，实际拿到 ' + qnLabel + '（受登录态/大会员/视频源限制）');
  }

  // 4. 字幕列表（probe 也显示，方便决策）
  let subtitleList = [];
  if (opts.subtitle) {
    try {
      subtitleList = await fetchSubtitleList(bvid, cid);
      if (subtitleList.length === 0) {
        console.log('字幕: 该视频无 CC 字幕（或需要登录后才能看到字幕列表）');
      } else {
        console.log(
          '字幕: ' + subtitleList.map((s) => (s.lan_doc || s.lan) + (s.ai_status ? '(AI)' : '')).join(', ')
        );
      }
    } catch (e) {
      console.log('字幕列表获取失败: ' + e.message);
    }
  }

  // 5. 下载
  if (opts.probe) {
    console.log('校验: probe 模式，不下载');
    process.exit(0);
  }

  const outDir = path.resolve(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  const ext = picked.type === 'durl' && /flv/i.test(playdata.format || '') ? '.flv' : '.mp4';
  const dest = path.join(outDir, safeTitle + ext);

  if (fs.existsSync(dest) && !opts.force) {
    console.log('文件已存在，跳过: ' + dest);
    console.log('校验: skipped');
  } else if (picked.type === 'durl') {
    process.stderr.write('下载到 ' + dest + ' ...\n');
    const dl = await downloadToFile(picked.url, dest, { Referer: WEB });
    const fd = fs.openSync(dest, 'r');
    const first = Buffer.alloc(Math.min(16, dl.size));
    fs.readSync(fd, first, 0, first.length, 0);
    fs.closeSync(fd);
    console.log('校验: ' + sniffVideo(first) + ' / ' + fmtSize(dl.size));
    console.log('输出: ' + dest);
  } else if (picked.audioUrl) {
    // DASH 分轨：下载视频 + 音频，ffmpeg 存在则自动合流，否则保留两个文件
    const ffmpeg = await findFfmpeg();
    const tmpVideo = dest + '.v.m4s';
    const tmpAudio = dest + '.a.m4s';
    process.stderr.write('下载视频轨（' + (QN_NAME[picked.qn] || picked.qn) + '）...\n');
    await downloadToFile(picked.url, tmpVideo, { Referer: WEB });
    process.stderr.write('下载音频轨（' + (picked.audioCodecs || 'aac') + '）...\n');
    await downloadToFile(picked.audioUrl, tmpAudio, { Referer: WEB });
    if (ffmpeg) {
      process.stderr.write('ffmpeg 合流中...\n');
      const ok = await ffmpegMerge(ffmpeg, tmpVideo, tmpAudio, dest);
      if (ok) {
        const size = fs.statSync(dest).size;
        console.log('校验: mp4 (dash merged) / ' + fmtSize(size));
        console.log('输出: ' + dest);
        fs.rmSync(tmpVideo, { force: true });
        fs.rmSync(tmpAudio, { force: true });
      } else {
        console.error('ffmpeg 合流失败（退出码非 0），保留分轨文件：');
        console.log('输出(视频轨): ' + tmpVideo);
        console.log('输出(音频轨): ' + tmpAudio);
      }
    } else {
      console.log('校验: 下载完成但未找到 ffmpeg，无法自动合流。');
      console.log('输出(视频轨): ' + tmpVideo);
      console.log('输出(音频轨): ' + tmpAudio);
      console.log('手动合流: ffmpeg -i "' + path.basename(tmpVideo) + '" -i "' + path.basename(tmpAudio) + '" -c copy "' + path.basename(dest) + '"');
    }
  } else {
    // 无音轨的 DASH（少见）：只下画面
    process.stderr.write('下载到 ' + dest + ' ...\n');
    const dl = await downloadToFile(picked.url, dest, { Referer: WEB });
    console.log('校验: ' + fmtSize(dl.size) + '（无音轨流）');
    console.log('输出: ' + dest);
  }

  // 6. 弹幕
  if (opts.danmaku) {
    process.stderr.write('下载弹幕（cid=' + cid + '）...\n');
    try {
      const xml = await fetchDanmakuXml(cid);
      const dmPath = path.join(outDir, safeTitle + '.danmaku.xml');
      fs.writeFileSync(dmPath, xml);
      console.log('弹幕: ' + countDanmaku(xml) + ' 条 → ' + dmPath);
    } catch (e) {
      console.error('弹幕下载失败: ' + e.message);
    }
  }

  // 7. 字幕
  if (opts.subtitle && subtitleList.length > 0) {
    for (const sub of subtitleList) {
      try {
        process.stderr.write('下载字幕 ' + (sub.lan_doc || sub.lan) + '...\n');
        const subRes = await fetchStream(sub.subtitle_url, { headers: { Referer: WEB } });
        if (subRes.statusCode !== 200) {
          subRes.resume();
          console.error('字幕下载失败: HTTP ' + subRes.statusCode);
          continue;
        }
        const chunks = [];
        for await (const c of subRes) chunks.push(c);
        const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const srt = subtitleJsonToSrt(json);
        const lanTag = (sub.lan || 'sub').replace(/[^a-zA-Z0-9_-]/g, '');
        const srtPath = path.join(outDir, safeTitle + '.' + lanTag + '.srt');
        fs.writeFileSync(srtPath, '\ufeff' + srt, 'utf8'); // BOM 便于播放器识别 UTF-8
        console.log('字幕: ' + (sub.lan_doc || sub.lan) + (sub.ai_status ? '(AI 生成)' : '') + ' → ' + srtPath);
      } catch (e) {
        console.error('字幕下载失败 (' + (sub.lan_doc || sub.lan) + '): ' + e.message);
      }
    }
  }
  process.exit(0);
}

// ---- ffmpeg 合流 ----
// 检测 PATH 里的 ffmpeg
async function findFfmpeg() {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile('ffmpeg', ['-version'], { timeout: 10000 }, (err) => {
      resolve(err ? null : 'ffmpeg');
    });
  });
}

// ffmpeg -i video -i audio -c copy out（流复制，不重编码）
function ffmpegMerge(ffmpeg, videoPath, audioPath, destPath) {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    execFile(
      ffmpeg,
      ['-y', '-i', videoPath, '-i', audioPath, '-c', 'copy', '-movflags', '+faststart', destPath],
      { timeout: 600000, maxBuffer: 10 * 1024 * 1024 },
      (err) => resolve(!err)
    );
  });
}

// ---- exports（供测试用）----
module.exports = {
  av2bv,
  bv2av,
  parseVideoId,
  isValidBvid,
  wbiKeysFromUrls,
  getMixinKey,
  signWbi,
  buildSignedQuery,
  sanitizeFilename,
  selectVideoStream,
  describePicked,
  isPreview,
  sniffVideo,
  qrMatrixToPng,
  fetchDanmakuXml,
  countDanmaku,
  subtitleJsonToSrt,
  loadCredentials,
  saveCredentials,
  clearCredentials,
  isLoggedIn,
  findFfmpeg,
  ffmpegMerge,
  MIXIN_KEY_ENC_TAB,
};

// 仅直接运行时执行 main
if (require.main === module) {
  main().catch((e) => {
    console.error('致命错误: ' + (e && e.stack ? e.stack : e));
    process.exit(1);
  });
}
