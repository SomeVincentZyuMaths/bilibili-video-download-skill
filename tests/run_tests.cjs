#!/usr/bin/env node
/**
 * bilibili-video-download 测试套件
 *
 *   node tests/run_tests.cjs            # 离线纯函数 + 在线真实视频（含下载）
 *   node tests/run_tests.cjs --offline  # 只跑纯函数，无网络
 *   node tests/run_tests.cjs --keep     # 保留临时输出目录以便检查
 *
 * 零依赖；退出码 0 表示全部通过。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const script = path.join(__dirname, '..', 'scripts', 'bilibili_fetch.cjs');
const mod = require(script);

const OFFLINE = process.argv.includes('--offline');
const KEEP = process.argv.includes('--keep');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log('  ok  ' + name);
  } else {
    failed++;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('FAIL  ' + name + (detail ? ' — ' + detail : ''));
  }
}

function section(title) {
  console.log('\n== ' + title + ' ==');
}

// ---------------- 离线纯函数 ----------------

section('av <-> bv 互转（官方测试向量）');

// 来自 bilibili-API collect 文档的互转对照（实测 2026-12-09）
{
  const pairs = [
    ['170001', 'BV17x411w7KC'],
    ['63207206', 'BV1Y4411D7rB'],
    ['80433022', 'BV1GJ411x7h7'],
    ['2', 'BV1xx411c7mD'],
  ];
  for (const [aid, bvid] of pairs) {
    check('av' + aid + ' -> ' + bvid, mod.av2bv(BigInt(aid)) === bvid, mod.av2bv(BigInt(aid)));
    check(bvid + ' -> av' + aid, String(mod.bv2av(bvid)) === aid, String(mod.bv2av(bvid)));
  }
}

section('parseVideoId 输入解析');

{
  const cases = [
    ['BV1GJ411x7h7', { kind: 'bvid', value: 'BV1GJ411x7h7' }],
    ['av80433022', { kind: 'aid', value: '80433022' }],
    ['80433022', { kind: 'aid', value: '80433022' }],
    ['https://www.bilibili.com/video/BV1GJ411x7h7', { kind: 'bvid', value: 'BV1GJ411x7h7' }],
    ['https://www.bilibili.com/video/BV1GJ411x7h7?p=1&share_medium=android', { kind: 'bvid', value: 'BV1GJ411x7h7' }],
    ['https://www.bilibili.com/video/av80433022', { kind: 'aid', value: '80433022' }],
    ['https://m.bilibili.com/video/BV1GJ411x7h7', { kind: 'bvid', value: 'BV1GJ411x7h7' }],
    ['https://www.bilibili.com/video/BV1GJ411x7h7?bvid=BV1GJ411x7h7', { kind: 'bvid', value: 'BV1GJ411x7h7' }],
    ['https://b23.tv/BV1GJ411x7h7', { kind: 'short', value: 'https://b23.tv/BV1GJ411x7h7' }],
    ['b23.tv/pigt3PQ', { kind: 'short', value: 'https://b23.tv/pigt3PQ' }],
    ['https://b23.tv/av80433022', { kind: 'short', value: 'https://b23.tv/av80433022' }],
    ['随便一段话 BV1GJ411x7h7 里面', { kind: 'bvid', value: 'BV1GJ411x7h7' }],
  ];
  for (const [input, expected] of cases) {
    const got = mod.parseVideoId(input);
    check(
      JSON.stringify(input.slice(0, 40)),
      got && got.kind === expected.kind && got.value === expected.value,
      got ? JSON.stringify(got) : 'null'
    );
  }
  check('空输入返回 null', mod.parseVideoId('') === null);
  check('乱文本返回 null', mod.parseVideoId('hello world no id') === null);
}

section('sanitizeFilename 文件名清洗');

{
  const cases = [
    ['【官方 MV】Never Gonna Give You Up', '【官方 MV】Never Gonna Give You Up'],
    ['a/b\\c:d*e?f"g<h>i|j', 'a b c d e f g h i j'],
    ['尾部有点...', '尾部有点'],
    ['尾部有空格   ', '尾部有空格'],
    ['多   个   空格', '多 个 空格'],
    ['', 'video'],
    ['\x00\x01控制字符', '控制字符'],
  ];
  for (const [input, expected] of cases) {
    check(JSON.stringify(input.slice(0, 30)), mod.sanitizeFilename(input) === expected, JSON.stringify(mod.sanitizeFilename(input)));
  }
  // 长度截断
  const long = mod.sanitizeFilename('x'.repeat(300));
  check('超长标题截断到 <=120', long.length <= 120);
}

section('WBI 签名（官方文档测试向量）');

{
  // 官方向量：img+sub -> mixin
  const mixin = mod.getMixinKey('7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45');
  check('mixin key = ea1db124af3c7062474693fa704f4ff8', mixin === 'ea1db124af3c7062474693fa704f4ff8', mixin);

  // 官方向量：固定 wts=1702204169，{foo:114,bar:514,zab:1919810} -> w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4
  const signed = mod.signWbi({ foo: '114', bar: '514', zab: 1919810 }, '7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45', 1702204169);
  check('w_rid = 8f6f2b5b3d485fe1886cec6a0be8c5d4', signed.w_rid === '8f6f2b5b3d485fe1886cec6a0be8c5d4', signed.w_rid);

  // 特殊字符：空格 -> %20，中文正确编码，!'()* 过滤
  const q = mod.buildSignedQuery({ foo: 'one one four', bar: '五一四' }, 'ea1db124af3c7062474693fa704f4ff8', 1702204169);
  check('空格编码为 %20', q.includes('foo=one%20one%20four'), q);
  check('中文正确百分号编码（大写）', q.includes('bar=%E4%BA%94%E4%B8%80%E5%9B%9B'), q);
  const q2 = mod.buildSignedQuery({ v: 'a!b\'c(d)e*f' }, 'ea1db124af3c7062474693fa704f4ff8', 1702204169);
  check("!'()* 从参数值中过滤", q2.includes('v=abcdef'), q2);
  check('query 按键名升序', q.indexOf('bar=') < q.indexOf('foo='), q);
}

section('wbiKeysFromUrls 盐提取');

{
  const { imgKey, subKey } = mod.wbiKeysFromUrls(
    'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
    'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png'
  );
  check('imgKey 提取', imgKey === '7cd084941338484aae1ad9425b84077c', imgKey);
  check('subKey 提取', subKey === '4932caff0ff746eab6f01bf08b70ac45', subKey);
}

section('selectVideoStream DASH/MP4 选流');

{
  // durl 优先（MP4 直链自带音轨）
  const durlData = {
    durl: [{ url: 'https://upos.example/x.mp4?sig=1', size: 1234 }],
    quality: 64,
    format: 'mp4720',
  };
  const p1 = mod.selectVideoStream(durlData, 80);
  check('durl 存在时优先返回', p1.type === 'durl' && p1.qn === 64, JSON.stringify(p1));

  // DASH：选 <= qn 的最高档
  const dashData = {
    dash: {
      video: [
        { id: 16, codecs: 'avc1.64000D', baseUrl: 'https://x/360.mp4', width: 640, height: 360, bandwidth: 300000 },
        { id: 32, codecs: 'hev1.1.6.L120.90', baseUrl: 'https://x/480-hev.mp4', width: 852, height: 480, bandwidth: 700000 },
        { id: 32, codecs: 'avc1.64001F', baseUrl: 'https://x/480-avc.mp4', width: 852, height: 480, bandwidth: 700000 },
        { id: 80, codecs: 'avc1.640032', baseUrl: 'https://x/1080.mp4', width: 1920, height: 1080, bandwidth: 2000000 },
      ],
      audio: [],
    },
  };
  const p2 = mod.selectVideoStream(dashData, 32);
  check('qn=32 选 480P', p2.qn === 32, JSON.stringify({ qn: p2.qn, codecs: p2.codecs }));
  check('同档优先 avc', p2.codecs.startsWith('avc1'), p2.codecs);
  check('DASH 选流 URL 正确', p2.url === 'https://x/480-avc.mp4');

  const p3 = mod.selectVideoStream(dashData, 16);
  check('qn=16 只能拿 360P', p3.qn === 16, String(p3.qn));

  // 目标档不可得：回退到最低档（游客降级场景）
  const p4 = mod.selectVideoStream({ dash: { video: [{ id: 80, codecs: 'avc1', baseUrl: 'https://x/hd.mp4' }] } }, 16);
  check('无低档时回退最低可用', p4 && p4.qn === 80, JSON.stringify(p4));

  // 无流
  check('空 dash 返回 null', mod.selectVideoStream({}, 80) === null);
}

section('isPreview 充电/试看检测');

{
  check('true', mod.isPreview({ is_preview: true }) === true);
  check('1', mod.isPreview({ is_preview: 1 }) === true);
  check('0', mod.isPreview({ is_preview: 0 }) === false);
  check('"true"', mod.isPreview({ is_preview: 'true' }) === true);
  check('"0"', mod.isPreview({ is_preview: '0' }) === false);
  check('缺失字段', mod.isPreview({}) === false);
}

section('sniffVideo 文件头嗅探');

{
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from('ftypisom'), Buffer.alloc(8)]);
  check('mp4 (ftyp isom)', mod.sniffVideo(mp4) === 'mp4 (ftyp isom)', mod.sniffVideo(mp4));
  const flv = Buffer.concat([Buffer.from('FLV'), Buffer.alloc(8)]);
  check('flv', mod.sniffVideo(flv) === 'flv', mod.sniffVideo(flv));
  const ebml = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]);
  check('matroska/webm', mod.sniffVideo(ebml) === 'matroska/webm', mod.sniffVideo(ebml));
  check('未知', mod.sniffVideo(Buffer.from('nonsense...')) === 'unknown', mod.sniffVideo(Buffer.from('nonsense...')));
}

section('isValidBvid');

{
  check('BV1GJ411x7h7 合法', mod.isValidBvid('BV1GJ411x7h7') === true);
  check('长度不足拒绝', mod.isValidBvid('BV1GJ411x7h') === false);
  check('前缀不对拒绝', mod.isValidBvid('AV1GJ411x7h7') === false);
}

section('describePicked 选流摘要');

{
  check('durl 摘要', mod.describePicked({ type: 'durl', qn: 64, format: 'mp4720' }) === 'durl qn=64 mp4720', mod.describePicked({ type: 'durl', qn: 64, format: 'mp4720' }));
  const dash = mod.describePicked({ type: 'dash-video', qn: 112, codecs: 'avc1.640032', audioUrl: 'https://x/a.m4s', audioCodecs: 'mp4a.40.2' });
  check('dash 摘要含音轨', dash.includes('dash qn=112') && dash.includes('+audio'), dash);
  const noAudio = mod.describePicked({ type: 'dash-video', qn: 80, codecs: 'avc1', audioUrl: null });
  check('dash 摘要无音轨标记 NO-AUDIO', noAudio.includes('NO-AUDIO'), noAudio);
  check('none', mod.describePicked(null) === 'none');
}

section('subtitleJsonToSrt 字幕转换');

{
  const json = {
    body: [
      { from: 0.4, to: 1.86, content: '第一行字幕' },
      { from: 2.0, to: 3.5, content: 'Second line' },
      { from: 3615.1, to: 3620.0, content: '一小时后' },
    ],
  };
  const srt = mod.subtitleJsonToSrt(json);
  check('SRT 序号', srt.startsWith('1\n'), srt.slice(0, 20));
  check('时间戳格式', srt.includes('00:00:00,400 --> 00:00:01,860'), srt.split('\n')[1]);
  check('小时位进位', srt.includes('01:00:15,100 --> 01:00:20,000'), srt);
  check('正文内容', srt.includes('第一行字幕') && srt.includes('Second line'));
  // 空数组
  const empty = mod.subtitleJsonToSrt({ body: [] });
  check('空字幕返回空串', empty === '');
  // 非法输入
  let threw = false;
  try { mod.subtitleJsonToSrt({}); } catch (e) { threw = true; }
  check('无 body 抛错', threw);
}

section('qrMatrixToPng 二维码 PNG');

{
  const qr = require(path.join(__dirname, '..', 'scripts', 'qrcode'));
  const url = 'https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=8587cf8106a0b863c46d6bab913537f6&from=';
  const { size, data } = qr.makeQR(url, 'M');
  const { png, dim } = mod.qrMatrixToPng({ size, data }, 8, 4);
  check('PNG 签名', png.slice(0, 8).toString('hex') === '89504e470d0a1a0a');
  check('IHDR 宽高 = (size+8)*8', png.readUInt32BE(16) === (size + 8) * 8 && dim === (size + 8) * 8, png.readUInt32BE(16) + ' vs ' + (size + 8) * 8);
  check('IEND 存在', png.slice(-8, -4).toString('ascii') === 'IEND');
  check('PNG 大小合理 (>1KB)', png.length > 1024, png.length + ' bytes');
}

section('countDanmaku 弹幕统计');

{
  const xml = '<i><d p="1.0,1">a</d><d p="2.0,1">b</d></i>';
  check('统计 <d 条数', mod.countDanmaku(xml) === 2, String(mod.countDanmaku(xml)));
  check('无弹幕返回 0', mod.countDanmaku('<i></i>') === 0);
}

section('凭据管理');

{
  check('isLoggedIn 返回布尔', typeof mod.isLoggedIn() === 'boolean');
}

// ---------------- 在线测试 ----------------

async function onlineTests() {
  // 固定测试样本（实测于 2026-12-10）。换样本前先想清楚它验证什么路径：
  //
  // BV1GJ411x7h7 — Rick Astley NGGYU 官方 MV（索尼音乐中国投递）
  //   · 游客：MP4 模式 720P（qn=64）自带音轨 —— 主路径，无登录也能过
  //   · 登录：DASH 1080P+（qn=112）分轨 + ffmpeg 合流 —— 有凭据时额外跑
  //   · 弹幕 1200 条（实测稳定，老视频弹幕池固定）
  //   · 注意：同一标题在不同 BV 上可得性差异很大，别用"标题存在"下结论，
  //     id 与内容绑定实测过才写进来（防止 stale id 静默下载错视频）。
  //
  // 挑选新样本的标准：播放量大（不易被删）、游客可看、非充电专属、有弹幕。
  const SAMPLES = [
    {
      bvid: 'BV1GJ411x7h7',
      titleIncludes: 'Never Gonna Give You Up',
      minQn: 32,
      expectAudio: true,
      danmakuCount: 1200,
    },
  ];

  const { execFile } = require('child_process');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-test-'));
  const hasCredential = mod.isLoggedIn();
  if (!hasCredential) {
    console.log('\n(未检测到登录凭据：跳过 1080P+ DASH 合流用例，其余用例照常)');
  }

  for (const sample of SAMPLES) {
    section('在线: ' + sample.bvid);

    // probe（游客/登录都可）
    const probeOut = await new Promise((resolve) => {
      execFile('node', [script, sample.bvid, '--probe', '--danmaku', '--qn', '64'], { timeout: 120000 }, (err, stdout, stderr) => {
        resolve({ err, stdout, stderr });
      });
    });
    check('probe 退出码 0', probeOut.err === null, probeOut.err && probeOut.err.message);
    check('probe 输出标题', probeOut.stdout.includes(sample.titleIncludes), probeOut.stdout.split('\n')[0]);
    check('probe 输出形式行', /形式: (MP4 单文件|DASH 分轨)/.test(probeOut.stdout), probeOut.stdout.match(/形式:.*/)?.[0]);
    check('probe 不写文件', !probeOut.stdout.includes('输出:'));

    // 完整下载：游客路径 MP4 qn=64（主路径，稳定）
    const dlOut = await new Promise((resolve) => {
      execFile('node', [script, sample.bvid, '--out', tmpDir, '--qn', '64', '--danmaku'], { timeout: 600000 }, (err, stdout, stderr) => {
        resolve({ err, stdout, stderr });
      });
    });
    check('下载退出码 0', dlOut.err === null, dlOut.err && dlOut.err.message);
    const m = dlOut.stdout.match(/输出: (.+)/);
    check('输出绝对路径', m && path.isAbsolute(m[1].trim()), m && m[1]);
    if (m) {
      const file = m[1].trim();
      check('文件存在', fs.existsSync(file));
      if (fs.existsSync(file)) {
        const size = fs.statSync(file).size;
        check('文件 > 1MB', size > 1024 * 1024, size + ' bytes');
        check('校验行提示 mp4', /校验: mp4/.test(dlOut.stdout), dlOut.stdout.match(/校验:.*/)?.[0]);
        if (sample.expectAudio) {
          // 用 ffprobe 验证音轨（若本机有 ffmpeg）
          const ffprobe = await new Promise((resolve) => {
            execFile('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file], { timeout: 30000 }, (err, stdout) => {
              resolve(err ? null : stdout);
            });
          });
          if (ffprobe === null) {
            console.log('  skip  ffprobe 不存在，跳过音轨断言');
          } else {
            const types = ffprobe.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            check('包含 audio 流', types.includes('audio'), types.join(','));
            check('包含 video 流', types.includes('video'), types.join(','));
          }
        }
      }
    }
    check('标题行存在', /标题: /.test(dlOut.stdout));
    // 弹幕
    const dmLine = dlOut.stdout.match(/弹幕: (\d+) 条/);
    check('弹幕已下载', dmLine !== null, dlOut.stdout.match(/弹幕.*/)?.[0] || 'no danmaku line');
    if (dmLine && sample.danmakuCount) {
      check('弹幕条数 >= ' + sample.danmakuCount, parseInt(dmLine[1], 10) >= sample.danmakuCount, dmLine[1]);
    }
    const dmFile = dlOut.stdout.match(/弹幕.*→ (.+)/);
    if (dmFile) {
      const dmPath = dmFile[1].trim();
      check('弹幕 XML 存在', fs.existsSync(dmPath));
      if (fs.existsSync(dmPath)) {
        const head = fs.readFileSync(dmPath, 'utf8').slice(0, 300);
        check('弹幕内容是 XML', head.includes('<i') && head.includes('<d'), JSON.stringify(head.slice(0, 60)));
      }
    }

    // 登录路径：DASH 1080P+ 分轨 + ffmpeg 合流（无凭据则跳过）
    if (hasCredential) {
      section('在线(登录): ' + sample.bvid + ' qn=112');
      const hdOut = await new Promise((resolve) => {
        execFile('node', [script, sample.bvid, '--out', tmpDir, '--qn', '112', '--force'], { timeout: 900000 }, (err, stdout, stderr) => {
          resolve({ err, stdout, stderr });
        });
      });
      check('1080P+ 下载退出码 0', hdOut.err === null, hdOut.err && hdOut.err.message);
      check('选定 1080P+', /选定: 1080P\+/.test(hdOut.stdout), hdOut.stdout.match(/选定:.*/)?.[0]);
      const hm = hdOut.stdout.match(/输出: (.+)/);
      check('合流输出绝对路径', hm && path.isAbsolute(hm[1].trim()), hm && hm[1]);
      if (hm) {
        const hdFile = hm[1].trim();
        check('合流文件存在', fs.existsSync(hdFile));
        if (fs.existsSync(hdFile)) {
          const hdProbe = await new Promise((resolve) => {
            execFile('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type:stream=width,height', '-of', 'csv=p=0', hdFile], { timeout: 30000 }, (err, stdout) => {
              resolve(err ? null : stdout);
            });
          });
          if (hdProbe === null) {
            console.log('  skip  ffprobe 不存在，跳过 1080P 断言');
          } else {
            const lines = hdProbe.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            const hasHd = lines.some((l) => l.includes('1920') && l.includes('1080'));
            check('视频为 1920x1080', hasHd, lines.join(' | '));
            const types = lines.map((l) => l.split(',')[0]);
            check('合流含 audio 流', types.includes('audio'), lines.join(' | '));
          }
        }
      }
    }
  }

  if (!KEEP) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } else {
    console.log('\n(keep) 临时目录保留: ' + tmpDir);
  }
}

// ---------------- 汇总 ----------------

(async () => {
  console.log('bilibili-video-download 测试');
  if (OFFLINE) {
    console.log('(offline 模式：跳过联网测试)');
  } else {
    await onlineTests();
  }
  console.log('\n结果: ' + passed + ' 通过, ' + failed + ' 失败');
  if (failed > 0) {
    console.log('失败项:');
    for (const f of failures) console.log('  - ' + f);
    process.exit(1);
  }
  process.exit(0);
})();
