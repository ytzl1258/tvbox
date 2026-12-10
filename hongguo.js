// 红果短剧（映匣全通版）
// 作者：Bolinxxlin
// 版本：1.0.0
// 标识：hongguo-yingxia-full（后续版本保持此标识不变）
// 适用：映匣（Yingxia）JavaScript 爬虫，Mac（Node）与 iPhone/iPad/Apple TV（QuickJS）均可运行
// 功能：推荐、真人剧、漫剧、综合榜、真人榜、漫剧榜、AI榜、分类筛选、搜索、多季详情、播放
// 说明：
// - 匿名设备自动注册，设备被拒时自动换设备重试；不使用登录账号，不读取任何个人凭据。
// - 只列可播集：上游标记 disable_play 的锁定集会被过滤，不尝试绕过付费或登录限制。
// - 全通版不走 CENC 版路线（无中继、无 VPS、无 token）：加密流用映匣原生
//   decryptKey 解密（宿主内置 AES-CTR），1080P 直连 CDN；官网明文路线作兜底。
//   实测注记：上游第 4 集起只有 CENC 加密流，官网明文仅前 3 集且为 360P、
//   部分剧官网路线回 502——纯明文版无法全集可播，故采用宿主原生解密。
// - 详情双路：multi_video_detail/v1（上游 12-03 起主接口）优先，旧 video_detail/v1 第二路。
// - 画质整理：360P 及以下一律移除，只留 480P/720P/1080P/4K 同档去重，默认 1080P。
// - 列表、搜索、详情、播放失败时返回可见诊断条目，不静默返回空结果。
// - 发现流（推荐/真人剧/漫剧）遇上游空响应时自动换匿名设备重试，仍空则用对应榜单兜底出条目（备注标「榜单兜底」）；诊断条目带上游码与设备尾号便于定位。
// - 播放取址回退链：V5 现行签名档 → preload → video_tab → legacy 官方形状（reading.snssdk.com）→ legacy 旧形状 → V5 旧签名档，服务端按通道轮换放行时哪条通走哪条；选档避让 bytevc2 编码（可重封装播放但付转码代价、起播慢，只在无其他流时用）。
// - 全通版 v1.0.0（2026-12-04）：以通用版 v1.0.7 引擎为底，详情加 multi_video_detail
//   第一路，播放 1080P 优先（加密流宿主原生解密、官网明文兜底），360P 及以下移除。
// - v1.0.7：按映匣 JS 60 秒调用上限重排取流预算（每段通道显式超时、总预算约 50 秒，超时跳过剩余通道回诊断）；播放结果补 duration 与 errMsg，backupUrls 只收同档备用节点。
// - v1.0.6：新增 preload 通道，legacy 通道对齐官方形状（全量 biz_param + gzip，device_level 3 无可播编码时改 1 重试）。
// - v1.0.5：播放签名双档回退（v04.10.03 / v04.06.04），服务端翻档时不用等升版。
// - 通用版不含个人 Worker 地址、密钥、手机号与邮箱；ext 可选传入接口域名覆盖（见说明文件）。
// 协议与签名实现来源（已按 Apache-2.0 保留声明，许可全文见随附说明文件）：
// - openhongguo（Copyright 2026 beilunyang，Apache-2.0）https://github.com/beilunyang/openhongguo
// - ichiwa-hongguo（Copyright 2026 Giuem，Apache-2.0）https://github.com/giuem/ichiwa-hongguo
// - video_tab 第三取址通道移植自 Sxuan-Coder 的 openhongguo fork（PR#16，Apache-2.0）https://github.com/Sxuan-Coder/openhongguo
// 本文件仅供学习与研究使用，请勿用于商业用途或侵犯他人合法权益。

"use strict";

// ---------------------------------------------------------------------------
// 宿主适配层：把映匣的 req / local / nativeCrypto 适配成协议层需要的 host 与 fetch。
// 映匣两个宿主（Mac Node、iOS QuickJS）都提供 req、local、nativeCrypto、Buffer、
// TextEncoder/TextDecoder；下面的纯 JS 实现只在 nativeCrypto 不可用时兜底。
// ---------------------------------------------------------------------------

const __hgNative = typeof globalThis.nativeCrypto === "function" ? globalThis.nativeCrypto : null;
const __hgTextEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
const __hgTextDecoder = typeof TextDecoder === "function" ? new TextDecoder("utf-8") : null;

function __hgUtf8Encode(str) {
  const s = String(str);
  if (__hgTextEncoder) return __hgTextEncoder.encode(s);
  const out = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00); i++; }
    }
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return new Uint8Array(out);
}

function __hgUtf8Decode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  if (__hgTextDecoder) return __hgTextDecoder.decode(b);
  let out = "";
  for (let i = 0; i < b.length;) {
    const c = b[i];
    if (c < 0x80) { out += String.fromCharCode(c); i += 1; }
    else if ((c & 0xe0) === 0xc0 && i + 1 < b.length) { out += String.fromCharCode(((c & 0x1f) << 6) | (b[i + 1] & 0x3f)); i += 2; }
    else if ((c & 0xf0) === 0xe0 && i + 2 < b.length) { out += String.fromCharCode(((c & 0x0f) << 12) | ((b[i + 1] & 0x3f) << 6) | (b[i + 2] & 0x3f)); i += 3; }
    else if ((c & 0xf8) === 0xf0 && i + 3 < b.length) {
      const cp = ((c & 0x07) << 18) | ((b[i + 1] & 0x3f) << 12) | ((b[i + 2] & 0x3f) << 6) | (b[i + 3] & 0x3f);
      const v = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff));
      i += 4;
    } else { out += "�"; i += 1; }
  }
  return out;
}

const __hgHexDigits = "0123456789abcdef";
function __hgHexEncode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  let out = "";
  for (let i = 0; i < b.length; i++) out += __hgHexDigits[b[i] >> 4] + __hgHexDigits[b[i] & 15];
  return out;
}
function __hgHexDecode(str) {
  const s = String(str || "").trim();
  if (s.length % 2 !== 0 || /[^0-9a-fA-F]/.test(s)) throw new Error("invalid hex string");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

const __hgB64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function __hgB64Encode(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  let out = "";
  for (let i = 0; i < b.length; i += 3) {
    const a = b[i], c = i + 1 < b.length ? b[i + 1] : 0, d = i + 2 < b.length ? b[i + 2] : 0;
    out += __hgB64Alphabet[a >> 2] + __hgB64Alphabet[((a & 3) << 4) | (c >> 4)];
    out += i + 1 < b.length ? __hgB64Alphabet[((c & 15) << 2) | (d >> 6)] : "=";
    out += i + 2 < b.length ? __hgB64Alphabet[d & 63] : "=";
  }
  return out;
}
function __hgB64Decode(str) {
  let s = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/").replace(/\s+/g, "");
  while (s.length % 4 !== 0) s += "=";
  const rev = {};
  for (let i = 0; i < 64; i++) rev[__hgB64Alphabet[i]] = i;
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const a = rev[s[i]] || 0, b = rev[s[i + 1]] || 0;
    const c = s[i + 2] === "=" ? 0 : (rev[s[i + 2]] || 0);
    const d = s[i + 3] === "=" ? 0 : (rev[s[i + 3]] || 0);
    out.push(((a << 2) | (b >> 4)) & 255);
    if (s[i + 2] !== "=") out.push((((b & 15) << 4) | (c >> 2)) & 255);
    if (s[i + 3] !== "=") out.push((((c & 3) << 6) | d) & 255);
  }
  return new Uint8Array(out);
}

function __hgToBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === "string") return __hgUtf8Encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(data);
  return __hgUtf8Encode(String(data == null ? "" : data));
}

function __hgRandomBytes(n) {
  const out = new Uint8Array(n);
  try {
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(out);
      return out;
    }
  } catch { /* 继续用 Math.random 兜底 */ }
  for (let i = 0; i < n; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

// --- 纯 JS MD5（兜底） ---
function __hgMd5Hex(data) {
  const bytes = __hgToBytes(data);
  if (__hgNative) return __hgNative({ op: "hash", alg: "md5", dataHex: __hgHexEncode(bytes) }).hex;
  const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const K = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const origLen = bytes.length;
  const paddedLen = (((origLen + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(paddedLen);
  msg.set(bytes);
  msg[origLen] = 0x80;
  const bitLenLo = (origLen << 3) >>> 0, bitLenHi = Math.floor(origLen / 536870912) >>> 0;
  for (let i = 0; i < 4; i++) { msg[paddedLen - 8 + i] = (bitLenLo >> (8 * i)) & 255; msg[paddedLen - 4 + i] = (bitLenHi >> (8 * i)) & 255; }
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);
  const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = (msg[off + i * 4] | (msg[off + i * 4 + 1] << 8) | (msg[off + i * 4 + 2] << 16) | (msg[off + i * 4 + 3] << 24)) >>> 0;
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D;
      D = C; C = B;
      B = (B + rotl((A + F + K[i] + M[g]) >>> 0, S[i])) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  [a0, b0, c0, d0].forEach((v, idx) => { for (let i = 0; i < 4; i++) out[idx * 4 + i] = (v >> (8 * i)) & 255; });
  return __hgHexEncode(out);
}

// --- 纯 JS SHA-256（兜底） ---
function __hgSha256Hex(data) {
  const bytes = __hgToBytes(data);
  if (__hgNative) return __hgNative({ op: "hash", alg: "sha256", dataHex: __hgHexEncode(bytes) }).hex;
  const K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
  const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const origLen = bytes.length;
  const paddedLen = (((origLen + 8) >> 6) + 1) << 6;
  const msg = new Uint8Array(paddedLen);
  msg.set(bytes);
  msg[origLen] = 0x80;
  const bitLen = origLen * 8;
  for (let i = 0; i < 8; i++) msg[paddedLen - 1 - i] = Math.floor(bitLen / Math.pow(2, 8 * i)) & 255;
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
  const w = new Uint32Array(64);
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = ((msg[off + i * 4] << 24) | (msg[off + i * 4 + 1] << 16) | (msg[off + i * 4 + 2] << 8) | msg[off + i * 4 + 3]) >>> 0;
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  H.forEach((v, idx) => { for (let i = 0; i < 4; i++) out[idx * 4 + i] = (v >> (24 - 8 * i)) & 255; });
  return __hgHexEncode(out);
}

// --- 纯 JS AES-CBC（兜底；宿主 nativeCrypto 优先） ---
const __hgAesSBox = (() => {
  const xtime = (a) => ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 255;
  const exp = new Uint8Array(512), log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    x = xtime(x) ^ x; // 乘以生成元 3
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  const sbox = new Uint8Array(256), inv = new Uint8Array(256);
  const rotl8 = (v, n) => ((v << n) | (v >> (8 - n))) & 255;
  for (let i = 0; i < 256; i++) {
    const v = i === 0 ? 0 : exp[255 - log[i]];
    const s = (v ^ rotl8(v, 1) ^ rotl8(v, 2) ^ rotl8(v, 3) ^ rotl8(v, 4) ^ 0x63) & 255;
    sbox[i] = s; inv[s] = i;
  }
  return { sbox, inv };
})();

function __hgAesExpandKey(key) {
  const Nk = key.length / 4;
  const Nr = Nk + 6;
  const w = new Uint8Array(16 * (Nr + 1));
  w.set(key);
  const rcon = [0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36,0x6c,0xd8,0xab,0x4d];
  const { sbox } = __hgAesSBox;
  for (let i = Nk; i < 4 * (Nr + 1); i++) {
    let t0 = w[(i - 1) * 4], t1 = w[(i - 1) * 4 + 1], t2 = w[(i - 1) * 4 + 2], t3 = w[(i - 1) * 4 + 3];
    if (i % Nk === 0) {
      const r0 = sbox[t1] ^ rcon[i / Nk - 1], r1 = sbox[t2], r2 = sbox[t3], r3 = sbox[t0];
      t0 = r0; t1 = r1; t2 = r2; t3 = r3;
    } else if (Nk > 6 && i % Nk === 4) {
      t0 = sbox[t0]; t1 = sbox[t1]; t2 = sbox[t2]; t3 = sbox[t3];
    }
    w[i * 4] = w[(i - Nk) * 4] ^ t0;
    w[i * 4 + 1] = w[(i - Nk) * 4 + 1] ^ t1;
    w[i * 4 + 2] = w[(i - Nk) * 4 + 2] ^ t2;
    w[i * 4 + 3] = w[(i - Nk) * 4 + 3] ^ t3;
  }
  return { w, Nr };
}

function __hgAesBlock(input, w, Nr, decrypt) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = input[i];
  const { sbox, inv } = __hgAesSBox;
  const xtime = (a) => ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 255;
  const mul = (a, b) => { let r = 0; while (b) { if (b & 1) r ^= a; a = xtime(a); b >>= 1; } return r; };
  const addRound = (round) => { for (let i = 0; i < 16; i++) s[i] ^= w[round * 16 + i]; };
  const sub = (box) => { for (let i = 0; i < 16; i++) s[i] = box[s[i]]; };
  const shiftRows = (invDir) => {
    const t = new Uint8Array(s);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
      const src = invDir ? (c - r + 4) % 4 : (c + r) % 4;
      s[c * 4 + r] = t[src * 4 + r];
    }
  };
  const mixCols = (invDir) => {
    for (let c = 0; c < 4; c++) {
      const i = c * 4;
      const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
      if (!invDir) {
        s[i] = mul(a0, 2) ^ mul(a1, 3) ^ a2 ^ a3;
        s[i + 1] = a0 ^ mul(a1, 2) ^ mul(a2, 3) ^ a3;
        s[i + 2] = a0 ^ a1 ^ mul(a2, 2) ^ mul(a3, 3);
        s[i + 3] = mul(a0, 3) ^ a1 ^ a2 ^ mul(a3, 2);
      } else {
        s[i] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
        s[i + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
        s[i + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
        s[i + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
      }
    }
  };
  if (!decrypt) {
    addRound(0);
    for (let round = 1; round < Nr; round++) { sub(sbox); shiftRows(false); mixCols(false); addRound(round); }
    sub(sbox); shiftRows(false); addRound(Nr);
  } else {
    addRound(Nr);
    for (let round = Nr - 1; round >= 1; round--) { sub(inv); shiftRows(true); addRound(round); mixCols(true); }
    sub(inv); shiftRows(true); addRound(0);
  }
  return s;
}

function __hgAesCbc({ key, iv, data, decrypt = false, padding = "pkcs7" }) {
  const k = __hgToBytes(key), v = __hgToBytes(iv), d = __hgToBytes(data);
  if (__hgNative) {
    const ans = __hgNative({ op: "aes", encrypt: !decrypt, mode: "CBC", keyHex: __hgHexEncode(k), ivHex: __hgHexEncode(v), dataHex: __hgHexEncode(d), padding: padding !== "none", output: "hex" });
    return __hgHexDecode(ans.hex);
  }
  if (![16, 24, 32].includes(k.length)) throw new Error("invalid AES key length");
  const { w, Nr } = __hgAesExpandKey(k);
  let input = d;
  if (!decrypt && padding !== "none") {
    const padLen = 16 - (input.length % 16);
    const padded = new Uint8Array(input.length + padLen);
    padded.set(input);
    padded.fill(padLen, input.length);
    input = padded;
  }
  if (input.length % 16 !== 0) throw new Error("AES data is not block aligned");
  const out = new Uint8Array(input.length);
  let prev = v.slice(0, 16);
  for (let off = 0; off < input.length; off += 16) {
    const block = input.subarray(off, off + 16);
    if (!decrypt) {
      const x = new Uint8Array(16);
      for (let i = 0; i < 16; i++) x[i] = block[i] ^ prev[i];
      const enc = __hgAesBlock(x, w, Nr, false);
      out.set(enc, off);
      prev = enc;
    } else {
      const dec = __hgAesBlock(block, w, Nr, true);
      for (let i = 0; i < 16; i++) out[off + i] = dec[i] ^ prev[i];
      prev = block.slice();
    }
  }
  if (decrypt && padding !== "none") {
    const padLen = out[out.length - 1];
    if (padLen < 1 || padLen > 16) throw new Error("invalid PKCS7 padding");
    return out.slice(0, out.length - padLen);
  }
  return out;
}

// --- 纯 JS inflate / gunzip（兜底；宿主 nativeCrypto inflate 优先） ---
function __hgInflateRaw(bytes) {
  if (__hgNative) {
    const ans = __hgNative({ op: "inflate", raw: true, dataHex: __hgHexEncode(bytes), output: "hex" });
    return __hgHexDecode(ans.hex);
  }
  let bitPos = 0;
  const totalBits = bytes.length * 8;
  const readBit = () => {
    if (bitPos >= totalBits) throw new Error("inflate: unexpected end");
    const bit = (bytes[bitPos >> 3] >> (bitPos & 7)) & 1;
    bitPos++;
    return bit;
  };
  const readBits = (n) => { let v = 0; for (let i = 0; i < n; i++) v |= readBit() << i; return v; };
  const buildHuff = (lengths) => {
    const maxBits = Math.max(0, ...lengths);
    const blCount = new Array(maxBits + 1).fill(0);
    for (const l of lengths) if (l) blCount[l]++;
    const nextCode = new Array(maxBits + 1).fill(0);
    let code = 0;
    for (let bits = 1; bits <= maxBits; bits++) { code = (code + blCount[bits - 1]) << 1; nextCode[bits] = code; }
    const map = new Map();
    lengths.forEach((len, sym) => { if (len) { map.set((len << 16) | nextCode[len], sym); nextCode[len]++; } });
    return { map, maxBits };
  };
  const decodeSym = (huff) => {
    let code = 0;
    for (let len = 1; len <= huff.maxBits; len++) {
      code = (code << 1) | readBit();
      const sym = huff.map.get((len << 16) | code);
      if (sym !== undefined) return sym;
    }
    throw new Error("inflate: bad huffman code");
  };
  const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
  const LEN_EXT = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
  const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
  const DIST_EXT = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
  const out = [];
  let finalBlock = false;
  while (!finalBlock) {
    finalBlock = readBit() === 1;
    const btype = readBits(2);
    if (btype === 0) {
      bitPos = (bitPos + 7) & ~7;
      const bytePos = bitPos >> 3;
      const len = bytes[bytePos] | (bytes[bytePos + 1] << 8);
      for (let i = 0; i < len; i++) out.push(bytes[bytePos + 4 + i]);
      bitPos += (4 + len) * 8;
    } else {
      let litHuff, distHuff;
      if (btype === 1) {
        const litLen = [];
        for (let i = 0; i < 288; i++) litLen.push(i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8);
        litHuff = buildHuff(litLen);
        distHuff = buildHuff(new Array(32).fill(5));
      } else if (btype === 2) {
        const hlit = readBits(5) + 257, hdist = readBits(5) + 1, hclen = readBits(4) + 4;
        const order = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
        const clLen = new Array(19).fill(0);
        for (let i = 0; i < hclen; i++) clLen[order[i]] = readBits(3);
        const clHuff = buildHuff(clLen);
        const lengths = [];
        while (lengths.length < hlit + hdist) {
          const sym = decodeSym(clHuff);
          if (sym < 16) lengths.push(sym);
          else if (sym === 16) { const prev = lengths[lengths.length - 1] || 0; const rep = 3 + readBits(2); for (let i = 0; i < rep; i++) lengths.push(prev); }
          else if (sym === 17) { const rep = 3 + readBits(3); for (let i = 0; i < rep; i++) lengths.push(0); }
          else { const rep = 11 + readBits(7); for (let i = 0; i < rep; i++) lengths.push(0); }
        }
        litHuff = buildHuff(lengths.slice(0, hlit));
        distHuff = buildHuff(lengths.slice(hlit, hlit + hdist));
      } else throw new Error("inflate: bad block type");
      for (;;) {
        const sym = decodeSym(litHuff);
        if (sym < 256) out.push(sym);
        else if (sym === 256) break;
        else {
          const li = sym - 257;
          const len = LEN_BASE[li] + readBits(LEN_EXT[li]);
          const dsym = decodeSym(distHuff);
          const dist = DIST_BASE[dsym] + readBits(DIST_EXT[dsym]);
          let start = out.length - dist;
          if (start < 0) throw new Error("inflate: bad distance");
          for (let i = 0; i < len; i++) out.push(out[start++]);
        }
      }
    }
  }
  return new Uint8Array(out);
}

function __hgGunzip(bytes) {
  const b = __hgToBytes(bytes);
  if (b.length < 18 || b[0] !== 0x1f || b[1] !== 0x8b) throw new Error("gunzip: bad header");
  const flg = b[3];
  let pos = 10;
  if (flg & 0x04) { const xlen = b[pos] | (b[pos + 1] << 8); pos += 2 + xlen; }
  if (flg & 0x08) { while (pos < b.length && b[pos] !== 0) pos++; pos++; }
  if (flg & 0x10) { while (pos < b.length && b[pos] !== 0) pos++; pos++; }
  if (flg & 0x02) pos += 2;
  return __hgInflateRaw(b.subarray(pos, b.length - 8));
}

// --- host 对象 ---
const __hgMemStore = new Map();
const __hgCacheStore = new Map();
const __hgLocal = (globalThis.local && typeof globalThis.local.get === "function" && typeof globalThis.local.set === "function") ? globalThis.local : null;
const __hgStoreGroup = "hongguo_yingxia_generic";

globalThis.host = {
  storage: {
    get(key) {
      if (__hgLocal) { const v = __hgLocal.get(__hgStoreGroup, String(key)); return v ? String(v) : undefined; }
      return __hgMemStore.get(String(key));
    },
    set(key, value) {
      if (__hgLocal) { __hgLocal.set(__hgStoreGroup, String(key), String(value)); return; }
      __hgMemStore.set(String(key), String(value));
    },
    delete(key) {
      if (__hgLocal && typeof __hgLocal.delete === "function") { __hgLocal.delete(__hgStoreGroup, String(key)); return; }
      if (__hgLocal) { __hgLocal.set(__hgStoreGroup, String(key), ""); return; }
      __hgMemStore.delete(String(key));
    },
  },
  cache: {
    get(key) {
      const entry = __hgCacheStore.get(String(key));
      if (!entry) return undefined;
      if (entry.exp <= Date.now()) { __hgCacheStore.delete(String(key)); return undefined; }
      return entry.v;
    },
    set(key, value, ttlSeconds) {
      const ttl = typeof ttlSeconds === "number" && ttlSeconds > 0 ? ttlSeconds * 1000 : 0;
      __hgCacheStore.set(String(key), { v: String(value), exp: ttl ? Date.now() + ttl : Infinity });
    },
    add(key, value, ttlSeconds) {
      if (this.get(key) !== undefined) return false;
      this.set(key, value, ttlSeconds);
      return true;
    },
    delete(key) { __hgCacheStore.delete(String(key)); },
  },
  crypto: {
    randomBytes: (n) => __hgRandomBytes(n),
    md5: (data) => __hgMd5Hex(data),
    sha256: (data) => __hgSha256Hex(data),
    aes: (opts) => __hgAesCbc(opts || {}),
    uuid: () => {
      const b = __hgRandomBytes(16);
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const h = __hgHexEncode(b);
      return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
    },
  },
  encoding: {
    utf8: (s) => __hgUtf8Encode(s),
    fromUtf8: (b) => __hgUtf8Decode(b),
    hex: (b) => __hgHexEncode(b),
    fromHex: (s) => __hgHexDecode(s),
    base64: (b) => __hgB64Encode(b),
    fromBase64: (s) => __hgB64Decode(s),
    gunzip: (b) => __hgGunzip(b),
  },
  error(code, message, extra) {
    const err = new Error(message || String(code || "error"));
    err.code = code;
    if (extra && typeof extra.retryAfter === "number") err.retryAfter = extra.retryAfter;
    return err;
  },
};

// --- fetch 适配：优先映匣同步 req（二进制 body 走 bodyBase64，响应 buffer:2 取 base64） ---
async function __hgFetch(url, init = {}) {
  if (typeof globalThis.req === "function") {
    // 超时：播放取流由协议层按通道/预算传 timeoutMs；其余调用（注册/搜索/详情）
    // 默认 10 秒。映匣 JS 路线单次调用上限 60 秒，单 req 上限 30 秒。
    const wantTimeout = Number(init.timeoutMs) || 10000;
    const opts = {
      method: String(init.method || "GET").toUpperCase(),
      headers: init.headers || {},
      timeout: Math.max(1000, Math.min(30000, wantTimeout)),
      buffer: 2,
    };
    if (init.body != null) {
      if (init.body instanceof Uint8Array) opts.bodyBase64 = __hgB64Encode(init.body);
      else if (init.body instanceof ArrayBuffer) opts.bodyBase64 = __hgB64Encode(new Uint8Array(init.body));
      else opts.body = String(init.body);
    }
    const resp = await globalThis.req(String(url), opts);
    if (!resp || !resp.code) throw new Error("network request failed: " + String(url).slice(0, 120));
    let bytes;
    if (resp.content instanceof Uint8Array) bytes = resp.content;
    else if (Array.isArray(resp.content)) bytes = new Uint8Array(resp.content);
    else if (typeof resp.content === "string" && resp.content) bytes = __hgB64Decode(resp.content);
    else bytes = new Uint8Array(0);
    const headerMap = {};
    for (const [k, v] of Object.entries(resp.headers || {})) headerMap[String(k).toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
    return {
      status: resp.code,
      headers: { get: (name) => headerMap[String(name).toLowerCase()] ?? null },
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  }
  if (typeof fetch === "function") return fetch(url, init);
  throw new Error("no HTTP transport available");
}

// ---------------------------------------------------------------------------
// 协议层（打包自 ichiwa-hongguo src/，Apache-2.0，见文件头声明）
// ---------------------------------------------------------------------------

const __hgMods = {};

__hgMods["crypto/bytes"] = (() => {
// Pure JS byte, 32-bit/64-bit integer, and gzip helpers (no BigInt or Node APIs).

function concatBytes(...parts) {
  let total = 0;
  for (const p of parts) {
    if (p) total += p.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    if (!p || p.length === 0) continue;
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function utf8Bytes(str) {
  return host.encoding.utf8(str);
}

function fromUtf8(bytes) {
  return host.encoding.fromUtf8(bytes);
}

function hexEncode(bytes) {
  return host.encoding.hex(bytes);
}

function hexDecode(str) {
  return host.encoding.fromHex(str);
}

function base64Encode(bytes) {
  return host.encoding.base64(bytes);
}

function base64Decode(str) {
  return host.encoding.fromBase64(str);
}

function base64UrlEncode(bytes) {
  return base64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str) {
  return host.encoding.fromBase64(str);
}

function md5Bytes(data) {
  return hexDecode(host.crypto.md5(data));
}

function sha256Bytes(data) {
  return hexDecode(host.crypto.sha256(data));
}

function readU32BE(buf, off = 0) {
  return (
    ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0
  );
}

function readU32LE(buf, off = 0) {
  return (
    (buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24)) >>> 0
  );
}

function writeU32BE(buf, off, v) {
  buf[off] = (v >>> 24) & 0xff;
  buf[off + 1] = (v >>> 16) & 0xff;
  buf[off + 2] = (v >>> 8) & 0xff;
  buf[off + 3] = v & 0xff;
}

function writeU32LE(buf, off, v) {
  buf[off] = v & 0xff;
  buf[off + 1] = (v >>> 8) & 0xff;
  buf[off + 2] = (v >>> 16) & 0xff;
  buf[off + 3] = (v >>> 24) & 0xff;
}

function le32(v) {
  const b = new Uint8Array(4);
  writeU32LE(b, 0, v >>> 0);
  return b;
}

function be32(v) {
  const b = new Uint8Array(4);
  writeU32BE(b, 0, v >>> 0);
  return b;
}

// 64-bit unsigned integer represented as [hi, lo] (two uint32 values).
function u64(hi, lo) {
  return [hi >>> 0, lo >>> 0];
}

function readU64LE(buf, off = 0) {
  return [readU32LE(buf, off + 4), readU32LE(buf, off)];
}

function writeU64LE(buf, off, v) {
  writeU32LE(buf, off, v[1]);
  writeU32LE(buf, off + 4, v[0]);
}

function readU64BE(buf, off = 0) {
  return [readU32BE(buf, off), readU32BE(buf, off + 4)];
}

function writeU64BE(buf, off, v) {
  writeU32BE(buf, off, v[0]);
  writeU32BE(buf, off + 4, v[1]);
}

function add64(a, b) {
  const lo = (a[1] + b[1]) >>> 0;
  const carry = lo < a[1] ? 1 : 0;
  const hi = (a[0] + b[0] + carry) >>> 0;
  return [hi, lo];
}

function xor64(a, b) {
  return [(a[0] ^ b[0]) >>> 0, (a[1] ^ b[1]) >>> 0];
}

function and64(a, b) {
  return [(a[0] & b[0]) >>> 0, (a[1] & b[1]) >>> 0];
}

function not64(a) {
  return [(~a[0]) >>> 0, (~a[1]) >>> 0];
}

function ror64(v, n) {
  const k = n & 63;
  if (k === 0) return [v[0], v[1]];
  if (k < 32) {
    return [
      ((v[0] >>> k) | (v[1] << (32 - k))) >>> 0,
      ((v[1] >>> k) | (v[0] << (32 - k))) >>> 0,
    ];
  }
  if (k === 32) return [v[1], v[0]];
  const s = k - 32;
  return [
    ((v[1] >>> s) | (v[0] << (32 - s))) >>> 0,
    ((v[0] >>> s) | (v[1] << (32 - s))) >>> 0,
  ];
}

function rol64(v, n) {
  const k = ((n % 64) + 64) % 64;
  return k === 0 ? [v[0], v[1]] : ror64(v, 64 - k);
}

function shr64(v, n) {
  if (n === 0) return [v[0], v[1]];
  if (n < 32) {
    return [v[0] >>> n, ((v[1] >>> n) | (v[0] << (32 - n))) >>> 0];
  }
  if (n < 64) {
    return [0, v[0] >>> (n - 32)];
  }
  return [0, 0];
}

function fromNumber64(n) {
  const lo = n >>> 0;
  const hi = Math.floor(n / 0x100000000) >>> 0;
  return [hi, lo];
}

// Standard IEEE 802.3 CRC-32 table.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[i] = c;
  }
  return table;
})();

function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = (CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Encode raw bytes as a valid RFC 1952 gzip stream using RFC 1951 DEFLATE stored blocks.
 * Works in any JS runtime without CompressionStream or zlib.
 */
function gzipEncode(input, mtimeSeconds = 0) {
  const data = input instanceof Uint8Array ? input : utf8Bytes(String(input));
  const maxBlock = 0xffff;
  const numBlocks = Math.max(1, Math.ceil(data.length / maxBlock));
  const out = new Uint8Array(10 + data.length + numBlocks * 5 + 8);

  // Gzip header: ID1, ID2, CM=8(deflate), FLG=0, MTIME(4), XFL=0, OS=255
  out[0] = 0x1f;
  out[1] = 0x8b;
  out[2] = 0x08;
  out[3] = 0x00;
  writeU32LE(out, 4, mtimeSeconds >>> 0);
  out[8] = 0x00;
  out[9] = 0xff;

  let pos = 10;
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    const len = Math.min(maxBlock, data.length - offset);
    const nlen = (~len) & 0xffff;
    out[pos++] = isFinal; // BFINAL | BTYPE=00 (stored)
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      out.set(data.subarray(offset, offset + len), pos);
      pos += len;
      offset += len;
    }
  }

  writeU32LE(out, pos, crc32(data));
  writeU32LE(out, pos + 4, data.length >>> 0);
  return out;
}
return { concatBytes, utf8Bytes, fromUtf8, hexEncode, hexDecode, base64Encode, base64Decode, base64UrlEncode, base64UrlDecode, md5Bytes, sha256Bytes, readU32BE, readU32LE, writeU32BE, writeU32LE, le32, be32, u64, readU64LE, writeU64LE, readU64BE, writeU64BE, add64, xor64, and64, not64, ror64, rol64, shr64, fromNumber64, crc32, gzipEncode };
})();

__hgMods["crypto/spade"] = (() => {
// CENC content key derivation from spade_a (ported from openhongguo internal/drm/spade.go).

function bits8(v) {
  let x = v & 0xff;
  let n = 0;
  while (x !== 0) {
    x &= x - 1;
    n++;
  }
  return n;
}

function popcount(v) {
  return (
    bits8(v & 0xff) +
    bits8((v >>> 8) & 0xff) +
    bits8((v >>> 16) & 0xff) +
    bits8((v >>> 24) & 0xff)
  );
}

function hexDigit(c) {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
}

function scramble(buf, v2) {
  if (v2) {
    const last = buf.length - 1;
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const tmp = buf[i];
      buf[i] = buf[i + 1];
      buf[i + 1] = tmp;
      if (i === last - 2) {
        break;
      }
    }
  }
  let prev = 0x55;
  let cur = 0xfa;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    const term = (-(0x15 + popcount(i >>> 0))) & 0xff;
    if ((i & 1) === 0) {
      if (v2) {
        buf[i] = ((cur ^ b) - prev + term) & 0xff;
      } else {
        buf[i] = (term + (cur ^ b)) & 0xff;
      }
      cur = b;
    } else {
      if (v2) {
        buf[i] = ((prev ^ b) - prev + term) & 0xff;
      } else {
        buf[i] = (term + (prev ^ b)) & 0xff;
      }
      prev = b;
    }
  }
}

function deriveContentKey(spadeA) {
  const trimmed = String(spadeA || "").trim();
  if (!trimmed || !/^[A-Za-z0-9+/=]+$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new Error("drm: unrecognized key material");
  }
  let raw;
  try {
    raw = host.encoding.fromBase64(trimmed);
  } catch {
    throw new Error("drm: unrecognized key material");
  }
  if (raw.length < 4) {
    throw new Error("drm: unrecognized key material");
  }
  const marker = raw[0] ^ raw[1] ^ raw[2];
  const prefixLen = marker - 0x30;
  if (prefixLen < 1 || prefixLen > raw.length) {
    throw new Error("drm: unrecognized key material");
  }
  const outLen = raw.length - marker + 0x2f;
  if (outLen < 2 || 1 + outLen > raw.length) {
    throw new Error("drm: unrecognized key material");
  }
  const buf = new Uint8Array(raw.subarray(1, 1 + outLen));

  const tail = raw.length - prefixLen;
  if (tail - 2 < 0 || tail > raw.length) {
    throw new Error("drm: unrecognized key material");
  }
  const b16 = raw[tail - 2];
  const b14 = raw[tail - 1];
  const tag = new Uint8Array(prefixLen);
  for (let i = 0; i < prefixLen; i++) {
    if (i + tail >= raw.length) {
      throw new Error("drm: unrecognized key material");
    }
    tag[i] = b14 ^ b16 ^ raw[i + tail];
  }
  let tagText = "";
  for (let i = 0; i < tag.length; i++) {
    tagText += String.fromCharCode(tag[i]);
  }
  scramble(buf, tagText.startsWith("app_v2") || tagText.startsWith("web_v2"));

  const versionLen = hexDigit(buf[0]);
  if (versionLen < 1 || versionLen >= outLen) {
    throw new Error("drm: unrecognized key material");
  }
  const keyLen = outLen - versionLen;
  let hexKey = "";
  for (let i = 1; i < keyLen; i++) {
    if (hexDigit(buf[i]) < 0) {
      throw new Error("drm: unrecognized key material");
    }
    hexKey += String.fromCharCode(buf[i]);
  }
  if (hexKey === "" || hexKey.length % 2 !== 0) {
    throw new Error("drm: unrecognized key material");
  }
  let version = "";
  for (let i = keyLen; i < outLen; i++) {
    version += String.fromCharCode(buf[i]);
  }
  return { hex: hexKey.toLowerCase(), version };
}
return { deriveContentKey };
})();

__hgMods["protocol/json"] = (() => {
// Safe JSON parsing that preserves 16+ digit integer literals (exceeding JS
// Number.MAX_SAFE_INTEGER = 2^53 - 1) as strings before JSON.parse runs.

/**
 * Rewrite integer literals with 16 or more digits outside JSON string literals
 * into quoted strings so 64-bit numeric IDs do not lose precision in float64.
 */
function quoteLargeIntegers(text) {
  const s = String(text);
  const len = s.length;
  let out = "";
  let lastFlush = 0;
  let i = 0;

  while (i < len) {
    const ch = s.charCodeAt(i);
    if (ch === 34 /* " */) {
      i++;
      while (i < len) {
        const c = s.charCodeAt(i);
        if (c === 92 /* \ */) {
          i += 2;
        } else if (c === 34 /* " */) {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    if (ch === 45 /* - */ || (ch >= 48 && ch <= 57)) {
      const start = i;
      if (ch === 45) i++;
      const digitStart = i;
      while (i < len) {
        const d = s.charCodeAt(i);
        if (d >= 48 && d <= 57) i++;
        else break;
      }
      const digitCount = i - digitStart;
      let isFloat = false;
      if (i < len && s.charCodeAt(i) === 46 /* . */) {
        isFloat = true;
        i++;
        while (i < len) {
          const d = s.charCodeAt(i);
          if (d >= 48 && d <= 57) i++;
          else break;
        }
      }
      if (i < len && (s.charCodeAt(i) === 101 /* e */ || s.charCodeAt(i) === 69 /* E */)) {
        isFloat = true;
        i++;
        if (i < len && (s.charCodeAt(i) === 43 /* + */ || s.charCodeAt(i) === 45 /* - */)) {
          i++;
        }
        while (i < len) {
          const d = s.charCodeAt(i);
          if (d >= 48 && d <= 57) i++;
          else break;
        }
      }
      if (!isFloat && digitCount >= 16 && s.charCodeAt(digitStart) !== 48 /* '0' */) {
        out += s.slice(lastFlush, start) + '"' + s.slice(start, i) + '"';
        lastFlush = i;
      }
      continue;
    }

    i++;
  }

  if (lastFlush === 0) return s;
  return out + s.slice(lastFlush);
}

function parseJSONSafe(text) {
  return JSON.parse(quoteLargeIntegers(text));
}
return { quoteLargeIntegers, parseJSONSafe };
})();

__hgMods["protocol/codes"] = (() => {
// Business error code classification (ported from openhongguo internal/protocol/codes.go & parse.go).
const { parseJSONSafe } = __hgMods["protocol/json"];

const ErrorKind = Object.freeze({
  Unknown: "unknown",
  Auth: "auth",
  RateLimited: "rate_limited",
  ContentGone: "content_gone",
  Param: "param",
  Challenge: "challenge",
  ClientRejected: "client_rejected",
  DeviceRejected: "device_rejected",
  EndOfList: "end_of_list",
});

const CODE_NAMES = {
  0: "SUCCESS",
  100: "FAST_REJECT",
  101: "ALL_CONTENT_SHOWN",
  110: "ILLEGAL_ACCESS",
  111: "HIT_VERIFY_CODE",
  112: "APP_REJECT",
  4000: "PARAM_INVALID",
  4001: "USER_NOT_LOGIN",
  7001: "MAKE_ORDER_NO_ERROR",
  100103: "PARAM_INVALID",
  101009: "USER_NO_PERMISSION",
  101101: "REQ_ID_GET_ERROR",
  101102: "OUT_OF_MAX_LIMIT_ERROR",
  101103: "DIRECTORY_GET_ERROR",
  101104: "BOOK_NOT_EXIST_ERROR",
  101105: "BOOKSHELF_ADD_ERROR",
  101106: "BOOKSHELF_CHECK_ERROR",
  101107: "BOOKSHELF_DELETE_ERROR",
  101108: "USER_NOT_LOGIN",
  101109: "BOOK_REMOVE",
  101110: "READ_HISTORY_UPLOAD_ERROR",
  101111: "READ_HISTORY_DELETE_ERROR",
  101112: "READ_HISTORY_GET_ERROR",
  101113: "CHAPTER_INFO_GET_ERROR",
  101114: "PACK_SERVICE_ERROR",
  101115: "PERMISSION_NOT_SATISFIED",
  101116: "SERVICE_ERROR",
  101117: "ERR_ARTICLE_SERVICE_ERROR",
  101118: "BOOKSHELF_ADD_TOO_MUCH",
  101119: "BOOKSHELF_GET_ERROR",
  101120: "BOOKLIST_NAME_DUPLICATE",
  101121: "BOOK_FULLLY_REMOVE",
  101122: "SHARE_CODE_NOT_VALID",
  101123: "NOT_AUTHORIZED",
  101124: "SSTIMOR_EMPTY_ERROR",
  101130: "BOOKSHELF_TOPPING_DATA_EXPIRE",
  101131: "TRANSFER_LINE_POSITION_ERROR",
  101132: "PANIC",
  101133: "ITEM_UNLOCK_SET_ERROR",
  101134: "BOOKSHELF_ASTERISK_ERROR",
  101135: "SMART_PLAYER_SERVICE_ERROR",
  101136: "PLAY_URL_OUTTIME",
  101137: "CONTENT_VERIFYING",
  101138: "TOO_MANY_STREAM_TASK",
  101139: "NO_THIS_TONE",
  101140: "QUERY_CHAPTER_LOCK_ERROR",
  101141: "VIDEO_NO_PERMISSION",
  101142: "USER_INPUT_INVALID",
  101143: "FREQUENCY_BLOCK",
  101144: "HIT_SHARK_RULE",
  101145: "BOOK_NOT_EXIST_OVERSEA",
  101146: "ABASE_READ_FAIL",
  101147: "ABASE_WRITE_FAIL",
  101148: "UPLOAD_EMPTY_FILE",
  101149: "PARSE_FILE_ERROR",
};

const CONTENT_GONE_CODES = new Set([
  101101, 101102, 101103, 101104, 101105, 101106, 101107, 101109, 101110, 101111, 101112,
  101113, 101114, 101115, 101116, 101117, 101118, 101119, 101120, 101121, 101122, 101124,
  101130, 101131, 101132, 101133, 101134, 101135, 101136, 101137, 101138, 101139, 101140,
  101141, 101145, 101146, 101147, 101148, 101149,
]);

function codeName(code) {
  return CODE_NAMES[code] || "";
}

function classifyCode(code, message = "") {
  if (code === 0) return ErrorKind.Unknown;
  if (code === 101) return ErrorKind.EndOfList;
  if (code === 100 || code === 101143 || code === 101144 || code === 1000003) {
    return ErrorKind.RateLimited;
  }
  if (code === 101108 || code === 101123 || code === 4001 || code === 101009) {
    return ErrorKind.Auth;
  }
  if (code === 100103 || code === 4000 || code === 101142 || code === 110) {
    return ErrorKind.Param;
  }
  if (code === 111) return ErrorKind.Challenge;
  if (code === 112) return ErrorKind.ClientRejected;
  if (CONTENT_GONE_CODES.has(code) || (code >= 101000 && code < 101200)) {
    return ErrorKind.ContentGone;
  }
  const trimmed = String(message || "").trim().toLowerCase();
  if (!trimmed || trimmed === "success") return ErrorKind.Unknown;
  for (const kw of ["登录", "login", "sign in"]) {
    if (trimmed.includes(kw)) return ErrorKind.Auth;
  }
  for (const kw of ["频繁", "限流", "too many", "frequent", "rate limit"]) {
    if (trimmed.includes(kw)) return ErrorKind.RateLimited;
  }
  for (const kw of ["下架", "不存在", "已删除", "removed", "not exist", "unavailable"]) {
    if (trimmed.includes(kw)) return ErrorKind.ContentGone;
  }
  return ErrorKind.Unknown;
}

function banWindow(message) {
  const s = String(message || "").trim();
  if (!s.startsWith("{")) return null;
  try {
    const parsed = parseJSONSafe(s);
    const minWait = Number(parsed.minBanTime) || 0;
    const maxWait = Number(parsed.maxBanTime) || 0;
    if (minWait <= 0 && maxWait <= 0) return null;
    return { minWaitSec: minWait, maxWaitSec: maxWait };
  } catch {
    return null;
  }
}

function businessCode(obj) {
  if (!obj || typeof obj !== "object" || !("code" in obj) || obj.code === undefined) {
    return null;
  }
  const code = obj.code === null ? "" : String(obj.code).trim();
  const message = typeof obj.message === "string" ? obj.message : "";
  return { code, message };
}

function authCode(code, message = "") {
  if (code === "auth_required" || code === "401" || code === "403") return true;
  const n = Number(code);
  if (Number.isInteger(n) && (n === 401 || n === 403)) return true;
  const lower = String(message || "").toLowerCase();
  return (
    String(message || "").includes("登录") ||
    lower.includes("login required") ||
    lower.includes("authentication required")
  );
}

function baseStatus(obj) {
  const status = obj?.BaseResp?.StatusCode;
  if (status === undefined || status === null) return 0;
  const n = Number(status);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function deviceRejected(status) {
  return status === 263175 || status === 263176;
}
return { ErrorKind, codeName, classifyCode, banWindow, businessCode, authCode, baseStatus, deviceRejected };
})();

__hgMods["errors"] = (() => {
// Internal SDK errors and mapping to Ichiwa plugin host.error() codes
// (ported from openhongguo sdk/errors.go; protocol: plugin-design.md §10).
const { ErrorKind, banWindow } = __hgMods["protocol/codes"];

const ErrCode = Object.freeze({
  InvalidOptions: "invalid_options",
  AuthRequired: "auth_required",
  DRMProtected: "drm_protected",
  NotProtected: "not_protected",
  AnonymousLimited: "anonymous_limited",
  RateLimited: "rate_limited",
  Transport: "transport",
  SignatureRejected: "signature_rejected",
  ContentUnavailable: "content_unavailable",
  ParamInvalid: "param_invalid",
  ChallengeRequired: "challenge_required",
  DeviceRejected: "device_rejected",
  EndOfList: "end_of_list",
  APIError: "api_error",
  CodeError: "code_error",
});

class HongguoError extends Error {
  constructor(kind, message, extra = {}) {
    super(message || kind);
    this.name = "HongguoError";
    this.kind = kind;
    this.httpStatus = extra.httpStatus || 0;
    this.bizCode = extra.bizCode || 0;
    this.bizName = extra.bizName || "";
    this.bizKind = extra.bizKind || "";
    this.bizMessage = extra.bizMessage || "";
    this.retryAfter = extra.retryAfter || 0;
    this.invalidId = !!extra.invalidId;
  }
}

function isErr(err, kind) {
  if (!err) return false;
  if (err instanceof HongguoError) {
    if (err.kind === kind) return true;
    if (err.kind === ErrCode.APIError) {
      if (kind === ErrCode.RateLimited) return err.httpStatus === 429;
      if (kind === ErrCode.AuthRequired) return err.httpStatus === 401 || err.httpStatus === 403;
    }
    if (err.kind === ErrCode.CodeError) {
      if (kind === ErrCode.AuthRequired) return err.bizKind === ErrorKind.Auth;
      if (kind === ErrCode.RateLimited) return err.bizKind === ErrorKind.RateLimited;
      if (kind === ErrCode.ContentUnavailable) return err.bizKind === ErrorKind.ContentGone;
      if (kind === ErrCode.ParamInvalid) return err.bizKind === ErrorKind.Param;
      if (kind === ErrCode.ChallengeRequired) return err.bizKind === ErrorKind.Challenge;
      if (kind === ErrCode.DeviceRejected) return err.bizKind === ErrorKind.DeviceRejected;
      if (kind === ErrCode.EndOfList) return err.bizKind === ErrorKind.EndOfList;
    }
  }
  return false;
}

function isRetryable(err) {
  if (!err) return false;
  if (isErr(err, ErrCode.RateLimited) || isErr(err, ErrCode.Transport)) return true;
  if (err instanceof HongguoError && err.kind === ErrCode.APIError) {
    return err.httpStatus === 0 || err.httpStatus >= 500;
  }
  return false;
}

function retryAfterSeconds(err, fallbackSec) {
  if (err instanceof HongguoError && err.bizMessage) {
    const bw = banWindow(err.bizMessage);
    if (bw) {
      if (bw.maxWaitSec > bw.minWaitSec && bw.minWaitSec > 0) {
        return bw.minWaitSec + (bw.maxWaitSec - bw.minWaitSec) / 2;
      }
      return bw.maxWaitSec;
    }
  }
  if (err instanceof HongguoError && err.retryAfter > 0) {
    return err.retryAfter;
  }
  return fallbackSec;
}

function logInternalError(err, context) {
  const parts = [];
  if (context) parts.push(`op=${context}`);
  if (err instanceof HongguoError) {
    parts.push(`kind=${err.kind}`);
    if (err.httpStatus) parts.push(`http=${err.httpStatus}`);
    if (err.bizCode) parts.push(`bizCode=${err.bizCode}`);
    if (err.bizName) parts.push(`bizName=${err.bizName}`);
    if (err.bizKind) parts.push(`bizKind=${err.bizKind}`);
    if (err.bizMessage) parts.push(`bizMsg=${err.bizMessage}`);
  }
  if (err?.message) parts.push(`msg=${err.message}`);
  console.log(`[hongguo] error: ${parts.join(" ") || String(err)}`);
}

const NOT_FOUND_MESSAGES = {
  media: "找不到这部剧",
  play: "找不到这一集",
  danmaku: "找不到这一集",
  collection: "找不到这个页面",
};

function toHostError(err, context = "") {
  if (
    err &&
    typeof err.code === "string" &&
    ["unavailable", "rateLimited", "notFound", "network", "plugin"].includes(err.code)
  ) {
    return err;
  }
  logInternalError(err, context);

  if (isErr(err, ErrCode.AuthRequired)) {
    return host.error("unavailable", "该内容需要登录才能观看");
  }
  if (isErr(err, ErrCode.AnonymousLimited)) {
    return host.error("unavailable", "服务端暂时限制了匿名访问，请稍后再试", { retryAfter: 30 });
  }
  if (isErr(err, ErrCode.RateLimited)) {
    const wait = Math.ceil(retryAfterSeconds(err, 30));
    return host.error("rateLimited", "请求太频繁，请稍后再试", { retryAfter: Math.max(wait, 1) });
  }
  if (isErr(err, ErrCode.ChallengeRequired)) {
    return host.error("rateLimited", "触发平台验证，请稍后再试", { retryAfter: 60 });
  }
  // notFound only on evidence that the ID itself does not exist: an ID that
  // is not a Hongguo ID at all, or BOOK_NOT_EXIST_ERROR (101104) on a media
  // lookup. The server answers most unknown IDs with the broad 101000, which
  // also covers takedowns and temporary failures, so that stays unavailable.
  if (isErr(err, ErrCode.InvalidOptions) && err.invalidId && NOT_FOUND_MESSAGES[context]) {
    return host.error("notFound", NOT_FOUND_MESSAGES[context]);
  }
  if (isErr(err, ErrCode.ContentUnavailable)) {
    const bizCode = err instanceof HongguoError ? err.bizCode : 0;
    if (context === "media" && bizCode === 101104) {
      return host.error("notFound", "这部剧不存在或已下架");
    }
    return host.error("unavailable", "该内容已下架或暂不可用");
  }
  if (isErr(err, ErrCode.Transport)) {
    return host.error("network", "网络连接失败，请检查网络后重试");
  }
  return host.error("plugin", "红果片源暂时出错，请稍后重试");
}
return { ErrCode, HongguoError, isErr, isRetryable, retryAfterSeconds, toHostError };
})();

__hgMods["protocol/app"] = (() => {
// Application constants and device defaults (ported from openhongguo internal/protocol/app.go, device.go & sdk/model/device.go).

const PACKAGE = "com.phoenix.read";
const VERSION_NAME = "7.3.9.32";
const VERSION_CODE = "73932";
const AID = "8662";
const APP_NAME = "novelread";
const DEVICE_PLATFORM = "android";

const PLAYBACK_VERSION_CODE = 74332;
const PLAYBACK_VERSION_NAME = "7.4.3.32";

const API_HOST = "api5-normal-sinfonlinea.fqnovel.com";
const REGISTER_HOST = "log5-applog-lq.fqnovel.com";
const DISTRIBUTION_HOST = API_HOST;
// 旧播放接口的主机：官方客户端 2026-12-02 抓包实测把 legacy 取址打到
// reading.snssdk.com（Sxuan-Coder/openhongguo 5ed2f78，Apache-2.0），
// 与 API 主机不同，故 legacy 通道单独给一个 origin。
const LEGACY_HOST = "reading.snssdk.com";

const DEFAULT_API_ORIGIN = `https://${API_HOST}`;
const DEFAULT_REGISTER_ORIGIN = `https://${REGISTER_HOST}`;
const DEFAULT_DISTRIBUTION_ORIGIN = `https://${DISTRIBUTION_HOST}`;
const DEFAULT_LEGACY_ORIGIN = `https://${LEGACY_HOST}`;

const PATH_DISCOVER = "/reading/bookapi/bookmall/tab/v";
const PATH_CELL_CHANGE = "/reading/bookapi/bookmall/cell/change/v";
const PATH_SEARCH = "/reading/bookapi/search/tab/v";
const PATH_SERIES = "/novel/player/video_detail/v1/";
const PATH_SERIES_BATCH = "/novel/player/multi_video_detail/player/v1";
const PATH_SERIES_MULTI = "/novel/player/multi_video_detail/v1";
const PATH_PLAYBACK = "/novel/player/video_model/v1/";
const PATH_PLAYBACK_V5 = "/novel/player/multi_video_model/player/v1";
// 旧版播放签名档（SDK v04.06.04）的取址路径：服务端翻档时回退用（见 sign/const.js 的 PLAYBACK_PROFILES）。
const PATH_PLAYBACK_V5_LEGACY = "/novel/player/multi_video_model/v1/";
// preload 取址通道：V5 签名 + dr_scene:"preload" 的请求体；服务端按通道轮换
// 放行时，这条与 player 路径是两条独立的腿（2026-12-03 实测两路均可取流）。
const PATH_PLAYBACK_PRELOAD = "/novel/player/multi_video_model/preload/v1";
// video_tab 第三取址通道（移植自 Sxuan-Coder/openhongguo fork 的 PR#16，Apache-2.0）：
// V5 主路径回空模型时，这条无请求体 GET 通道仍可能返回完整模型。
const PATH_VIDEO_TAB = "/reading/bookapi/video_tab/multi_video_model/v1/";
const VIDEO_TAB_UA = "com.phoenix.read/73932 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";
const PATH_ALBUM = "/novel/player/album_detail/v1/";
const PATH_SUGGEST = "/reading/bookapi/search/suggest/v1/";
const PATH_CUE = "/reading/bookapi/search/cue/v1/";
const PATH_PLAN = "/reading/bookapi/plan/v1/";
const PATH_RANK_CELLS = "/reading/bookapi/bookmall/cell/change/v1/";
const PATH_SUBSCRIBE_LIST = "/reading/user/subscribe/list/v1/";
const PATH_PROFILE = "/reading/user/profile/get/v1/";
const PATH_USER_WORKS = (userID) => `/novel/commentapi/user/profile/${userID}/v1`;
const PATH_DANMAKU = (episodeID) => `/novel/commentapi/comment/list/${episodeID}/v1/`;
const PATH_SHORT_FILTER = "/reading/distribution/category/landpage/v1/";
const PATH_REGISTER = "/service/2/device_register/";

const SHORT_RANK_CELL = "7470092475068071998";
const SHORT_RANK_ACTORS = "ranklist_celebrity";
const PLAN_FROM_SERIES_SEASONS = "single_col_same_ip_series";
const SHOW_TYPE_DETAIL_RELATED_VIDEO = 160;
const SHOW_TYPE_SERIES_SEASONS = 547;

const SEARCH_TAB_SHORT_PLAY = "11";
const SEARCH_TAB_SERIES_VIDEO = "29";
const SEARCH_TAB_PUGC_VIDEO = "30";
const SEARCH_TAB_DISCUSSION = "31";
const SEARCH_TAB_COMMON = "1";
const SEARCH_TAB_HG_USER = "27";
const SEARCH_TAB_VOICE = "2";
const SEARCH_SOURCE_HOME = "1";
const SEARCH_TAB_NAME = "feed";

const DANMAKU_PAGE_SIZE = 90;
const DANMAKU_FALLBACK_DURATION = 60 * 60 * 1000;

const DEFAULT_DEVICE = Object.freeze({
  brand: "Xiaomi",
  model: "23127PN0CC",
  os_version: "14",
  os_api: 34,
  build: "UKQ1.230804.001",
  resolution: "1200*2670",
  dpi: 460,
  pad: false,
  channel: "xiaomi_8662_64",
});

function deviceOrDefault(d) {
  const src = d || {};
  return {
    brand: src.brand || DEFAULT_DEVICE.brand,
    model: src.model || DEFAULT_DEVICE.model,
    os_version: src.os_version || DEFAULT_DEVICE.os_version,
    os_api: src.os_api || DEFAULT_DEVICE.os_api,
    build: src.build || DEFAULT_DEVICE.build,
    resolution: src.resolution || DEFAULT_DEVICE.resolution,
    dpi: src.dpi || DEFAULT_DEVICE.dpi,
    pad: Boolean(src.pad),
    channel: src.channel || DEFAULT_DEVICE.channel,
  };
}

function userAgent(device) {
  const d = deviceOrDefault(device);
  return `${PACKAGE}/${VERSION_CODE} (Linux; U; Android ${d.os_version}; zh_CN; ${d.model}; Build/${d.build}; Cronet/TTNetVersion:8d40f833 2026-03-03 QuicVersion:21ac1950 2025-11-18)`;
}

function playbackUserAgent(device) {
  const d = deviceOrDefault(device);
  return `${PACKAGE}/${PLAYBACK_VERSION_CODE} (Linux; U; Android ${d.os_version}; zh_CN; ${d.model}; Build/${d.build}; Cronet/TTNetVersion:8d40f833 2026-03-03 QuicVersion:21ac1950 2025-11-18)`;
}

const CREDENTIAL_HEADER_NAMES = ["authorization", "x-tt-token", "openid"];
return { PACKAGE, VERSION_NAME, VERSION_CODE, AID, APP_NAME, DEVICE_PLATFORM, PLAYBACK_VERSION_CODE, PLAYBACK_VERSION_NAME, API_HOST, REGISTER_HOST, DISTRIBUTION_HOST, LEGACY_HOST, DEFAULT_API_ORIGIN, DEFAULT_REGISTER_ORIGIN, DEFAULT_DISTRIBUTION_ORIGIN, DEFAULT_LEGACY_ORIGIN, PATH_DISCOVER, PATH_CELL_CHANGE, PATH_SEARCH, PATH_SERIES, PATH_SERIES_BATCH, PATH_SERIES_MULTI, PATH_PLAYBACK, PATH_PLAYBACK_V5, PATH_PLAYBACK_V5_LEGACY, PATH_PLAYBACK_PRELOAD, PATH_VIDEO_TAB, VIDEO_TAB_UA, PATH_ALBUM, PATH_SUGGEST, PATH_CUE, PATH_PLAN, PATH_RANK_CELLS, PATH_SUBSCRIBE_LIST, PATH_PROFILE, PATH_USER_WORKS, PATH_DANMAKU, PATH_SHORT_FILTER, PATH_REGISTER, SHORT_RANK_CELL, SHORT_RANK_ACTORS, PLAN_FROM_SERIES_SEASONS, SHOW_TYPE_DETAIL_RELATED_VIDEO, SHOW_TYPE_SERIES_SEASONS, SEARCH_TAB_SHORT_PLAY, SEARCH_TAB_SERIES_VIDEO, SEARCH_TAB_PUGC_VIDEO, SEARCH_TAB_DISCUSSION, SEARCH_TAB_COMMON, SEARCH_TAB_HG_USER, SEARCH_TAB_VOICE, SEARCH_SOURCE_HOME, SEARCH_TAB_NAME, DANMAKU_PAGE_SIZE, DANMAKU_FALLBACK_DURATION, DEFAULT_DEVICE, deviceOrDefault, userAgent, playbackUserAgent, CREDENTIAL_HEADER_NAMES };
})();

__hgMods["protocol/channel"] = (() => {
// Channel and search tab resolution (ported from openhongguo internal/protocol/channel.go).
const { SEARCH_TAB_COMMON, SEARCH_TAB_DISCUSSION, SEARCH_TAB_HG_USER, SEARCH_TAB_PUGC_VIDEO, SEARCH_TAB_SERIES_VIDEO, SEARCH_TAB_SHORT_PLAY, SEARCH_TAB_VOICE } = __hgMods["protocol/app"];

const DISCOVER_CHANNELS = {
  "": { name: "推荐", requestTab: "16", responseTab: 16, bottomTab: "7" },
  推荐: { name: "推荐", requestTab: "16", responseTab: 16, bottomTab: "7" },
  recommend: { name: "推荐", requestTab: "16", responseTab: 16, bottomTab: "7" },
  漫剧: { name: "漫剧", requestTab: "36", responseTab: 36, bottomTab: "7" },
  motion: { name: "漫剧", requestTab: "36", responseTab: 36, bottomTab: "7" },
  comic: { name: "漫剧", requestTab: "36", responseTab: 36, bottomTab: "7" },
  真人剧: { name: "真人剧", requestTab: "39", responseTab: 39, bottomTab: "7" },
  live: { name: "真人剧", requestTab: "39", responseTab: 39, bottomTab: "7" },
  找剧: { name: "找剧", requestTab: "8", responseTab: 8, bottomTab: "0" },
  首页真人剧: { name: "首页真人剧", requestTab: "38", responseTab: 38, bottomTab: "0" },
  首页漫剧: { name: "首页漫剧", requestTab: "32", responseTab: 32, bottomTab: "0" },
  电影: { name: "电影", requestTab: "14", responseTab: 14, bottomTab: "0" },
  听书: { name: "听书", requestTab: "5", responseTab: 5, bottomTab: "0" },
  小说: { name: "小说", requestTab: "2", responseTab: 2, bottomTab: "0" },
  社区: { name: "社区", requestTab: "33", responseTab: 33, bottomTab: "10" },
  漫画: { name: "漫画", requestTab: "9", responseTab: 9, bottomTab: "0" },
  大视听: { name: "大视听", requestTab: "19", responseTab: 19, bottomTab: "0" },
  经典: { name: "经典", requestTab: "11", responseTab: 11, bottomTab: "0" },
  知识: { name: "知识", requestTab: "12", responseTab: 12, bottomTab: "0" },
};

function resolveDiscoverChannel(name = "") {
  const key = String(name || "").trim();
  const ch = DISCOVER_CHANNELS[key];
  if (!ch) {
    throw new Error(`unknown discover channel ${JSON.stringify(name)}`);
  }
  return { ...ch };
}

const SEARCH_TABS = {
  "": SEARCH_TAB_SHORT_PLAY,
  短剧: SEARCH_TAB_SHORT_PLAY,
  short: SEARCH_TAB_SHORT_PLAY,
  综合: SEARCH_TAB_SHORT_PLAY,
  剧集: SEARCH_TAB_SERIES_VIDEO,
  视频: SEARCH_TAB_PUGC_VIDEO,
  讨论: SEARCH_TAB_DISCUSSION,
  小说: SEARCH_TAB_COMMON,
  用户: SEARCH_TAB_HG_USER,
  听书: SEARCH_TAB_VOICE,
};

function resolveSearchTab(name = "") {
  const key = String(name || "").trim();
  const tab = SEARCH_TABS[key];
  if (!tab) {
    throw new Error(`unknown search tab ${JSON.stringify(name)}`);
  }
  return tab;
}

function searchOffset(cursor = "") {
  const s = String(cursor || "").trim();
  if (!s) return 0;
  if (!/^\d+$/.test(s)) {
    throw new Error("search cursor is not verified");
  }
  return Number.parseInt(s, 10);
}
return { resolveDiscoverChannel, resolveSearchTab, searchOffset };
})();

__hgMods["protocol/cursor"] = (() => {
// Opaque pagination cursor encoders/decoders (ported from openhongguo internal/protocol/cursor.go & danmaku.go).
const { base64UrlDecode, base64UrlEncode, fromUtf8, utf8Bytes } = __hgMods["crypto/bytes"];

function isDigits(s) {
  return typeof s === "string" && s.length > 0 && s.length <= 25 && /^[0-9]+$/.test(s);
}

function validDate(s) {
  if (typeof s !== "string" || s.length !== 8 || !/^[0-9]{8}$/.test(s)) {
    return false;
  }
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function encodeFeedCursor(next) {
  const offset = Number.parseInt(String(next.offset || ""), 10);
  if (
    !Number.isInteger(offset) ||
    offset <= 0 ||
    !next.cellId ||
    !next.sessionId ||
    !next.tabType ||
    !next.showType
  ) {
    throw new Error("discover cursor is not verified");
  }
  const obj = {
    cell: next.cellId,
    session: next.sessionId,
  };
  if (next.clientTemplate) {
    obj.template = next.clientTemplate;
  }
  obj.show = next.showType;
  obj.tab = next.tabType;
  obj.offset = offset;
  return "d1." + base64UrlEncode(utf8Bytes(JSON.stringify(obj)));
}

function decodeFeedCursor(token) {
  if (typeof token !== "string" || !token.startsWith("d1.") || token.length <= 3) {
    throw new Error("discover cursor is not verified");
  }
  let cur;
  try {
    cur = JSON.parse(fromUtf8(base64UrlDecode(token.slice(3))));
  } catch {
    throw new Error("discover cursor is not verified");
  }
  if (
    !cur ||
    !Number.isInteger(cur.offset) ||
    cur.offset <= 0 ||
    !isDigits(cur.cell) ||
    !isDigits(cur.tab) ||
    !isDigits(cur.show) ||
    !cur.session ||
    /[\r\n]/.test(cur.session)
  ) {
    throw new Error("discover cursor is not verified");
  }
  return {
    cellId: cur.cell,
    sessionId: cur.session,
    clientTemplate: cur.template || "",
    showType: cur.show,
    tabType: cur.tab,
    offset: String(cur.offset),
  };
}

function encodeShortCursor(c) {
  const obj = { o: c.offset || 0 };
  if (c.seen && c.seen.length > 0) obj.s = c.seen;
  if (c.session) obj.x = c.session;
  if (c.selections && Object.keys(c.selections).length > 0) {
    const sorted = {};
    for (const k of Object.keys(c.selections).sort()) {
      sorted[k] = c.selections[k];
    }
    obj.q = sorted;
  }
  if (c.content) obj.c = c.content;
  if (c.board) obj.b = c.board;
  if (c.date) obj.d = c.date;
  if (c.seenKey) obj.k = c.seenKey;
  return "s1." + base64UrlEncode(utf8Bytes(JSON.stringify(obj)));
}

function decodeShortCursor(token) {
  if (!token) {
    return {
      offset: 0,
      seen: [],
      seenKey: "",
      session: "",
      selections: null,
      content: "",
      board: "",
      date: "",
    };
  }
  if (typeof token !== "string" || !token.startsWith("s1.")) {
    throw new Error("short-drama cursor is not valid");
  }
  let c;
  try {
    c = JSON.parse(fromUtf8(base64UrlDecode(token.slice(3))));
  } catch {
    throw new Error("short-drama cursor is not valid");
  }
  if (
    !c ||
    typeof c.o !== "number" ||
    c.o < 0 ||
    (c.x && /[\r\n]/.test(c.x)) ||
    (c.d && !validDate(c.d)) ||
    (c.k !== undefined && (typeof c.k !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(c.k)))
  ) {
    throw new Error("short-drama cursor is not valid");
  }
  const seen = Array.isArray(c.s) ? c.s : [];
  for (const id of seen) {
    if (!isDigits(id)) {
      throw new Error("short-drama cursor is not valid");
    }
  }
  return {
    offset: Math.trunc(c.o),
    seen,
    seenKey: c.k || "",
    session: c.x || "",
    selections: c.q || null,
    content: c.c || "",
    board: c.b || "",
    date: c.d || "",
  };
}

function encodeWorksCursor(c) {
  const obj = { u: c.userId, n: c.next };
  if (c.tab) obj.w = { t: c.tab.tab, s: c.tab.sub };
  return "w1." + base64UrlEncode(utf8Bytes(JSON.stringify(obj)));
}

function decodeWorksCursor(token) {
  if (!token) {
    return { userId: "", next: "", tab: null };
  }
  if (typeof token !== "string" || !token.startsWith("w1.")) {
    throw new Error("works cursor is not valid");
  }
  let c;
  try {
    c = JSON.parse(fromUtf8(base64UrlDecode(token.slice(3))));
  } catch {
    throw new Error("works cursor is not valid");
  }
  if (!c || !isDigits(c.u) || !c.n) {
    throw new Error("works cursor is not valid");
  }
  return {
    userId: c.u,
    next: c.n,
    tab: c.w ? { tab: c.w.t, sub: c.w.s } : null,
  };
}

function encodeDanmakuCursor(c) {
  const obj = { e: c.episodeId, d: c.duration, t: c.start };
  if (c.next) obj.n = c.next;
  return "m1." + base64UrlEncode(utf8Bytes(JSON.stringify(obj)));
}

function decodeDanmakuCursor(token) {
  if (!token) {
    return { episodeId: "", duration: 0, start: 0, next: "" };
  }
  if (typeof token !== "string" || !token.startsWith("m1.")) {
    throw new Error("danmaku cursor is not valid");
  }
  let c;
  try {
    c = JSON.parse(fromUtf8(base64UrlDecode(token.slice(3))));
  } catch {
    throw new Error("danmaku cursor is not valid");
  }
  if (!c || !isDigits(c.e) || !(c.t > 0) || !(c.d > 0)) {
    throw new Error("danmaku cursor is not valid");
  }
  return {
    episodeId: c.e,
    duration: Math.trunc(c.d),
    start: Math.trunc(c.t),
    next: c.n || "",
  };
}
return { isDigits, validDate, encodeFeedCursor, decodeFeedCursor, encodeShortCursor, decodeShortCursor, encodeWorksCursor, decodeWorksCursor, encodeDanmakuCursor, decodeDanmakuCursor };
})();

__hgMods["crypto/sha512"] = (() => {
// Pure JS FIPS 180-4 SHA-512 using 32-bit word pairs (no BigInt required).
const { add64, readU64BE, ror64, shr64, writeU64BE, xor64 } = __hgMods["crypto/bytes"];

// Initial hash values H0..H7 (first 64 bits of fractional parts of square roots of first 8 primes).
const IV = [
  [0x6a09e667, 0xf3bcc908], [0xbb67ae85, 0x84caa73b],
  [0x3c6ef372, 0xfe94f82b], [0xa54ff53a, 0x5f1d36f1],
  [0x510e527f, 0xade682d1], [0x9b05688c, 0x2b3e6c1f],
  [0x1f83d9ab, 0xfb41bd6b], [0x5be0cd19, 0x137e2179],
];

// Round constants K0..K79 (first 64 bits of fractional parts of cube roots of first 80 primes).
const K = [
  [0x428a2f98, 0xd728ae22], [0x71374491, 0x23ef65cd], [0xb5c0fbcf, 0xec4d3b2f], [0xe9b5dba5, 0x8189dbbc],
  [0x3956c25b, 0xf348b538], [0x59f111f1, 0xb605d019], [0x923f82a4, 0xaf194f9b], [0xab1c5ed5, 0xda6d8118],
  [0xd807aa98, 0xa3030242], [0x12835b01, 0x45706fbe], [0x243185be, 0x4ee4b28c], [0x550c7dc3, 0xd5ffb4e2],
  [0x72be5d74, 0xf27b896f], [0x80deb1fe, 0x3b1696b1], [0x9bdc06a7, 0x25c71235], [0xc19bf174, 0xcf692694],
  [0xe49b69c1, 0x9ef14ad2], [0xefbe4786, 0x384f25e3], [0x0fc19dc6, 0x8b8cd5b5], [0x240ca1cc, 0x77ac9c65],
  [0x2de92c6f, 0x592b0275], [0x4a7484aa, 0x6ea6e483], [0x5cb0a9dc, 0xbd41fbd4], [0x76f988da, 0x831153b5],
  [0x983e5152, 0xee66dfab], [0xa831c66d, 0x2db43210], [0xb00327c8, 0x98fb213f], [0xbf597fc7, 0xbeef0ee4],
  [0xc6e00bf3, 0x3da88fc2], [0xd5a79147, 0x930aa725], [0x06ca6351, 0xe003826f], [0x14292967, 0x0a0e6e70],
  [0x27b70a85, 0x46d22ffc], [0x2e1b2138, 0x5c26c926], [0x4d2c6dfc, 0x5ac42aed], [0x53380d13, 0x9d95b3df],
  [0x650a7354, 0x8baf63de], [0x766a0abb, 0x3c77b2a8], [0x81c2c92e, 0x47edaee6], [0x92722c85, 0x1482353b],
  [0xa2bfe8a1, 0x4cf10364], [0xa81a664b, 0xbc423001], [0xc24b8b70, 0xd0f89791], [0xc76c51a3, 0x0654be30],
  [0xd192e819, 0xd6ef5218], [0xd6990624, 0x5565a910], [0xf40e3585, 0x5771202a], [0x106aa070, 0x32bbd1b8],
  [0x19a4c116, 0xb8d2d0c8], [0x1e376c08, 0x5141ab53], [0x2748774c, 0xdf8eeb99], [0x34b0bcb5, 0xe19b48a8],
  [0x391c0cb3, 0xc5c95a63], [0x4ed8aa4a, 0xe3418acb], [0x5b9cca4f, 0x7763e373], [0x682e6ff3, 0xd6b2b8a3],
  [0x748f82ee, 0x5defb2fc], [0x78a5636f, 0x43172f60], [0x84c87814, 0xa1f0ab72], [0x8cc70208, 0x1a6439ec],
  [0x90befffa, 0x23631e28], [0xa4506ceb, 0xde82bde9], [0xbef9a3f7, 0xb2c67915], [0xc67178f2, 0xe372532b],
  [0xca273ece, 0xea26619c], [0xd186b8c7, 0x21c0c207], [0xeada7dd6, 0xcde0eb1e], [0xf57d4f7f, 0xee6ed178],
  [0x06f067aa, 0x72176fba], [0x0a637dc5, 0xa2c898a6], [0x113f9804, 0xbef90dae], [0x1b710b35, 0x131c471b],
  [0x28db77f5, 0x23047d84], [0x32caab7b, 0x40c72493], [0x3c9ebe0a, 0x15c9bebc], [0x431d67c4, 0x9c100d4c],
  [0x4cc5d4be, 0xcb3e42b6], [0x597f299c, 0xfc657e2a], [0x5fcb6fab, 0x3ad6faec], [0x6c44198c, 0x4a475817],
];

function ch64(x, y, z) {
  return [
    ((x[0] & y[0]) ^ (~x[0] & z[0])) >>> 0,
    ((x[1] & y[1]) ^ (~x[1] & z[1])) >>> 0,
  ];
}

function maj64(x, y, z) {
  return [
    ((x[0] & y[0]) ^ (x[0] & z[0]) ^ (y[0] & z[0])) >>> 0,
    ((x[1] & y[1]) ^ (x[1] & z[1]) ^ (y[1] & z[1])) >>> 0,
  ];
}

function sigma0(x) {
  return xor64(xor64(ror64(x, 28), ror64(x, 34)), ror64(x, 39));
}

function sigma1(x) {
  return xor64(xor64(ror64(x, 14), ror64(x, 18)), ror64(x, 41));
}

function gamma0(x) {
  return xor64(xor64(ror64(x, 1), ror64(x, 8)), shr64(x, 7));
}

function gamma1(x) {
  return xor64(xor64(ror64(x, 19), ror64(x, 61)), shr64(x, 6));
}

function sha512(msg) {
  const data = msg instanceof Uint8Array ? msg : host.encoding.utf8(String(msg));
  const len = data.length;
  const paddedLen = Math.ceil((len + 17) / 128) * 128;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;
  // 128-bit bit-length in big-endian; JS Uint8Array fits well within lower 64 bits.
  const bitLo = (len * 8) >>> 0;
  const bitHi = Math.floor((len * 8) / 0x100000000) >>> 0;
  writeU64BE(padded, paddedLen - 8, [bitHi, bitLo]);

  const h = IV.map((v) => [v[0], v[1]]);
  const w = new Array(80);

  for (let off = 0; off < paddedLen; off += 128) {
    for (let i = 0; i < 16; i++) {
      w[i] = readU64BE(padded, off + i * 8);
    }
    for (let i = 16; i < 80; i++) {
      w[i] = add64(add64(gamma1(w[i - 2]), w[i - 7]), add64(gamma0(w[i - 15]), w[i - 16]));
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 80; i++) {
      const t1 = add64(add64(add64(hh, sigma1(e)), ch64(e, f, g)), add64(K[i], w[i]));
      const t2 = add64(sigma0(a), maj64(a, b, c));
      hh = g;
      g = f;
      f = e;
      e = add64(d, t1);
      d = c;
      c = b;
      b = a;
      a = add64(t1, t2);
    }

    h[0] = add64(h[0], a);
    h[1] = add64(h[1], b);
    h[2] = add64(h[2], c);
    h[3] = add64(h[3], d);
    h[4] = add64(h[4], e);
    h[5] = add64(h[5], f);
    h[6] = add64(h[6], g);
    h[7] = add64(h[7], hh);
  }

  const out = new Uint8Array(64);
  for (let i = 0; i < 8; i++) {
    writeU64BE(out, i * 8, h[i]);
  }
  return out;
}
return { sha512 };
})();

__hgMods["protocol/playback_url"] = (() => {
// Playback URL decoding (plaintext, base64, and 0xa8 AES-128-CBC + SHA-512 envelope)
// (ported from openhongguo internal/protocol/playback_url.go).
const { base64UrlDecode, concatBytes, fromUtf8, hexDecode } = __hgMods["crypto/bytes"];
const { sha512 } = __hgMods["crypto/sha512"];

const PLAYBACK_URL_CONSTANTS_HEX =
  "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524" +
  "f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58";

function decodePlaybackURL(value, seed = "") {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    throw new Error("playback URL is empty");
  }
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  let raw;
  try {
    raw = base64UrlDecode(trimmed);
  } catch {
    throw new Error("playback URL is not encoded data");
  }
  if (!raw || raw.length === 0) {
    throw new Error("playback URL is not encoded data");
  }
  if (raw[0] === 0xa8) {
    if (raw.length < 20 || raw[2] !== 1 || raw[3] !== 0 || (raw.length - 4) % 16 !== 0) {
      throw new Error("playback URL envelope is invalid");
    }
    let seedBytes;
    try {
      seedBytes = base64UrlDecode(String(seed || "").trim());
    } catch {
      throw new Error("playback URL seed is missing or invalid");
    }
    if (!seedBytes || seedBytes.length === 0) {
      throw new Error("playback URL seed is missing or invalid");
    }
    const constants = hexDecode(PLAYBACK_URL_CONSTANTS_HEX);
    const first = sha512(seedBytes);
    const key = sha512(concatBytes(first, constants));
    let plaintext = host.crypto.aes({
      mode: "cbc",
      key: key.subarray(0, 16),
      iv: key.subarray(16, 32),
      data: raw.subarray(4),
      decrypt: true,
      padding: "none",
    });
    const padding = plaintext[plaintext.length - 1];
    if (padding > 0 && padding <= 16) {
      plaintext = plaintext.subarray(0, plaintext.length - padding);
    }
    raw = plaintext;
  }
  const decoded = fromUtf8(raw).replace(/\x00+$/, "").trim();
  if (!decoded.startsWith("https://") && !decoded.startsWith("http://")) {
    throw new Error("playback URL has no HTTP(S) address");
  }
  return decoded;
}
return { decodePlaybackURL };
})();

__hgMods["protocol/parse"] = (() => {
// Response parsers for all Hongguo endpoints
// (ported from openhongguo internal/protocol/parse.go & danmaku.go).
const { SHOW_TYPE_SERIES_SEASONS } = __hgMods["protocol/app"];
const { parseJSONSafe } = __hgMods["protocol/json"];
const { decodePlaybackURL } = __hgMods["protocol/playback_url"];

const PROMOTED_TEXT = "平台推荐";
const WORKS_TAB_NAME = "剧作";

function flexString(v) {
  if (v === null || v === undefined) return "";
  return String(v).trim();
}

function flexInt(v) {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(String(v).trim());
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function asArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function firstNonEmpty(...values) {
  for (const v of values) {
    const s = flexString(v);
    if (s) return s;
  }
  return "";
}

function firstNonZero(...values) {
  for (const v of values) {
    const n = flexInt(v);
    if (n !== 0) return n;
  }
  return 0;
}

function trimAll(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const s of list) {
    const t = flexString(s);
    if (t) out.push(t);
  }
  return out;
}

function oneLineText(s) {
  let t = flexString(s);
  const nl = t.indexOf("\n");
  if (nl >= 0) t = t.slice(0, nl);
  if (t.length > 120) t = t.slice(0, 120);
  return t.split(/\s+/).filter(Boolean).join(" ");
}

function checkCode(env, label) {
  const code = flexString(env?.code);
  if (code && code !== "0") {
    throw new Error(`${label} code ${code}`);
  }
}

function appendCatalogCell(page, cell) {
  if (!cell || typeof cell !== "object") return;
  for (const v of asArray(cell.video_data)) {
    const vd = v?.video_detail || {};
    const title = vd.series_title || v?.title || "";
    const id = flexString(v?.series_id);
    if (!id || !title) continue;
    let count = flexInt(vd.episode_cnt);
    if (count === 0 && Array.isArray(vd.video_list)) {
      count = vd.video_list.length;
    }
    page.items.push({
      id,
      title,
      description: vd.series_intro || "",
      coverUrl: vd.series_cover || "",
      episodeCount: count,
      category: "",
    });
  }
  if (cell.video_detail && Array.isArray(cell.video_detail.video_detail_list)) {
    for (const card of cell.video_detail.video_detail_list) {
      const id = firstNonEmpty(card?.series_id_str, card?.series_id);
      if (!id || !card?.series_title) continue;
      page.items.push({
        id,
        title: card.series_title,
        description: card.series_intro || "",
        coverUrl: card.series_cover || "",
        episodeCount: flexInt(card.episode_cnt),
        category: "",
      });
    }
  }
  for (const book of asArray(cell.book_data)) {
    const id = flexString(book?.book_id);
    const title = flexString(book?.book_name);
    if (!id || !title) continue;
    page.items.push({
      id,
      title,
      description: flexString(book?.abstract),
      coverUrl: book?.thumb_url || "",
      episodeCount: flexInt(book?.serial_count),
      category: "",
    });
  }
  if (Array.isArray(cell.cell_data)) {
    for (const nested of cell.cell_data) {
      appendCatalogCell(page, nested);
    }
  }
}

function parseDiscoverTab(env, tabType = 16) {
  checkCode(env, "catalog");
  const page = { items: [], hasMore: false, nextOffset: 0, sessionId: "" };
  for (const tab of env?.data?.tab_item || []) {
    if (Number(tab?.tab_type) !== tabType) continue;
    page.hasMore = Boolean(tab.has_more);
    for (const cell of tab.cell_data || []) {
      appendCatalogCell(page, cell);
    }
  }
  return page;
}

function discoverContinuationTab(env, tabType = 16) {
  let fallback = null;
  for (const tab of env?.data?.tab_item || []) {
    if (Number(tab?.tab_type) !== tabType || !tab.session_id) continue;
    for (const cell of tab.cell_data || []) {
      const id = flexString(cell?.cell_id_str);
      if (!id || !cell?.show_type) continue;
      const next = {
        cellId: id,
        sessionId: tab.session_id,
        clientTemplate: tab.client_template > 0 ? String(tab.client_template) : "",
        showType: String(cell.show_type),
        tabType: String(tab.tab_type),
        offset: "0",
      };
      if (Array.isArray(cell.cell_data) && cell.cell_data.length > 0) {
        return next;
      }
      if (!fallback) fallback = next;
    }
  }
  return fallback;
}

function parseCellChange(env) {
  checkCode(env, "catalog");
  const d = env?.data || {};
  const page = {
    items: [],
    hasMore: Boolean(d.has_more),
    nextOffset: flexInt(d.next_offset),
    sessionId: flexString(d.session_id),
  };
  appendCatalogCell(page, d.cell_view);
  return page;
}

// searchSeriesCard reads a series card from a search video entry: either a
// flat card with its fields on video_detail, or one carrying series_id at the
// top level (as a discussion post's video_list does).
function searchSeriesCard(v) {
  const vd = v?.video_detail || {};
  const id = firstNonEmpty(vd.series_id_str, v?.series_id);
  const title = firstNonEmpty(vd.series_title, v?.title);
  if (!id || !title) return null;
  return {
    id,
    title,
    description: firstNonEmpty(vd.series_intro, v?.video_desc),
    coverUrl: firstNonEmpty(vd.series_cover, v?.cover),
    episodeCount: flexInt(vd.episode_cnt) || flexInt(v?.episode_cnt),
    category: "",
  };
}

function parseSearchTab(env, tabType = 11) {
  checkCode(env, "search");
  const page = { items: [], hasMore: false, nextOffset: 0 };
  // Posts and series cards may name the same series; keep its first card.
  const seen = new Set();
  const push = (item) => {
    const key = `${item.kind || "series"}:${item.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    page.items.push(item);
  };
  for (const tab of env?.search_tabs || []) {
    if (Number(tab?.tab_type) !== tabType) continue;
    page.hasMore = Boolean(tab.has_more);
    page.nextOffset = flexInt(tab.next_offset);
    for (const row of tab.data || []) {
      for (const v of asArray(row?.video_data)) {
        const vd = v?.video_detail || {};
        const title = flexString(vd.series_title);
        const id = flexString(v?.series_id);
        if (id && title) {
          push({
            id,
            title,
            description: vd.series_intro || "",
            coverUrl: vd.series_cover || "",
            episodeCount: flexInt(vd.episode_cnt),
            category: "",
          });
          continue;
        }
        for (const card of vd.video_detail_list || []) {
          const cid = firstNonEmpty(card?.series_id_str, card?.series_id);
          const ctitle = flexString(card?.series_title);
          if (!cid || !ctitle) continue;
          push({
            id: cid,
            title: ctitle,
            description: card.series_intro || "",
            coverUrl: card.series_cover || "",
            episodeCount: flexInt(card.episode_cnt),
            category: "",
          });
        }
      }
      for (const book of asArray(row?.book_data)) {
        const id = flexString(book?.book_id);
        const title = flexString(book?.book_name);
        if (!id || !title) continue;
        push({
          id,
          title,
          description: flexString(book?.abstract),
          coverUrl: book?.thumb_url || "",
          episodeCount: flexInt(book?.serial_count),
          category: "",
        });
      }
      // An actor card: the ID is a user ID, which opens a person page, not a series.
      for (const user of row?.celebrity_user_list || []) {
        const info = user?.base_info || {};
        const id = firstNonEmpty(user?.user_id, info.user_id);
        const name = flexString(info.user_name);
        if (id && name) {
          push({
            kind: "person",
            id,
            title: name,
            description: flexString(user?.user_expand?.sub_title_info).replace(/\|/g, " · "),
            coverUrl: firstNonEmpty(info.user_avatar, info.expand_user_avatar),
            episodeCount: 0,
            category: "",
          });
        }
      }
      // A discussion post's ID is not a series, so it opens nothing; list the
      // series it links to instead.
      for (const post of asArray(row?.post_data)) {
        for (const v of asArray(post?.video_list)) {
          const card = searchSeriesCard(v);
          if (card) push(card);
        }
      }
    }
  }
  return page;
}

function parseSeriesPayload(payload) {
  const v = payload?.video_data;
  if (!v || typeof v !== "object") {
    throw new Error("series response missing video_data");
  }
  const id = firstNonEmpty(v.series_id_str, v.series_id);
  if (!id || !v.series_title) {
    throw new Error("series response missing id or title");
  }
  const list = Array.isArray(v.video_list) ? v.video_list : [];
  const series = {
    id,
    title: v.series_title,
    description: v.series_intro || "",
    coverUrl: v.series_cover || "",
    episodeCount: flexInt(v.episode_cnt) || list.length,
    status: flexInt(v.series_status),
    payType: flexInt(v.pay_info?.pay_type),
    contentType: flexInt(v.content_type),
    platform: flexInt(v.video_platform),
    heat: flexInt(v.hot_score),
    playCount: flexInt(v.series_play_cnt),
    followCount: flexInt(v.followed_cnt),
    diggCount: flexInt(v.digg_cnt),
    rightText: flexString(v.episode_right_text),
    subtitles: trimAll(v.series_sub_title_list),
    ageGate: flexInt(v.age_gate_info?.age_gate),
    isMultiSeason: Boolean(v.is_multi_season),
    seasonIndex: flexInt(v.season_index),
    relatedAlbumId: flexString(v.related_album_id),
    relatedNovelBookId: flexString(v.related_novel_book_id),
    createdAt: flexInt(v.create_time),
  };

  let shift = 0;
  if (list.length > 0) {
    let minNum = flexInt(list[0].vid_index);
    for (let i = 1; i < list.length; i++) {
      const n = flexInt(list[i].vid_index);
      if (n < minNum) minNum = n;
    }
    if (minNum === 0) shift = 1;
  }

  let shared = "";
  let sharedTitle = list.length > 1;
  for (let i = 0; i < list.length; i++) {
    const t = flexString(list[i].title);
    if (i === 0) {
      shared = t;
      continue;
    }
    if (t !== shared) {
      sharedTitle = false;
      break;
    }
  }

  const introTrim = flexString(v.series_intro);
  const episodes = [];
  for (const e of list) {
    const eid = flexString(e?.vid);
    if (!eid) {
      throw new Error(`malformed episode in series ${id}`);
    }
    const number = flexInt(e.vid_index) + shift;
    if (number < 1) {
      throw new Error("episode number is not 1-based");
    }
    const epSeriesId = flexString(e.series_id) || id;
    let title = flexString(e.title);
    if (!title || title === introTrim || (sharedTitle && title === shared)) {
      title = `第${number}集`;
    }
    const cover = firstNonEmpty(e.episode_cover, e.cover);
    episodes.push({
      id: eid,
      seriesId: epSeriesId,
      number,
      title,
      durationSeconds: flexInt(e.duration),
      playable: !e.disable_play,
      vertical: Boolean(e.vertical),
      isNew: Boolean(e.is_newly_update),
      coverUrl: cover,
      contentType: flexInt(e.content_type),
      commentCount: flexInt(e.comment_count),
      diggCount: flexInt(e.digged_count),
    });
  }
  return { series, episodes };
}

function parseSeries(env) {
  checkCode(env, "series");
  return parseSeriesPayload(env?.data);
}

function parseSeriesBatch(env) {
  checkCode(env, "series");
  const out = {};
  const data = env?.data || {};
  for (const [key, payload] of Object.entries(data)) {
    const detail = parseSeriesPayload(payload);
    out[detail.series.id || key] = detail;
  }
  return out;
}

function jsonTruthy(v) {
  if (v === null || v === undefined || v === false || v === 0) return false;
  if (v === true || v === 1) return true;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (!s || s === "false" || s === "0") return false;
    return true;
  }
  if (typeof v === "object") {
    if (Array.isArray(v)) return v.length > 0;
    return Object.keys(v).length > 0;
  }
  return Boolean(v);
}

function itemWrappedKey(it) {
  if (it?.encrypt_info && typeof it.encrypt_info === "object" && !Array.isArray(it.encrypt_info)) {
    const k = flexString(it.encrypt_info.spade_a);
    if (k) return k;
  }
  return flexString(it?.spade_a);
}

function itemProtection(it) {
  let method = flexString(it?.encryption_method);
  const info = it?.encrypt_info;
  if (info && typeof info === "object" && !Array.isArray(info) && Object.keys(info).length > 0) {
    if (!method) method = flexString(info.encryption_method);
    if (info.encrypt || method || info.kid || info.spade_a) {
      return { protected: true, method };
    }
  } else if (jsonTruthy(info)) {
    return { protected: true, method };
  }
  if (it?.gear_des_key || it?.spade_a || it?.kid || method) {
    return { protected: true, method };
  }
  if (jsonTruthy(it?.encrypt)) {
    return { protected: true, method };
  }
  if (jsonTruthy(it?.check_info)) {
    return { protected: true, method };
  }
  return { protected: false, method };
}

function parsePlaybackItem(it, seed) {
  const meta = it?.video_meta || {};
  const urls = [];
  // 同一条目的主地址 + 全部 backup_url* 备用节点（同集同档异地节点，供宿主
  // backupUrls 在 Range 层切换）；按后缀序号排序，覆盖 backup_url_3 以后字段。
  const backupKeys = Object.keys(it || {})
    .filter((k) => /^backup_url(_\d+)?$/.test(k))
    .sort((a, b) => (Number(a.split("_")[2]) || 0) - (Number(b.split("_")[2]) || 0));
  for (const raw of [it?.main_url, ...backupKeys.map((k) => it[k])]) {
    if (!raw) continue;
    try {
      const decoded = decodePlaybackURL(raw, seed);
      if (decoded && !urls.includes(decoded)) {
        urls.push(decoded);
      }
    } catch {
      // Skip invalid URL candidates.
    }
  }
  const prot = itemProtection(it);
  const vtype = firstNonEmpty(meta.vtype, it?.vtype).toLowerCase();
  const definition = firstNonEmpty(meta.definition, it?.definition);
  let hls = jsonTruthy(it?.hls) || flexString(it?.m3u8) !== "";
  if (!definition && vtype === "m3u8") hls = true;
  return {
    url: urls[0] || "",
    backupUrl: urls[1] || "",
    backupUrls: urls.slice(1),
    definition,
    quality: firstNonEmpty(meta.quality, it?.quality, it?.quality_desc),
    codec: firstNonEmpty(meta.codec_type, it?.codec_type),
    width: firstNonZero(meta.vwidth, it?.vwidth),
    height: firstNonZero(meta.vheight, it?.vheight),
    bitrate: firstNonZero(meta.bitrate, it?.bitrate),
    size: firstNonZero(meta.size, it?.size),
    hls,
    dash: vtype === "dash",
    protected: prot.protected,
    encryption: prot.method,
    wrappedKey: itemWrappedKey(it),
  };
}

function extractPlaybackItems(videoList) {
  if (!videoList) return [];
  if (Array.isArray(videoList)) return videoList;
  if (typeof videoList === "object") {
    const keys = Object.keys(videoList).sort();
    return keys.map((k) => {
      const item = { ...videoList[k] };
      if (!item.definition && !item.video_meta?.definition) {
        item.definition = k;
      }
      return item;
    });
  }
  return [];
}

function parsePlayback(env, episodeID) {
  checkCode(env, "playback");
  const rootData = env?.data;
  if (!rootData || typeof rootData !== "object") {
    throw new Error("playback model missing");
  }
  let entry = rootData;
  if (entry["1004"] && typeof entry["1004"] === "object") {
    entry = entry["1004"];
  }
  // video_tab 通道：模型在 data.video_model_data[episodeID].video_model
  if (entry.video_model_data && typeof entry.video_model_data === "object") {
    entry = entry.video_model_data;
  }
  if (!("video_model" in entry)) {
    if (!(episodeID in entry) || !entry[episodeID] || typeof entry[episodeID] !== "object") {
      throw new Error("playback model missing for requested episode");
    }
    entry = entry[episodeID];
  }
  const envelopeExpiry = firstNonZero(
    entry.url_expire,
    entry.expire_time,
    rootData.url_expire,
    rootData.expire_time
  );
  let video = entry.video_model;
  if (typeof video === "string") {
    video = parseJSONSafe(video);
  }
  if (!video || typeof video !== "object") {
    throw new Error("playback model is not an object");
  }

  let rawItems = extractPlaybackItems(video.video_list);
  let audioUrl = "";
  if (rawItems.length === 0 && video.dynamic_video) {
    rawItems = Array.isArray(video.dynamic_video.dynamic_video_list)
      ? video.dynamic_video.dynamic_video_list
      : [];
    const audioList = video.dynamic_video.dynamic_audio_list;
    if (Array.isArray(audioList) && audioList.length > 0) {
      try {
        audioUrl = decodePlaybackURL(audioList[0]?.main_url, video.key_seed);
      } catch {
        audioUrl = "";
      }
    }
  }

  const seed = video.key_seed || "";
  const streams = [];
  let protectedCount = 0;
  let keyMaterial = "";
  for (const raw of rawItems) {
    const s = parsePlaybackItem(raw, seed);
    if (!s.url) continue;
    if (s.protected) protectedCount++;
    if (!keyMaterial && s.wrappedKey) keyMaterial = s.wrappedKey;
    streams.push(s);
  }
  if (streams.length === 0) {
    throw new Error("playback model unavailable");
  }
  return {
    episodeId: episodeID,
    videoId: flexString(video.video_id),
    mediaType: flexString(video.media_type),
    durationSeconds: Math.round(Number(video.video_duration) || 0),
    expiresAt: firstNonZero(video.url_expire, video.expire_time, envelopeExpiry),
    streams,
    audioUrl,
    protected: protectedCount === streams.length,
    keyMaterial,
  };
}

function parseAlbum(env, albumID) {
  checkCode(env, "album");
  let album = env?.data?.album_data;
  if (typeof album === "string") album = parseJSONSafe(album);
  if (!album || typeof album !== "object") {
    throw new Error("album model missing");
  }
  const id = firstNonEmpty(album.album_id_str, album.album_id, albumID);
  const rows = Array.isArray(album.series_list)
    ? album.series_list
    : Array.isArray(album.video_list)
      ? album.video_list
      : [];
  const seasons = rows.map((r) => ({
    seriesId: firstNonEmpty(r?.series_id_str, r?.series_id),
    title: r?.series_title || "",
    index: flexInt(r?.season_index),
    coverUrl: r?.series_cover || "",
    episodeCount: flexInt(r?.episode_cnt),
    status: flexInt(r?.series_status),
  }));
  return {
    id,
    title: album.album_title || "",
    description: album.album_intro || "",
    coverUrl: album.album_cover || "",
    seasonCount: flexInt(album.season_cnt) || seasons.length,
    seasons,
  };
}

function decodeSeriesList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const r of list) {
    const id = firstNonEmpty(r?.series_id_str, r?.series_id, r?.vid);
    const title = firstNonEmpty(r?.series_title, r?.title);
    if (!id || !title) continue;
    const cover = firstNonEmpty(r?.series_cover, r?.cover);
    out.push({
      id,
      title,
      description: oneLineText(r?.series_intro),
      coverUrl: cover,
      episodeCount: flexInt(r?.episode_cnt),
      category: "",
    });
  }
  return out;
}

function parsePlanCells(env) {
  checkCode(env, "plan");
  const out = [];
  for (const c of env?.data || []) {
    let items = decodeSeriesList(c?.video_data);
    if (items.length === 0) items = decodeSeriesList(c?.cell_data);
    out.push({
      showType: flexInt(c?.show_type),
      cellId: flexString(c?.cell_id),
      cellName: c?.cell_name || "",
      sessionId: firstNonEmpty(c?.session_id, env?.session_id),
      items,
    });
  }
  return out;
}

function parseSeasons(env) {
  checkCode(env, "plan");
  const out = [];
  for (const c of env?.data || []) {
    if (flexInt(c?.show_type) !== SHOW_TYPE_SERIES_SEASONS) continue;
    for (const r of c?.video_data || []) {
      const id = flexString(r?.series_id);
      if (!id) continue;
      out.push({
        seriesId: id,
        title: r?.title || "",
        index: flexInt(r?.season_index),
        coverUrl: r?.cover || "",
        episodeCount: flexInt(r?.episode_cnt),
        status: 0,
      });
    }
  }
  return out;
}

function topicQuery(link) {
  if (!link) return "";
  try {
    return new URL(link).searchParams.get("directQueryWord") || "";
  } catch {
    return "";
  }
}

function parseHotSearch(env) {
  checkCode(env, "plan");
  const parseHotRows = (rows) => {
    const out = [];
    for (const r of rows || []) {
      const id = flexString(r?.series_id);
      if (!id) continue;
      out.push({
        position: out.length + 1,
        seriesId: id,
        title: r?.title || "",
        coverUrl: r?.cover || "",
        episodeCount: flexInt(r?.episode_cnt),
        contentType: flexInt(r?.content_type),
        searchScore: r?.card_tips || "",
        heat: r?.rec_text || "",
        tag: r?.tag_info?.text || "",
      });
    }
    return out;
  };

  const out = { guesses: [], boards: [] };
  for (const c of env?.data || []) {
    let data = c?.lynx_data;
    if (!data) continue;
    if (typeof data === "string") {
      data = parseJSONSafe(data);
    }
    if (!Array.isArray(data)) continue;
    for (const cell of data) {
      if (Array.isArray(cell?.video_data) && cell.video_data.length > 0) {
        out.guesses.push(...parseHotRows(cell.video_data));
      }
      for (const b of cell?.cell_data || []) {
        const board = {
          name: b?.cell_name || "",
          items: parseHotRows(b?.video_data),
          topics: [],
        };
        for (const t of b?.video_topic || []) {
          board.topics.push({
            id: flexString(t?.topic_id),
            title: t?.title || "",
            query: topicQuery(t?.url),
            heat: t?.secondary_info_list?.[0]?.content || "",
          });
        }
        if (board.items.length > 0 || board.topics.length > 0) {
          out.boards.push(board);
        }
      }
    }
  }
  return out;
}

function parseNewReleases(env) {
  checkCode(env, "subscribe list");
  const d = env?.data || {};
  const out = {
    date: d.calendar_schema?.default_date || "",
    dates: Array.isArray(d.calendar_schema?.date_list) ? d.calendar_schema.date_list : [],
    hasMore: Boolean(d.has_more),
    nextOffset: flexInt(d.next_offset),
    sessionId: flexString(d.session_id),
    items: [],
  };
  for (const it of d.subscribe_items || []) {
    const online = Boolean(it?.is_online);
    const when = firstNonZero(it?.schedule_publish_time, it?.expected_publish_time);
    const row = it?.subscribe_data;
    const seriesId = row ? flexString(row.series_id) : flexString(it?.item_id);
    const title = row ? row.title || "" : it?.name || "";
    if (!seriesId || seriesId === "0" || !title.trim()) continue;
    const description = row ? row.video_desc || "" : it?.item_desc || "";
    const coverUrl = row ? row.cover || "" : it?.cover || "";
    const episodeCount = row ? flexInt(row.episode_cnt) : 0;
    let heat = "";
    if (online && Array.isArray(it?.rec_tags) && it.rec_tags.length > 0) {
      heat = it.rec_tags[0]?.content || "";
    } else if (!online) {
      heat = it?.expected_rec_text || "";
    }
    out.items.push({
      online,
      seriesId,
      title,
      description,
      coverUrl,
      episodeCount,
      publishAt: when > 0 ? when : 0,
      note: it?.sub_info || "",
      heat,
      categories: Array.isArray(it?.categories) ? it.categories : [],
    });
  }
  return out;
}

function parseProfile(env) {
  checkCode(env, "profile");
  const u = env?.data?.ugc_user || {};
  const tags = [];
  for (const t of u.user_tag?.sub_title_list || []) {
    if (t?.text) tags.push(t.text);
  }
  const labels = [];
  for (const t of u.user_expand?.sub_title_list || []) {
    if (t?.text) labels.push(t.text);
  }
  return {
    userId: flexString(u.user_id),
    name: flexString(u.base_info?.user_name),
    description: u.base_info?.description || "",
    avatarUrl: u.base_info?.user_avatar || "",
    followers: flexInt(u.user_relation?.fans_num),
    likes: flexInt(u.user_relation?.recv_digged_count),
    tags,
    labels,
  };
}

function parseWorksTab(env) {
  checkCode(env, "works tabs");
  let tabs = Array.isArray(env?.data?.tabs) ? env.data.tabs : [];
  if (tabs.length === 0 && env?.data?.hightlight) {
    tabs = [env.data.hightlight];
  }
  for (const t of tabs) {
    for (const s of t?.sub_tabs || []) {
      if (s?.name === WORKS_TAB_NAME) {
        return { tab: flexInt(t.tab_type), sub: flexInt(s.tab_type) };
      }
    }
  }
  for (const t of tabs) {
    if (t?.name !== WORKS_TAB_NAME || !Array.isArray(t.sub_tabs) || t.sub_tabs.length === 0) {
      continue;
    }
    let sub = t.sub_tabs[0];
    for (const s of t.sub_tabs) {
      if (s?.name === "全部") {
        sub = s;
        break;
      }
    }
    return { tab: flexInt(t.tab_type), sub: flexInt(sub.tab_type) };
  }
  return null;
}

function parseUserWorks(env) {
  checkCode(env, "works");
  const info = env?.data?.common_list_info || {};
  const out = {
    items: [],
    hasMore: Boolean(info.has_more),
    cursor: info.cursor || "",
  };
  for (const row of env?.data?.data_list || []) {
    const v = row?.video;
    const id = flexString(v?.video_id);
    const title = flexString(v?.common?.title);
    if (!id || !title) continue;
    const tags = [];
    for (const t of v?.expand?.sub_title_list || []) {
      if (t?.text) tags.push(t.text);
    }
    out.items.push({
      seriesId: id,
      title: v.common.title,
      description: v.common.intro || "",
      coverUrl: v.common.cover || "",
      episodeCount: flexInt(v.expand?.episode_cnt),
      heat: flexInt(v.stat?.hot),
      plays: flexInt(v.stat?.play_cnt),
      tags,
    });
  }
  return out;
}

function parseShortFilter(env) {
  checkCode(env, "short filter");
  const d = env?.data || {};
  const rows = [];
  for (const r of d.selector_rows || []) {
    if (!r?.type) continue;
    const options = [];
    for (const it of r.items || []) {
      const val = flexString(it?.selector_item_id);
      if (val) options.push({ name: it.show_name || "", value: val });
    }
    rows.push({ key: r.type, name: r.row_name || "", options });
  }
  return {
    rows,
    items: decodeSeriesList(d.video_data),
    nextOffset: flexInt(d.next_offset),
    hasMore: Boolean(d.has_more),
    sessionId: flexString(d.session_id),
  };
}

function recommendRank(raw) {
  if (!raw) return 0;
  let obj = raw;
  if (typeof obj === "string") {
    try {
      obj = parseJSONSafe(obj);
    } catch {
      return 0;
    }
  }
  return flexInt(obj?.rank);
}

function parseShortRank(env) {
  checkCode(env, "short rank");
  const d = env?.data || {};
  const contents = [];
  for (const c of d.cell_view?.cell_selector?.outer_row?.items || []) {
    const id = flexString(c?.selector_item_id);
    if (!id) continue;
    const boards = [];
    for (const l of c.sub_cell_selector?.outer_row?.items || []) {
      boards.push({
        id: flexString(l?.selector_item_id),
        name: l?.show_name || "",
        selected: Boolean(l?.is_selected),
      });
    }
    contents.push({ id, name: c.show_name || "", selected: Boolean(c.is_selected), boards });
  }
  const items = [];
  for (const cell of d.cell_view?.cell_data || []) {
    for (const v of cell?.video_data || []) {
      const id = flexString(v?.series_id);
      const title = flexString(v?.title);
      if (!id || !title) continue;
      const score = v?.rec_text_item?.RecommendText || "";
      items.push({
        position: items.length + 1,
        rank: recommendRank(v.recommend_info),
        seriesId: id,
        title,
        coverUrl: v.cover || "",
        score,
        episodeCount: flexInt(v.episode_cnt),
        promoted: score === PROMOTED_TEXT,
        votes: 0,
        actorId: "",
        userId: "",
        actor: "",
        avatarUrl: "",
        details: [],
        intro: "",
      });
    }
    for (const u of cell?.ugc_user_data || []) {
      const b = u?.user_info?.base_info || {};
      const actorId = firstNonEmpty(b.actor_id_str, b.user_id);
      const name = flexString(b.user_name);
      if (!actorId || !name) continue;
      const details = [];
      for (const s of u.sub_title_list || []) {
        if (s?.content) details.push(s.content);
      }
      items.push({
        position: items.length + 1,
        rank: 0,
        seriesId: "",
        title: "",
        coverUrl: "",
        score: u?.rec_text_item?.RecommendText || "",
        episodeCount: 0,
        promoted: false,
        votes: 0,
        actorId,
        userId: flexString(b.user_id),
        actor: name,
        avatarUrl: b.user_avatar || "",
        details,
        intro: u.intro || "",
      });
    }
  }
  return {
    contents,
    items,
    nextOffset: flexInt(d.next_offset),
    hasMore: Boolean(d.has_more),
    sessionId: flexString(d.session_id),
    version: flexString(d.rank_version),
  };
}

function parseSuggest(env) {
  checkCode(env, "suggest");
  const d = env?.data || {};
  for (const list of [d.query_result_v2, d.suggest_result]) {
    if (!Array.isArray(list)) continue;
    const out = [];
    for (const r of list) {
      const text = flexString(r?.name);
      if (!text) continue;
      let keyword = flexString(r?.keyword);
      if (!keyword || keyword.length > 40 || !/^[0-9]+$/.test(keyword)) {
        keyword = text;
      }
      out.push({ text, keyword, kind: flexInt(r?.word_type) });
    }
    if (out.length > 0) return out;
  }
  const out = [];
  for (const w of d.query_result || []) {
    const text = flexString(w);
    if (text) out.push({ text, keyword: text, kind: 0 });
  }
  return out;
}

function parseDanmaku(env) {
  checkCode(env, "danmaku");
  const d = env?.data || {};
  const cursor = d.common_list_info?.cursor || "";
  let start = 0;
  let end = 0;
  let total = 0;
  if (cursor) {
    try {
      const win = parseJSONSafe(cursor);
      start = flexInt(win?.start_offset_time);
      end = flexInt(win?.end_offset_time);
      total = flexInt(win?.danmaku_count);
    } catch {
      // Non-JSON cursor.
    }
  }
  const items = [];
  for (const row of d.data_list || []) {
    const c = row?.comment;
    if (!c || c.expand?.offset_time === undefined || c.expand?.offset_time === null) continue;
    const offsetMs = flexInt(c.expand.offset_time);
    if (offsetMs < 0) continue;
    const text = flexString(c.common?.content?.text);
    if (!text) continue;
    items.push({
      id: flexString(c.comment_id),
      text,
      offsetMs,
      likes: flexInt(c.stat?.digg_count),
      plusOnes: flexInt(c.stat?.add_one_count),
      createdAt: flexInt(c.common?.create_timestamp),
    });
  }
  items.sort((a, b) => a.offsetMs - b.offsetMs);
  return {
    items,
    start,
    end,
    total,
    hasMore: Boolean(d.common_list_info?.has_more),
    next: flexInt(d.extra?.next_query_danmaku_list_time),
    cursor,
  };
}
return { parseDiscoverTab, discoverContinuationTab, parseCellChange, parseSearchTab, parseSeries, parseSeriesBatch, parsePlayback, parseAlbum, parsePlanCells, parseSeasons, parseHotSearch, parseNewReleases, parseProfile, parseWorksTab, parseUserWorks, parseShortFilter, parseShortRank, parseSuggest, parseDanmaku };
})();

__hgMods["crypto/tt_encrypt"] = (() => {
// Portable tt-data registration envelope (ported from openhongguo internal/protocol/tt_encrypt.go).
const { concatBytes, hexDecode } = __hgMods["crypto/bytes"];
const { sha512 } = __hgMods["crypto/sha512"];

const TT_ENCRYPT_CONSTANT_HEX =
  "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524" +
  "f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58";
const TT_ENCRYPT_PREFIX_HEX =
  "3176c9b6d71579d7e82179c9e7cbde787b54d541bad3b15f2e8fed92293fa25a";
const TT_HEADER = new Uint8Array([0x74, 0x63, 0x05, 0x10, 0x00, 0x00]);

function ttEncrypt(input) {
  const prefix = hexDecode(TT_ENCRYPT_PREFIX_HEX);
  const constant = hexDecode(TT_ENCRYPT_CONSTANT_HEX);
  const prefixHash = sha512(prefix);
  const keyIV = sha512(concatBytes(prefixHash, constant));
  const digest = sha512(input);
  const plain = concatBytes(digest, input);
  const encrypted = host.crypto.aes({
    mode: "cbc",
    key: keyIV.subarray(0, 16),
    iv: keyIV.subarray(16, 32),
    data: plain,
    decrypt: false,
    padding: "pkcs7",
  });
  return concatBytes(TT_HEADER, prefix, encrypted);
}
return { ttEncrypt };
})();

__hgMods["protocol/register"] = (() => {
// Anonymous device registration request/response (ported from openhongguo internal/protocol/register.go).
const { gzipEncode, utf8Bytes } = __hgMods["crypto/bytes"];
const { ttEncrypt } = __hgMods["crypto/tt_encrypt"];
const { DEVICE_PLATFORM, PACKAGE, VERSION_NAME, deviceOrDefault } = __hgMods["protocol/app"];

const BOOTSTRAP_HEADER_ORDER = [
  "display_name", "update_version_code", "manifest_version_code", "app_version_minor",
  "aid", "channel", "package", "app_version", "version_code", "os", "os_version", "os_api",
  "device_model", "device_brand", "device_manufacturer", "cpu_abi", "language", "timezone",
  "access", "region", "tz_name", "tz_offset", "cdid", "openudid", "clientudid", "ipv6_list",
  "sim_serial_number", "oaid", "oaid_may_support", "req_id", "device_platform", "guest_mode",
  "is_system_app", "sdk_flavor", "device_id", "install_id",
];

// Go's json.Marshal sorts map keys alphabetically.
function marshalSortedJSON(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(marshalSortedJSON).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + marshalSortedJSON(value[k])).join(",") + "}";
}

function marshalOrdered(values, preferred) {
  const keys = [];
  const seen = new Set();
  for (const k of preferred) {
    if (Object.prototype.hasOwnProperty.call(values, k)) {
      keys.push(k);
      seen.add(k);
    }
  }
  const rest = Object.keys(values).filter((k) => !seen.has(k)).sort();
  keys.push(...rest);
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + marshalSortedJSON(values[k])).join(",") + "}";
}

function buildBootstrapOAID(id, issuedAtMs) {
  return {
    hw_id_version_code: "0",
    id,
    is_track_limited: "false",
    query_times: "1",
    req_id: id,
    take_ms: "6",
    time: String(Math.trunc(issuedAtMs)),
  };
}

function registerHeader(profile, nowMs) {
  const d = deviceOrDefault(profile.device);
  return {
    display_name: "红果免费短剧",
    update_version_code: 73932,
    manifest_version_code: 73932,
    app_version_minor: VERSION_NAME,
    aid: 8662,
    channel: d.channel,
    package: PACKAGE,
    app_version: VERSION_NAME,
    version_code: 73932,
    os: "Android",
    os_version: d.os_version,
    os_api: d.os_api,
    device_model: d.model,
    device_brand: d.brand,
    device_manufacturer: d.brand,
    cpu_abi: "arm64-v8a",
    language: "zh",
    timezone: 8,
    access: "wifi",
    region: "CN",
    tz_name: "Asia/Shanghai",
    tz_offset: 28800,
    cdid: profile.cdid,
    openudid: profile.openudid,
    clientudid: profile.clientudid,
    ipv6_list: [],
    sim_serial_number: [],
    oaid: buildBootstrapOAID(profile.oaid, nowMs - 200),
    oaid_may_support: true,
    req_id: profile.req_id,
    device_platform: DEVICE_PLATFORM,
    guest_mode: 0,
    is_system_app: 0,
    sdk_flavor: "china",
    device_id: "0",
    install_id: "0",
  };
}

function buildBootstrapPlaintext(header, generatedAtMs) {
  const copy = { ...header };
  if (copy.ipv6_list == null) copy.ipv6_list = [];
  if (copy.sim_serial_number == null) copy.sim_serial_number = [];
  const headerJSON = marshalOrdered(copy, BOOTSTRAP_HEADER_ORDER);
  return utf8Bytes(
    `{"magic_tag":"ss_app_log","header":${headerJSON},"_gen_time":${Math.trunc(generatedAtMs)}}`
  );
}

function buildRegisterBody(profile, generatedAtMs) {
  const plain = buildBootstrapPlaintext(registerHeader(profile, generatedAtMs), generatedAtMs);
  const gz = gzipEncode(plain, Math.trunc(generatedAtMs / 1000));
  return ttEncrypt(gz);
}

function contentMD5(body) {
  return host.crypto.md5(body).toUpperCase();
}

function parseRegister(obj) {
  const deviceId = String(obj?.device_id_str ?? "").trim();
  const installId = String(obj?.install_id_str ?? "").trim();
  if (!deviceId || deviceId === "0" || !installId || installId === "0") {
    throw new Error("anonymous registration returned no guest identity");
  }
  return {
    deviceId,
    installId,
    newUser: Number(obj?.new_user) || 0,
  };
}
return { buildBootstrapOAID, registerHeader, buildBootstrapPlaintext, buildRegisterBody, contentMD5, parseRegister };
})();

__hgMods["protocol/request"] = (() => {
// Ordered query parameter pairs and JSON request body builders
// (ported from openhongguo internal/protocol/request.go, playback_v5.go & danmaku.go).
const { gzipEncode, utf8Bytes } = __hgMods["crypto/bytes"];
const { AID, APP_NAME, DANMAKU_FALLBACK_DURATION, DANMAKU_PAGE_SIZE, DEVICE_PLATFORM, PLAN_FROM_SERIES_SEASONS, PLAYBACK_VERSION_CODE, PLAYBACK_VERSION_NAME, SEARCH_SOURCE_HOME, SEARCH_TAB_NAME, SEARCH_TAB_SHORT_PLAY, SHORT_RANK_ACTORS, SHORT_RANK_CELL, VERSION_CODE, VERSION_NAME, deviceOrDefault } = __hgMods["protocol/app"];

const SHORT_FILTER_KEYS = [
  "category_dim_epoch",
  "online_time",
  "gender",
  "category_dim_role",
  "genre",
  "creation_status",
  "sort",
  "category_dim_theme",
];

function marshalSorted(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(marshalSorted).join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + marshalSorted(value[k])).join(",") + "}";
}

function jsonBytes(obj) {
  return utf8Bytes(marshalSorted(obj));
}

function readingRequestID(unixMillis, randomInt) {
  const n = Math.abs(Math.trunc(randomInt));
  return `${Math.trunc(unixMillis)}-${n}`;
}

function deviceQueryPairs(id) {
  const d = deviceOrDefault(id.device);
  const kind = d.pad ? "pad" : "phone";
  const pad = d.pad ? "1" : "0";
  return [
    ["iid", id.installId],
    ["device_id", id.deviceId],
    ["ac", "wifi"],
    ["channel", d.channel],
    ["aid", AID],
    ["app_name", APP_NAME],
    ["cdid", id.cdid],
    ["version_code", VERSION_CODE],
    ["version_name", VERSION_NAME],
    ["device_platform", DEVICE_PLATFORM],
    ["os", "android"],
    ["ssmix", "a"],
    ["device_type", d.model],
    ["device_brand", d.brand],
    ["language", "zh"],
    ["os_api", String(d.os_api)],
    ["os_version", d.os_version],
    ["manifest_version_code", VERSION_CODE],
    ["resolution", d.resolution],
    ["dpi", String(d.dpi)],
    ["update_version_code", VERSION_CODE],
    ["host_abi", "arm64-v8a"],
    ["dragon_device_type", kind],
    ["pv_player", VERSION_CODE],
    ["compliance_status", "0"],
    ["need_personal_recommend", "1"],
    ["player_so_load", "1"],
    ["is_android_pad_screen", pad],
    ["openudid", id.openudid],
  ];
}

function playbackV5Pairs(id, profile = null) {
  const d = deviceOrDefault(id.device);
  const kind = d.pad ? "pad" : "phone";
  const pad = d.pad ? "1" : "0";
  const version = String(PLAYBACK_VERSION_CODE);
  const pairs = [
    ["device_platform", DEVICE_PLATFORM],
    ["os", "android"],
    ["ssmix", "a"],
    ["_rticket", ""],
  ];
  // 旧版签名档要求 query 带 ts（秒，与 x-khronos 一致），位置在 _rticket 之后；签名器就地填写。
  if (profile && profile.legacy) pairs.push(["ts", ""]);
  pairs.push(
    ["cdid", id.cdid],
    ["channel", d.channel],
    ["aid", AID],
    ["app_name", APP_NAME],
    ["version_code", version],
    ["version_name", PLAYBACK_VERSION_NAME],
    ["manifest_version_code", version],
    ["update_version_code", version],
    ["resolution", d.resolution],
    ["dpi", String(d.dpi)],
    ["device_type", d.model],
    ["device_brand", d.brand],
    ["language", "zh"],
    ["os_api", String(d.os_api)],
    ["os_version", d.os_version],
    ["ac", "wifi"],
    ["host_abi", "arm64-v8a"],
    ["dragon_device_type", kind],
    ["pv_player", version],
    ["compliance_status", "0"],
    ["need_personal_recommend", "1"],
    ["player_so_load", "1"],
    ["is_android_pad_screen", pad],
    ["iid", id.installId],
    ["device_id", id.deviceId]
  );
  return pairs;
}

// video_tab 无请求体查询，参数顺序属于签名的一部分（同 fork 的 VideoTabPairs）。
function videoTabPairs(episodeID, id) {
  const version = String(PLAYBACK_VERSION_CODE);
  return [
    ["aid", AID],
    ["app_name", APP_NAME],
    ["version_code", version],
    ["version_name", PLAYBACK_VERSION_NAME],
    ["channel", "vivo_8662_64"],
    ["device_platform", "android"],
    ["device_type", "PGT-AN10"],
    ["os_version", "12"],
    ["update_version_code", version],
    ["iid", id.installId],
    ["cdid", id.cdid],
    ["device_id", id.deviceId],
    ["video_id", String(episodeID)],
    ["video_id_type", "0"],
    ["device_level", "1"],
    ["need_all_video_definition", "1"],
    ["need_mp4_align", "0"],
    ["use_os_player", "0"],
    ["video_platform", "1024"],
    ["source", "0"],
    ["from_video_id", ""],
  ];
}

function signedDiscoverPairsIn(id, tabType = "-1", bottom = "7") {
  return [
    ...deviceQueryPairs(id),
    ["tab_type", tabType || "-1"],
    ["offset", "0"],
    ["client_req_type", "3"],
    ["bottom_tab_type", bottom || "7"],
    ["bottom_tab_type_list", "7,0,1,2,3,4"],
  ];
}

function signedCellChangePairs(id, next) {
  const pairs = [
    ...deviceQueryPairs(id),
    ["cell_id", next.cellId],
    ["offset", next.offset || "0"],
    ["limit", "20"],
    ["change_type", "0"],
    ["tab_type", next.tabType],
    ["show_type", next.showType],
    ["client_req_type", "2"],
    ["session_id", next.sessionId],
  ];
  if (next.clientTemplate) {
    pairs.push(["client_template", next.clientTemplate]);
  }
  return pairs;
}

function signedSearchPairsFor(
  id,
  keyword,
  count = 20,
  offset = 0,
  tab = SEARCH_TAB_SHORT_PLAY
) {
  return [
    ...deviceQueryPairs(id),
    ["query", keyword],
    ["tab_type", tab || SEARCH_TAB_SHORT_PLAY],
    ["count", String(count > 0 ? count : 20)],
    ["offset", String(offset >= 0 ? offset : 0)],
    ["use_correct", "true"],
    ["bookshelf_search_plan", "4"],
    ["search_source", SEARCH_SOURCE_HOME],
    ["tab_name", SEARCH_TAB_NAME],
    ["bookstore_tab", "16"],
    ["user_is_login", "0"],
  ];
}

function signedSuggestPairs(id, keyword) {
  return [
    ...deviceQueryPairs(id),
    ["q", keyword],
    ["count", "10"],
    ["search_source", SEARCH_SOURCE_HOME],
    ["user_is_login", "0"],
  ];
}

function signedShortRankPairs(id, content, list, cur) {
  const change = cur.offset > 0 ? "2" : "1";
  const pairs = [
    ...deviceQueryPairs(id),
    ["cell_id", SHORT_RANK_CELL],
    ["tab_type", "26"],
    ["selected_items", content],
  ];
  if (list) {
    pairs.push(["sub_selected_items", list]);
  }
  pairs.push(
    ["offset", String(cur.offset || 0)],
    ["limit", "0"],
    ["client_req_type", "2"],
    ["client_template", "2"],
    ["unlimited_selector_change_type", change]
  );
  if (cur.seen && cur.seen.length > 0 && content !== SHORT_RANK_ACTORS) {
    pairs.push(["filter_ids", cur.seen.join(",")]);
  }
  if (cur.session) {
    pairs.push(["session_id", cur.session]);
  }
  pairs.push(["user_is_login", "0"]);
  return pairs;
}

function signedPlanPairs(id, bookID, sessionUUID) {
  return signedPlanPairsFrom(id, "select_panel_recommend", bookID, sessionUUID);
}

function signedPlanPairsFrom(id, from, bookID, sessionUUID) {
  return [
    ...deviceQueryPairs(id),
    ["book_id", bookID],
    ["from", from],
    ["scene", "10"],
    ["session_uuid", sessionUUID],
    ["user_is_login", "0"],
  ];
}

function signedSeasonPairs(id, seriesID, sessionUUID) {
  return [
    ...signedPlanPairsFrom(id, PLAN_FROM_SERIES_SEASONS, seriesID, sessionUUID),
    ["filter_ids", seriesID],
  ];
}

function signedHotSearchPairs(id) {
  return [
    ...deviceQueryPairs(id),
    ["user_is_login", "0"],
    ["bookstore_tab", "16"],
    ["bookstore_tab_type", "16"],
    ["scene", "10"],
    ["limit", "0"],
    ["tab_name", SEARCH_TAB_NAME],
    ["from", "search_input_page"],
    ["query_history_removed", "false"],
    ["offset", "0"],
    ["search_middle_page_version", "4"],
    ["search_source", SEARCH_SOURCE_HOME],
    ["new_search_middle_page", "true"],
    ["hot_word_exchange", "false"],
  ];
}

function signedNewReleasePairs(id, date, cur) {
  const pairs = [
    ...deviceQueryPairs(id),
    ["order_experiment", "descend"],
    ["offset", String(cur.offset || 0)],
  ];
  if (date) {
    pairs.push(["target_date", date]);
  }
  pairs.push(
    ["active_panel", "5"],
    ["session_id", cur.session || ""],
    ["version", "0"],
    ["gender_type", "2"],
    ["tab_type", "5"],
    ["filter_type", "gender"],
    ["subscribe_list_opt", "0"],
    ["tab_style", "2"],
    ["need_calendar_schema", "true"],
    ["user_is_login", "0"]
  );
  return pairs;
}

function signedProfilePairs(id, userID) {
  return [...deviceQueryPairs(id), ["user_id", userID], ["user_is_login", "0"]];
}

function seriesBody(seriesID) {
  return jsonBytes({
    biz_param: {
      caller_scene: "single_col",
      detail_page_version: 0,
      from_video_id: "",
      need_all_video_definition: false,
      need_mp4_align: false,
      source: 4,
      video_id_type: 1,
    },
    series_id: seriesID,
  });
}

function seriesMultiBody(seriesID) {
  return jsonBytes({
    biz_param: {
      detail_page_version: 0,
      disable_digg_stat: false,
      image_shrink_datas_str: "W3siaW1hZ2VfdHlwZSI6MywiaW1hZ2Vfd2lkdGgiOjkwMCwic2hyaW5rX3R5cGUiOjN9LHsiaW1hZ2VfdHlwZSI6NCwiaW1hZ2Vfd2lkdGgiOjU0LCJzaHJpbmtfdHlwZSI6NH1d",
      need_all_video_definition: false,
      need_mp4_align: false,
      screen_width_px: "900",
      source: 7,
      use_os_player: false,
      use_server_dns: false,
    },
    dr_scene: "preload",
    series_id: String(seriesID),
  });
}

function seriesBatchBody(seriesIDs) {
  return jsonBytes({
    biz_param: {
      detail_page_version: 0,
      need_all_video_definition: false,
      need_mp4_align: false,
      source: 7,
      use_os_player: false,
      use_server_dns: false,
    },
    dr_scene: "player",
    series_id: seriesIDs.join(","),
  });
}

function albumBody(albumID) {
  return jsonBytes({
    album_id: albumID,
    biz_param: { video_platform: 3 },
    need_video_detail_info: true,
    series_ids: [],
  });
}

function playbackBody(episodeID) {
  return jsonBytes({
    biz_param: {
      need_all_video_definition: true,
      video_id_type: 0,
      video_platform: 3,
    },
    video_id: episodeID,
  });
}

function playbackV5PlainBody(episodeID, profile = null, scene = "player") {
  const legacy = Boolean(profile && profile.legacy);
  const body = {
    biz_param: {
      detail_page_version: 0,
      // 现行档 device_level 1（3 会让服务端把 1080p 以下码流换成 bytevc2）；旧档用 4（同旧版播放协议，下发 bytevc1）。
      device_level: legacy ? 4 : 1,
      disable_digg_stat: false,
      disable_video_relate_book: false,
      need_all_video_definition: true,
      need_mp4_align: false,
      use_os_player: false,
      use_server_dns: false,
      video_platform: 1024,
    },
    mixed_video_id_map: { 1004: [episodeID] },
  };
  // dr_scene 区分 player / preload 两条腿；旧档不带 dr_scene（旧版播放协议无此字段）。
  if (!legacy) body.dr_scene = scene === "preload" ? "preload" : "player";
  return jsonBytes(body);
}

function playbackV5Body(episodeID, profile = null, scene = "player") {
  // 旧档发明文 JSON（不带 Content-Encoding: gzip）；现行档发 gzip。
  if (profile && profile.legacy) return playbackV5PlainBody(episodeID, profile, scene);
  return gzipEncode(playbackV5PlainBody(episodeID, profile, scene), 0);
}

// 旧播放接口 /novel/player/video_model/v1/ 的官方形状请求体：全量 biz_param
// + gzip（2026-12-02 官方客户端抓包实测，Sxuan-Coder/openhongguo 5ed2f78）。
// device_level 3 是官方值，但该档 1080p 以下码流为 bytevc2；调用方在模型
// 无可播编码时改用 device_level 1 重试（该档全码流 bytevc1，2026-12-03 实测）。
function legacyPlaybackBody(episodeID, deviceLevel = 3) {
  return gzipEncode(
    jsonBytes({
      biz_param: {
        detail_page_version: 0,
        device_level: deviceLevel,
        disable_digg_stat: false,
        disable_video_relate_book: false,
        from_video_id: "",
        need_all_video_definition: true,
        need_mp4_align: false,
        use_server_dns: false,
        video_id_type: 0,
        video_platform: 3,
      },
      video_id: episodeID,
    }),
    0
  );
}

function shortFilterBody(scene, selections, panel, cur) {
  if (panel) {
    return jsonBytes({
      need_selector_panel: false,
      req_scene: scene,
      req_type: "only_panel",
    });
  }
  const items = {};
  for (const k of SHORT_FILTER_KEYS) {
    const vals = selections && Array.isArray(selections[k]) ? [...selections[k]] : [];
    items[k] = vals;
  }
  return jsonBytes({
    filter_ids: (cur.seen || []).join(","),
    limit: 18,
    need_selector_panel: false,
    offset: cur.offset || 0,
    req_scene: scene,
    req_type: "only_content",
    select_items: items,
    session_id: cur.session || "",
  });
}

function userWorksTabsBody(userID) {
  return jsonBytes({
    aid: 8662,
    comment_source: 1506,
    extra_param: { enter_source: "12" },
    locate_album_id: "",
    sort: "time_desc",
    target_user_id: userID,
  });
}

function userWorksBody(userID, cursor, tab) {
  return jsonBytes({
    comment_source: 1506,
    count: 18,
    cursor: cursor || "",
    extra_param: { is_video_tab_comment: "1" },
    locate_post_id: "",
    profile_user_type: 0,
    sort: "time_desc",
    sub_tab_type: tab.sub,
    tab_type: tab.tab,
    target_user_id: userID,
  });
}

function danmakuBody(seriesID, episodeID, startMS, durationMS, count, cursor) {
  const c = count > 0 ? count : DANMAKU_PAGE_SIZE;
  const dur = durationMS > 0 ? durationMS : DANMAKU_FALLBACK_DURATION;
  return jsonBytes({
    aid: Number(AID),
    business_param: {
      book_id: seriesID,
      need_danmaku_guide_type: [1, 3, 4, 2],
      playlet_item_duration: dur,
      start_offset_time: startMS,
    },
    comment_source: 601,
    comment_type: 20,
    compliance_status: 0,
    count: c,
    cursor: cursor || "",
    group_id: episodeID,
    group_type: 30,
    server_channel: 1000,
    sort: 1,
  });
}
return { SHORT_FILTER_KEYS, readingRequestID, deviceQueryPairs, playbackV5Pairs, videoTabPairs, signedDiscoverPairsIn, signedCellChangePairs, signedSearchPairsFor, signedSuggestPairs, signedShortRankPairs, signedPlanPairs, signedPlanPairsFrom, signedSeasonPairs, signedHotSearchPairs, signedNewReleasePairs, signedProfilePairs, seriesBody, seriesMultiBody, seriesBatchBody, albumBody, playbackBody, playbackV5PlainBody, playbackV5Body, legacyPlaybackBody, shortFilterBody, userWorksTabsBody, userWorksBody, danmakuBody };
})();

__hgMods["sign/const"] = (() => {
// Public wire-format constants for Hongguo request signing (ported from openhongguo internal/protocol/sign).
const { hexDecode } = __hgMods["crypto/bytes"];

const APP_ID = "8662";
const PLAYBACK_V5_LICENSE = "646637794";
const PLAYBACK_LICENSE_ID = "1611921764";

const MEDUSA_V5_VERSION = 5;
const MEDUSA_V5_SDK_VERSION = "v04.10.03-ml-android";
const MEDUSA_V5_SDK_CODE = 0x040a0300;
const MEDUSA_V5_ENV_VERSION = "v04.10.03.04-bugfix";
const MEDUSA_V5_PACKED_HEAD = 0xca;
const MEDUSA_DEVICE_STATUS = 369;
const MEDUSA_EMULATOR_STATUS = 377;

const MEDUSA_EMULATOR_FLAGS = new Uint8Array([0x08, 0, 0, 0, 0, 0, 0, 0]);
// 2026-12-02 服务端拦截 flags bit6/bit8（04 05 触发播放空响应），清零（margbug01/openhongguo cb2a78a，Apache-2.0）
const MEDUSA_DEVICE_FLAGS = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]);

const ARGUS_MASK = new Uint8Array([0xf2, 0xf7, 0xfc, 0xff, 0xf2, 0xf7, 0xfc, 0xff]);
const ARGUS_TAIL = new Uint8Array([0xea, 0xfb, 0x2c, 0xfe, 0x85, 0x68, 0x51, 0x91, 0x54]);

const PLAYBACK_V5_MAGIC_HEX = "2d4b4fca49750d433fb5ae2c226dcc56";
const PLAYBACK_V5_SIGN_KEY_HEX =
  "b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d";
const MEDUSA_SIGN_KEY_HEX =
  "8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5";
const ARGUS_SIGN_KEY_HEX =
  "fc78e0a9657a0c748ce51559903ccf03510e51d3cff232d71343e88a321c5304";
const ARGUS_AES_KEY_HEX = "d31e3718288a1027baab59f146a09a9c";
const ARGUS_AES_IV_HEX = "ea180a0336ed352fcd24e4d50018ae54";

const PLAYBACK_V5_SBOX_HEX = [
  "53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d",
  "f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a",
  "80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d",
  "d12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912",
  "38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65",
  "b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe",
  "1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8",
  "94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc",
  "d759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d",
  "e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e",
  "47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28",
  "8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5",
  "d09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9",
  "1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f",
  "d830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168",
  "1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e",
].join("");

function getPlaybackV5Magic() {
  return hexDecode(PLAYBACK_V5_MAGIC_HEX);
}

// 播放签名双档：服务端会翻档（2026-11-23 实证：只接受旧档时新档请求回 HTTP 200 空 body）。
// current = SDK v04.10.03（现行）；legacy = SDK v04.06.04（旧档，路径/body/ts 参数随档切换，见 protocol/request.js）。
// 取址时先试 current，回空响应再试 legacy，扛翻档不用等升版。
const PLAYBACK_PROFILE_LEGACY = {
  name: "v04.06.04",
  legacy: true,
  license: "AXYQOS6n2m60x1fVZHIrH3iol",
  magicHex: "f7e85ffad7d7dc3bd62ac87057cf6118",
  signKeyHex: "8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5",
  sdkVersion: "v04.06.04-ml-android",
  sdkCode: 0x04060400,
  envVersion: "v04.06.04.03-bugfix",
};
const PLAYBACK_PROFILE_CURRENT = {
  name: "v04.10.03",
  legacy: false,
  license: PLAYBACK_V5_LICENSE,
  magicHex: PLAYBACK_V5_MAGIC_HEX,
  signKeyHex: PLAYBACK_V5_SIGN_KEY_HEX,
  sdkVersion: MEDUSA_V5_SDK_VERSION,
  sdkCode: MEDUSA_V5_SDK_CODE,
  envVersion: MEDUSA_V5_ENV_VERSION,
};
const PLAYBACK_PROFILES = [PLAYBACK_PROFILE_CURRENT, PLAYBACK_PROFILE_LEGACY];
function playbackProfileMagic(profile) {
  return hexDecode(profile.magicHex);
}
function playbackProfileSignKey(profile) {
  return hexDecode(profile.signKeyHex);
}

function getPlaybackV5SignKey() {
  return hexDecode(PLAYBACK_V5_SIGN_KEY_HEX);
}

function getMedusaSignKey() {
  return hexDecode(MEDUSA_SIGN_KEY_HEX);
}

function getPlaybackV5Sbox() {
  return hexDecode(PLAYBACK_V5_SBOX_HEX);
}

function getArgusSignKey() {
  return hexDecode(ARGUS_SIGN_KEY_HEX);
}

function getArgusAESKey() {
  return hexDecode(ARGUS_AES_KEY_HEX);
}

function getArgusAESIV() {
  return hexDecode(ARGUS_AES_IV_HEX);
}
return { APP_ID, PLAYBACK_V5_LICENSE, PLAYBACK_LICENSE_ID, MEDUSA_V5_VERSION, MEDUSA_V5_SDK_VERSION, MEDUSA_V5_SDK_CODE, MEDUSA_V5_ENV_VERSION, MEDUSA_V5_PACKED_HEAD, MEDUSA_DEVICE_STATUS, MEDUSA_EMULATOR_STATUS, MEDUSA_EMULATOR_FLAGS, MEDUSA_DEVICE_FLAGS, ARGUS_MASK, ARGUS_TAIL, getPlaybackV5Magic, PLAYBACK_PROFILES, playbackProfileMagic, playbackProfileSignKey, getPlaybackV5SignKey, getMedusaSignKey, getPlaybackV5Sbox, getArgusSignKey, getArgusAESKey, getArgusAESIV };
})();

__hgMods["sign/prim"] = (() => {
// Bitwise and hashing primitives for request signing (ported from openhongguo internal/protocol/sign/prim.go).
const { fromNumber64 } = __hgMods["crypto/bytes"];

function rol32(v, count) {
  const n = count & 31;
  if (n === 0) return v >>> 0;
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function ror32(v, count) {
  const n = count & 31;
  if (n === 0) return v >>> 0;
  return ((v >>> n) | (v << (32 - n))) >>> 0;
}

function ror8(v, count) {
  const n = count & 7;
  const b = v & 0xff;
  return ((b >>> n) | (b << (8 - n))) & 0xff;
}

function reverseBits(value) {
  let result = 0;
  for (let i = 0; i < 8; i++) {
    result = ((result << 1) | ((value >>> i) & 1)) & 0xff;
  }
  return result;
}

function zigzag64(value) {
  const [hi, lo] = fromNumber64(value);
  const sLo = (lo << 1) >>> 0;
  const sHi = ((hi << 1) | (lo >>> 31)) >>> 0;
  const sign = (hi & 0x80000000) !== 0 ? 0xffffffff : 0;
  return [(sHi ^ sign) >>> 0, (sLo ^ sign) >>> 0];
}

function getIV(iv, data) {
  let value = iv >>> 0;
  for (let i = 0; i < data.length; i++) {
    const b = data[i];
    if ((i & 1) === 0) {
      value = ((value >>> 4) ^ value ^ ((value << 6) >>> 0) ^ b) >>> 0;
    } else {
      const inner = ((value >>> 7) ^ value ^ (b | ((value << 12) >>> 0))) >>> 0;
      value = (~inner) >>> 0;
    }
  }
  return value;
}

function sumMD5(data) {
  let check = 0x20220420;
  for (let i = 0; i < 12; i++) {
    let temp;
    if ((i & 1) === 0) {
      temp = ((check >>> 3) ^ check) >>> 0;
      check = (data[i] ^ ((check << 7) >>> 0)) >>> 0;
    } else {
      temp = ((check >>> 5) ^ check) >>> 0;
      check = (data[i] | ((check << 11) >>> 0)) >>> 0;
      check = (~check) >>> 0;
    }
    check = (check ^ temp) >>> 0;
  }
  return ((check | 4) ^ 0x01000000) >>> 0;
}

function pkcs7Pad16(data) {
  const pad = 16 - (data.length % 16);
  const out = new Uint8Array(data.length + pad);
  out.set(data, 0);
  out.fill(pad, data.length);
  return out;
}
return { rol32, ror32, ror8, reverseBits, zigzag64, getIV, sumMD5, pkcs7Pad16 };
})();

__hgMods["sign/gorgon"] = (() => {
// x-gorgon header builder (ported from openhongguo internal/protocol/sign/gorgon.go).
const { be32, concatBytes, hexEncode, le32, md5Bytes, utf8Bytes } = __hgMods["crypto/bytes"];
const { MEDUSA_EMULATOR_FLAGS, MEDUSA_V5_SDK_CODE } = __hgMods["sign/const"];
const { reverseBits } = __hgMods["sign/prim"];

function rc4Gorgon(data, key) {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    s[i] = s[j];
  }
  const out = new Uint8Array(data.length);
  let i = 0;
  j = 0;
  for (let idx = 0; idx < data.length; idx++) {
    i = (i + 1) & 0xff;
    const x = s[i];
    j = (j + x) & 0xff;
    const y = s[j];
    s[i] = y;
    out[idx] = data[idx] ^ s[(y + y) & 0xff];
  }
  return out;
}

function xGorgonFlags(query, body, hasBody, khronos, random, flags) {
  const queryMD5 = md5Bytes(utf8Bytes(query));
  const bodyMD5 = hasBody ? md5Bytes(body) : new Uint8Array(16);
  const input = concatBytes(
    queryMD5.subarray(0, 4),
    bodyMD5.subarray(0, 4),
    new Uint8Array(4),
    le32(MEDUSA_V5_SDK_CODE),
    be32(khronos)
  );
  const key = new Uint8Array([
    0x4a,
    flags[0],
    0x16,
    (random >>> 8) & 0xff,
    0x47,
    0x6c,
    flags[1],
    random & 0xff,
  ]);
  const out = rc4Gorgon(input, key);
  const n = out.length;
  for (let i = 0; i < n; i++) {
    const value = out[i];
    const swapped = ((value >>> 4) | (value << 4)) & 0xff;
    const next = i + 1 < n ? out[i + 1] : out[0];
    out[i] = (~(reverseBits(next ^ swapped) ^ 20)) & 0xff;
  }
  const prefix = new Uint8Array([
    0x84,
    0x04,
    random & 0xff,
    (random >>> 8) & 0xff,
    flags[0],
    flags[1],
  ]);
  return hexEncode(concatBytes(prefix, out));
}

function xGorgon(query, body, hasBody, khronos, random) {
  return xGorgonFlags(query, body, hasBody, khronos, random, MEDUSA_EMULATOR_FLAGS);
}
return { xGorgonFlags, xGorgon };
})();

__hgMods["sign/helios"] = (() => {
// x-helios v5 header builder (ported from openhongguo internal/protocol/sign/helios.go).
const { add64, base64Encode, concatBytes, le32, readU64LE, ror64, utf8Bytes, writeU64LE, xor64 } = __hgMods["crypto/bytes"];
const { APP_ID, PLAYBACK_V5_LICENSE } = __hgMods["sign/const"];
const { pkcs7Pad16 } = __hgMods["sign/prim"];

function diffuse(words) {
  const table = [words[0]];
  let b0 = words[0];
  let b8 = words[1];
  const queue = words.slice(2);
  for (let i = 0; i < 34; i++) {
    let x8 = add64(ror64(b8, 8), b0);
    x8 = xor64(x8, [0, i]);
    queue.push(x8);
    x8 = xor64(x8, ror64(b0, 61));
    table.push(x8);
    b0 = x8;
    b8 = queue.shift();
  }
  return table;
}

function heliosV5(ts, random) {
  const seedHex = host.crypto.md5(concatBytes(le32(random >>> 0), utf8Bytes(APP_ID)));
  const ascii = utf8Bytes(seedHex);
  const words = [];
  for (let i = 0; i < 4; i++) {
    words.push(readU64LE(ascii, i * 8));
  }
  const table = diffuse(words);
  const text = pkcs7Pad16(utf8Bytes(`${ts >>> 0}-${PLAYBACK_V5_LICENSE}-${APP_ID}`));
  const parts = [le32(random >>> 0)];
  for (let at = 0; at < text.length; at += 16) {
    let a = readU64LE(text, at);
    let b = readU64LE(text, at + 8);
    for (let r = 0; r < 34; r++) {
      b = xor64(table[r], add64(a, ror64(b, 8)));
      a = xor64(b, ror64(a, 61));
    }
    const block = new Uint8Array(16);
    writeU64LE(block, 0, a);
    writeU64LE(block, 8, b);
    parts.push(block);
  }
  return base64Encode(concatBytes(...parts));
}
return { heliosV5 };
})();

__hgMods["crypto/sm3"] = (() => {
// Pure JS GM/T 0004-2012 SM3 hash (ported from openhongguo internal/protocol/sign/sm3.go).
const { readU32BE, writeU32BE } = __hgMods["crypto/bytes"];

function rol32(v, n) {
  const k = n & 31;
  return k === 0 ? v >>> 0 : ((v << k) | (v >>> (32 - k))) >>> 0;
}

function sm3FF(j, x, y, z) {
  if (j < 16) return (x ^ y ^ z) >>> 0;
  return ((x & y) | (x & z) | (y & z)) >>> 0;
}

function sm3GG(j, x, y, z) {
  if (j < 16) return (x ^ y ^ z) >>> 0;
  return ((x & y) | (~x & z)) >>> 0;
}

function sm3P0(x) {
  return (x ^ rol32(x, 9) ^ rol32(x, 17)) >>> 0;
}

function sm3P1(x) {
  return (x ^ rol32(x, 15) ^ rol32(x, 23)) >>> 0;
}

function sm3Sum(msg) {
  const data = msg instanceof Uint8Array ? msg : host.encoding.utf8(String(msg));
  const len = data.length;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[len] = 0x80;
  const bitLen = len * 8;
  writeU32BE(padded, paddedLen - 8, Math.floor(bitLen / 0x100000000) >>> 0);
  writeU32BE(padded, paddedLen - 4, bitLen >>> 0);

  const h = new Uint32Array([
    0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
    0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
  ]);
  const w = new Uint32Array(68);
  const wp = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = readU32BE(padded, off + i * 4);
    }
    for (let j = 16; j < 68; j++) {
      const x = (w[j - 16] ^ w[j - 9] ^ rol32(w[j - 3], 15)) >>> 0;
      w[j] = (sm3P1(x) ^ rol32(w[j - 13], 7) ^ w[j - 6]) >>> 0;
    }
    for (let j = 0; j < 64; j++) {
      wp[j] = (w[j] ^ w[j + 4]) >>> 0;
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let j = 0; j < 64; j++) {
      const tj = j < 16 ? 0x79cc4519 : 0x7a879d8a;
      const ss1 = rol32((rol32(a, 12) + e + rol32(tj, j)) >>> 0, 7);
      const ss2 = (ss1 ^ rol32(a, 12)) >>> 0;
      const tt1 = (sm3FF(j, a, b, c) + d + ss2 + wp[j]) >>> 0;
      const tt2 = (sm3GG(j, e, f, g) + hh + ss1 + w[j]) >>> 0;
      d = c;
      c = rol32(b, 9);
      b = a;
      a = tt1;
      hh = g;
      g = rol32(f, 19);
      f = e;
      e = sm3P0(tt2);
    }

    h[0] = (h[0] ^ a) >>> 0;
    h[1] = (h[1] ^ b) >>> 0;
    h[2] = (h[2] ^ c) >>> 0;
    h[3] = (h[3] ^ d) >>> 0;
    h[4] = (h[4] ^ e) >>> 0;
    h[5] = (h[5] ^ f) >>> 0;
    h[6] = (h[6] ^ g) >>> 0;
    h[7] = (h[7] ^ hh) >>> 0;
  }

  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    writeU32BE(out, i * 4, h[i]);
  }
  return out;
}
return { sm3Sum };
})();

__hgMods["sign/aes"] = (() => {
// Modified AES-V3 and Playback V5 AES (ported from openhongguo internal/protocol/sign/aes.go & playback_v5_aes.go).
const { concatBytes, le32 } = __hgMods["crypto/bytes"];
const { getPlaybackV5Sbox } = __hgMods["sign/const"];

const V5_INITIAL_WORDS = [0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9];
const V5_CON2 = [
  [2, 0, 3, 1],
  [1, 3, 2, 0],
  [3, 2, 1, 0],
  [2, 3, 1, 0],
];
const V5_ORDER = [
  [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
  [0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7],
  [0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7],
  [0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7],
];
const WIRE_BITS = [6, 5, 3, 4, 2, 7, 1, 0];
const COMPACT_BITS = [1, 7, 3, 6, 2, 0, 4, 5];

function xorBytes(a, b) {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = a[i] ^ b[i % b.length];
  }
  return out;
}

function expandAESWith(key, init, box) {
  const le = le32(init);
  const initial = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    initial.set(le, i * 4);
  }
  const expanded = new Uint8Array(48);
  expanded.set(xorBytes(initial, key), 0);
  let rounds = 8;
  for (let i = 4; i < 12; i++) {
    const at = 4 * (i - 1);
    let a = expanded[at];
    let b = expanded[at + 1];
    let c = expanded[at + 2];
    let d = expanded[at + 3];
    if ((i & 3) === 0) {
      const t = (((init >>> (rounds & 24)) ^ box[b]) & 0xff) >>> 0;
      b = box[c];
      c = box[d];
      d = box[a];
      a = t;
    }
    rounds = (rounds + 2) >>> 0;
    expanded[at + 4] = a ^ expanded[at - 12];
    expanded[at + 5] = b ^ expanded[at - 11];
    expanded[at + 6] = c ^ expanded[at - 10];
    expanded[at + 7] = d ^ expanded[at - 9];
  }
  const keys = [];
  for (let i = 0; i < 12; i++) {
    keys.push(expanded.subarray(i * 4, i * 4 + 4));
  }
  return keys;
}

function addCon(state, keys, keyOffset, con2) {
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      state[i][j] ^= keys[keyOffset + i][con2[j]];
    }
  }
}

function subState(state, box, con2) {
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      state[i][j] = box[state[i][j]];
    }
  }
  const old = state.map((row) => new Uint8Array(row));
  for (let i = 0; i < 4; i++) {
    state[i].set(old[con2[i]]);
  }
}

function shiftState(state, order) {
  const flat = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      flat[i * 4 + j] = state[i][j];
    }
  }
  for (let i = 0; i < 16; i++) {
    state[(i / 4) | 0][i % 4] = flat[order[i]];
  }
}

function shiftCon(state, con2) {
  const old = state.map((row) => new Uint8Array(row));
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      state[i][j] = old[i][con2[j]];
    }
  }
}

function xt(x) {
  let v = (x << 1) & 0xff;
  if ((x & 0x80) !== 0) {
    v ^= 0x1b;
  }
  return v;
}

function mixColumns(state) {
  for (let i = 0; i < 4; i++) {
    const t = state[0][i] ^ state[1][i] ^ state[2][i] ^ state[3][i];
    const u = state[0][i];
    state[0][i] ^= t ^ xt(state[0][i] ^ state[1][i]);
    state[1][i] ^= t ^ xt(state[1][i] ^ state[2][i]);
    state[2][i] ^= t ^ xt(state[2][i] ^ state[3][i]);
    state[3][i] ^= t ^ xt(state[3][i] ^ u);
  }
}

function aesV3Block(cipher, value) {
  const state = [
    new Uint8Array(value.subarray(0, 4)),
    new Uint8Array(value.subarray(4, 8)),
    new Uint8Array(value.subarray(8, 12)),
    new Uint8Array(value.subarray(12, 16)),
  ];
  addCon(state, cipher.keys, 0, cipher.con2);
  for (let i = 1; i < 3; i++) {
    subState(state, cipher.box, cipher.con2);
    shiftState(state, cipher.order);
    if (i === 1) {
      shiftCon(state, cipher.con2);
      mixColumns(state);
    }
    addCon(state, cipher.keys, i * 4, cipher.con2);
  }
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      state[i][j] ^= cipher.keys[4 + i][j];
    }
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    out.set(state[i], i * 4);
  }
  return out;
}

function encryptPlaybackV5(data, key, iv, timestamp) {
  const word = (timestamp >>> 0) & 3;
  const sboxAll = getPlaybackV5Sbox();
  const box = sboxAll.subarray(word * 256, (word + 1) * 256);
  const cipher = {
    box,
    con2: V5_CON2[word],
    order: V5_ORDER[word],
    keys: expandAESWith(key, V5_INITIAL_WORDS[word], box),
  };

  const plain = new Uint8Array(32);
  for (let i = 0; i < 31; i++) {
    for (let j = 0; j < 8; j++) {
      const at = i * 8 + j;
      if (at < data.length) {
        plain[i] |= ((data[at] >>> WIRE_BITS[j]) & 1) << COMPACT_BITS[j];
      }
    }
  }
  plain[31] = 1;

  const first = aesV3Block(cipher, xorBytes(plain.subarray(0, 16), iv));
  const second = aesV3Block(cipher, xorBytes(plain.subarray(16, 32), first));
  const bits = concatBytes(first, second);

  const out = new Uint8Array(data);
  for (let i = 0; i < 31; i++) {
    for (let j = 0; j < 8; j++) {
      const at = i * 8 + j;
      if (at < out.length) {
        out[at] =
          (out[at] & ~(1 << WIRE_BITS[j])) |
          (((bits[i] >>> COMPACT_BITS[j]) & 1) << WIRE_BITS[j]);
      }
    }
  }
  const result = new Uint8Array(1 + out.length);
  result[0] = bits[31];
  result.set(out, 1);
  return result;
}
return { expandAESWith, encryptPlaybackV5 };
})();

__hgMods["sign/f13"] = (() => {
// Medusa field 13 v5 digest computation (ported from openhongguo internal/protocol/sign/f13.go & f13_v5.go).
const { concatBytes, le32, readU32BE, readU32LE, writeU32BE, writeU32LE } = __hgMods["crypto/bytes"];
const { getIV, rol32, ror32, ror8 } = __hgMods["sign/prim"];

const BRANCH0_TT = new Uint32Array([
  0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
  0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
  0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
  0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
  0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
  0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
  0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
  0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586,
]);

const BRANCH0_INIT = new Uint32Array([
  0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f,
  984304912, 3005047866, 2874125293, 2152413264,
]);

const F13_V5_IV = new Uint32Array([0x79e0f2fb, 0xc8b52570, 0xebc2f8cd, 0x7c104d93]);
const F13_V5_FINAL = new Uint32Array([0x19be4866, 0xe85986b4, 0xe19b326e, 0x71d1d7d4]);
const F13_V5_PAD = new Uint8Array([0x84, 0x96, 0x77, 0x9d, 0xd4, 0x15, 0x0b, 0xf8]);

const F13_V5_K = new Uint32Array([
  0xa7aefe20, 0x7149f1d6, 0x47e4ca07, 0xe9b58f67, 0x93b924de, 0xc614d0f5, 0x38afe0ef, 0xb2bbad73,
  0xe24444c3, 0x9d3aec9b, 0xdf7b37e4, 0xd8b16d40, 0xf8ac31b8, 0x76b9a90b, 0x31d833ee, 0x953fce64,
  0x6a6b2b48, 0x8c138276, 0x6d24a010, 0x18da124b, 0xbbeb82ee, 0x39f7ea56, 0x149f4fe1, 0x229946bc,
  0x0327f309, 0xf4f50e66, 0x62d569aa, 0x78419f92, 0x4db088a7, 0x7430a018, 0xf31d88f4, 0x2f4ed651,
  0x9b13fe59, 0x45c5910d, 0x374bf0ec, 0xd5a5b69e, 0xefaceb16, 0x714f4811, 0x4c98233b, 0xc9e6e7b1,
  0xd0623b3f, 0xdf5e4f6f, 0xccb31244, 0xaddab856, 0x6faf9c9e, 0x62804e10, 0x6fa7e29d, 0x7e429d51,
  0xcdb31e01, 0xb339e419, 0xe497a8a3, 0xebeca6bc, 0x1746cd57, 0xfbf4f54a, 0xd5ea2a8b, 0xb4f02ed2,
  0x0512b192, 0xefad4d29, 0xd59bec05, 0x2a1436e2, 0xfaea73c1, 0x1ebdbae8, 0x8ff257bd, 0x2d59351d,
]);

const F13_V5_ORDER = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  0, 10, 5, 14, 3, 4, 15, 13, 6, 1, 12, 8, 9, 7, 11, 2,
  8, 10, 3, 1, 14, 3, 7, 2, 5, 0, 13, 9, 11, 4, 15, 12,
  8, 9, 15, 10, 2, 6, 5, 13, 13, 1, 7, 3, 11, 14, 4, 12,
];

const F13_V5_SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

function expandWords(data) {
  const count = (data.length / 4) | 0;
  const di = new Uint32Array(count + 112);
  for (let i = 0; i < count; i++) {
    di[i] = readU32BE(data, i * 4);
  }
  let di0 = di[0];
  for (let i = 0; i < 112; i++) {
    const di1 = di[i + 1];
    const di14 = di[i + 14];
    const r1 = (rol32(di1, 14) ^ rol32(di1, 25) ^ (di1 >>> 3)) >>> 0;
    const r2 = (rol32(di14, 13) ^ rol32(di14, 15) ^ (di14 >>> 10)) >>> 0;
    di[count + i] = (di0 + di[i + 9] + r1 + r2) >>> 0;
    di0 = di1;
  }
  return di;
}

function mixRounds(initialState, rounds, di, tt, ivV1) {
  const state = new Uint32Array(initialState);
  const n = state.length;
  for (let i = 0; i < rounds[0]; i++) {
    const base = (ivV1 + i) >>> 0;
    const w = di[base & 127];
    const s1 = state[rounds[1]];
    const s2 = state[rounds[2]];
    const s3 = state[rounds[3]];
    const s4 = state[rounds[4]];
    const s5 = state[rounds[5]];
    const s6 = state[rounds[6]];
    const s7 = state[rounds[7]];
    const n1 = (((s3 ^ s4) & s1) ^ s3) >>> 0;
    const n2 = (rol32(s1, 26) ^ rol32(s1, 21) ^ rol32(s1, 7)) >>> 0;
    const n4 = (w + n1 + n2 + tt[base & 63] + s5) >>> 0;
    const n5 = (rol32(s2, 30) ^ rol32(s2, 19) ^ rol32(s2, 10)) >>> 0;
    const n6 = ((s2 & s6) | ((s2 | s6) & s7)) >>> 0;
    const n7 = (n5 + n6) >>> 0;
    const old = state[rounds[9]];
    const last = state[n - 1];
    for (let k = n - 1; k > 0; k--) {
      state[k] = state[k - 1];
    }
    state[0] = last;
    state[rounds[10]] = (n7 + n4) >>> 0;
    state[rounds[8]] = (old + n4) >>> 0;
  }
  return state;
}

function f13V5Variant(querySM3, bodyMD5, ts) {
  return getIV(getIV(getIV(0x20230928, querySM3), bodyMD5), le32(ts)) & 15;
}

function f13V5Supported(variant) {
  return variant === 5 || variant === 12;
}

function f13V5Tail(head) {
  let h = 0x20220420;
  for (let i = 0; i < 8; i++) {
    const cb = head[i];
    if ((i & 1) === 0) {
      h = (((h << 7) >>> 0) ^ cb ^ (h >>> 3) ^ h) >>> 0;
    } else {
      h = (~((((h << 11) >>> 0) | cb) ^ (h >>> 5) ^ h)) >>> 0;
    }
  }
  const out = le32(h);
  out[0] &= 0xdb;
  out[3] ^= 1;
  return out;
}

function f13V5HeadMD5(querySM3, bodyMD5, ts) {
  const t = ts >>> 0;
  const input = new Uint8Array(52);
  input.set(querySM3, 0);
  input.set(bodyMD5, 32);
  writeU32LE(input, 48, t);
  const w = (at) => readU32LE(input, at);

  const pad = new Uint8Array(8);
  const padRot = ((t - 1) >>> 0) & 7;
  for (let i = 0; i < 8; i++) {
    pad[i] = ror8(F13_V5_PAD[i], padRot);
  }
  const m = new Uint32Array([
    w(36), w(32), readU32LE(pad, 0), w(24),
    w(40), w(28), readU32LE(pad, 4), w(44),
    w(0), w(4), w(8), 0x1a0,
    w(48), w(16), w(20), w(12),
  ]);

  const iv = new Uint32Array(4);
  const ivRot = ((t + 2) >>> 0) & 31;
  for (let i = 0; i < 4; i++) {
    iv[i] = ror32(F13_V5_IV[i], ivRot);
  }
  let a = iv[0];
  let b = iv[1];
  let c = iv[2];
  let d = iv[3];

  for (let i = 0; i < 64; i++) {
    let f;
    const round = (i / 16) | 0;
    if (round === 0) {
      f = (d ^ (b & (c ^ d))) >>> 0;
    } else if (round === 1) {
      f = (c ^ (d & (b ^ c))) >>> 0;
    } else if (round === 2) {
      f = (b ^ c ^ d) >>> 0;
    } else {
      f = (c ^ (b | ~d)) >>> 0;
    }
    const k = ror32(F13_V5_K[i], ((t + 3 + round) >>> 0) & 31);
    const x = (a + f + m[F13_V5_ORDER[i]] + k) >>> 0;
    const nextB = (b + rol32(x, F13_V5_SHIFT[i])) >>> 0;
    a = d;
    d = c;
    c = b;
    b = nextB;
  }

  const state = [a, b, c, d];
  const finalRot = ((t + 8) >>> 0) & 31;
  const out = new Uint8Array(16);
  for (let i = 0; i < 4; i++) {
    const val = (((iv[i] + state[i]) >>> 0) ^ ror32(F13_V5_FINAL[i], finalRot)) >>> 0;
    writeU32LE(out, i * 4, val);
  }
  return out;
}

function f13V5HeadSHA(querySM3, bodyMD5, ts) {
  const seed = 0x9d4a97c2;
  const count = (seed + (ts >>> 0)) >>> 0;
  const table = new Uint32Array(BRANCH0_TT.length);
  const tableRot = (count + 1) >>> 0;
  for (let i = 0; i < BRANCH0_TT.length; i++) {
    table[i] = ror32(BRANCH0_TT[i], tableRot);
  }
  const pad = new Uint8Array([0xfa, 0x45, 0x61, 0xd7]);
  const padShift = ((count + 2) >>> 0) & 7;
  for (let i = 0; i < 4; i++) {
    const v = pad[i];
    pad[i] = ((v | (v << 8)) >>> padShift) & 0xff;
  }
  const block = concatBytes(
    querySM3,
    bodyMD5,
    le32(ts),
    pad,
    new Uint8Array([0, 0, 0, 0, 0, 0, 1, 0xa0])
  );
  const words = expandWords(block);
  const initial = new Uint32Array(BRANCH0_INIT.length);
  for (let i = 0; i < BRANCH0_INIT.length; i++) {
    initial[i] = ror32(BRANCH0_INIT[i], count);
  }
  const state = mixRounds(initial, [96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7], words, table, seed);
  const result = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    writeU32BE(result, i * 4, (state[i] + initial[i]) >>> 0);
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = result[i] ^ result[i + 16];
  }
  return out;
}

function f13V5(querySM3, bodyMD5, ts) {
  const variant = f13V5Variant(querySM3, bodyMD5, ts);
  let head;
  if (variant === 5) {
    head = f13V5HeadMD5(querySM3, bodyMD5, ts);
  } else if (variant === 12) {
    head = f13V5HeadSHA(querySM3, bodyMD5, ts);
  } else {
    return null;
  }
  return concatBytes(head, f13V5Tail(head));
}
return { f13V5Variant, f13V5Supported, f13V5Tail, f13V5HeadMD5, f13V5HeadSHA, f13V5 };
})();

__hgMods["sign/proto"] = (() => {
// Minimal protobuf wire encoder (ported from openhongguo internal/protocol/sign/proto.go & playback.go).
const { concatBytes, fromNumber64, utf8Bytes } = __hgMods["crypto/bytes"];
const { zigzag64 } = __hgMods["sign/prim"];

function varint64(hi, lo) {
  let h = hi >>> 0;
  let l = lo >>> 0;
  const out = [];
  while (h !== 0 || l > 127) {
    out.push((l & 0x7f) | 0x80);
    l = ((l >>> 7) | (h << 25)) >>> 0;
    h = h >>> 7;
  }
  out.push(l & 0x7f);
  return new Uint8Array(out);
}

function varint(value) {
  const [hi, lo] = fromNumber64(value);
  return varint64(hi, lo);
}

function protoKey(tag, wire) {
  return varint(((tag >>> 0) * 8) + (wire & 7));
}

function protoBytes(tag, body) {
  if (!body || body.length === 0) return new Uint8Array(0);
  return concatBytes(protoKey(tag, 2), varint(body.length), body);
}

function protoString(tag, s) {
  if (!s) return new Uint8Array(0);
  return protoBytes(tag, utf8Bytes(s));
}

function protoSInt(tag, value) {
  const [hi, lo] = zigzag64(value);
  return concatBytes(protoKey(tag, 0), varint64(hi, lo));
}

function protoFloat(tag, value) {
  const b = new Uint8Array(4);
  const dv = new DataView(b.buffer);
  dv.setFloat32(0, value, true);
  return concatBytes(protoKey(tag, 5), b);
}

function protoEmpty(tag) {
  return concatBytes(protoKey(tag, 2), new Uint8Array([0]));
}

// Argus 551 uses unsigned varints and always emits length-delimited fields even if empty.
function pbVarint(tag, value) {
  return concatBytes(protoKey(tag, 0), varint(value));
}

function pbBytes(tag, body) {
  const b = body || new Uint8Array(0);
  return concatBytes(protoKey(tag, 2), varint(b.length), b);
}

function pbString(tag, s) {
  return pbBytes(tag, utf8Bytes(s || ""));
}
return { varint64, varint, protoKey, protoBytes, protoString, protoSInt, protoFloat, protoEmpty, pbVarint, pbBytes, pbString };
})();

__hgMods["sign/medusa"] = (() => {
// x-medusa v5 message assembly and sealing (ported from openhongguo internal/protocol/sign/medusa*.go).
const { base64Encode, concatBytes, le32, md5Bytes, readU32LE, sha256Bytes, utf8Bytes } = __hgMods["crypto/bytes"];
const { sm3Sum } = __hgMods["crypto/sm3"];
const { encryptPlaybackV5 } = __hgMods["sign/aes"];
const { APP_ID, MEDUSA_DEVICE_FLAGS, MEDUSA_DEVICE_STATUS, MEDUSA_EMULATOR_FLAGS, MEDUSA_V5_ENV_VERSION, MEDUSA_V5_PACKED_HEAD, MEDUSA_V5_SDK_CODE, MEDUSA_V5_SDK_VERSION, MEDUSA_V5_VERSION, PLAYBACK_PROFILES, PLAYBACK_V5_LICENSE, getPlaybackV5Magic, getPlaybackV5SignKey, playbackProfileMagic, playbackProfileSignKey } = __hgMods["sign/const"];
const { f13V5 } = __hgMods["sign/f13"];
const { protoBytes, protoEmpty, protoFloat, protoSInt, protoString } = __hgMods["sign/proto"];

const NOT_SET = "!notset!";
const UNSET_INT = -999999;
const NO_PERM = "!noperm!";
const NO_PERM_INT = -888888;
const MEDUSA_INSTALL_ANCHOR = 1795440816000;

function defaultMedusaEnv(launchMillis) {
  return {
    pid: 4321,
    ppid: 1234,
    launchMillis,
    clock18: 766353820,
    clock19: 16,
    clock20: -1072050540,
    channel: "xiaomi_8662_64",
    unH: 2398682137,
    sts: 27,
    fkd: 1963693275,
    pd: 1442983616,
    lp: "2|520830913092|521433182354|2078052786776|1081701896",
    fl: "0|0|2523408538|2586339478|997724116|0|0|0|0|606600138",
    status: MEDUSA_DEVICE_STATUS,
    device: null,
    counter: null,
  };
}

function envFlags(env) {
  return env.device ? MEDUSA_DEVICE_FLAGS : MEDUSA_EMULATOR_FLAGS;
}

function queryValue(query, name) {
  if (!query) return "";
  const params = new URLSearchParams(query);
  return params.get(name) || "";
}

function medusaDeviceOf(query, deviceID) {
  const model = queryValue(query, "device_type");
  if (!model) return null;
  const h = sha256Bytes(utf8Bytes("medusa-device\x00" + deviceID));
  const pick = (i, n) => (readU32LE(h, i * 4) % n) >>> 0;
  const storageBases = [106.83, 108.57, 229.36, 233.91, 487.62];
  const memoryBases = [5.37, 7.42, 11.18, 15.07];
  const storage = Math.fround(
    Math.fround(storageBases[pick(0, 5)]) + Math.fround(Math.fround(pick(1, 400)) / 1000)
  );
  const memory = Math.fround(
    Math.fround(memoryBases[pick(2, 4)]) + Math.fround(Math.fround(pick(3, 90)) / 1000)
  );
  const day = 24 * 60 * 60 * 1000;
  const storageFree = Math.fround(
    storage * Math.fround(Math.fround(0.25) + Math.fround(Math.fround(pick(5, 500)) / 1000))
  );
  const memoryFree = Math.fround(
    Math.fround(0.35) + Math.fround(Math.fround(pick(6, 900)) / 1000)
  );
  return {
    appVersion: queryValue(query, "version_name"),
    model,
    brand: queryValue(query, "device_brand"),
    osVersion: queryValue(query, "os_version"),
    installMillis: MEDUSA_INSTALL_ANCHOR - day - pick(4, 20 * day),
    storageGB: storage,
    storageFreeGB: storageFree,
    memoryGB: memory,
    memoryFreeGB: memoryFree,
  };
}

function xmxor(data, key) {
  const n = data.length;
  const encoded = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const at = (i * 4) & 28;
    const d0 = key[at];
    const d1 = key[at + 1];
    const rot4 = ((data[i] << 4) | (data[i] >>> 4)) & 0xff;
    let d2 = (rot4 + d0) & 0xff;
    d2 = (~d2 ^ d1) & 0xff;
    d2 = ((d2 << 3) | (d2 >>> 5)) & 0xff;
    d2 = (d2 + d1) & 0xff;
    d2 = (d2 ^ d0) & 0xff;
    encoded[n - i - 1] = (~d2) & 0xff;
  }
  const last = encoded[n - 1] ^ encoded[n - 2];
  const first = encoded[0];
  encoded[0] = ((~last & 0xff) + first) & 0xff;
  encoded[1] = ((encoded[0] ^ encoded[n - 1] ^ 254) + encoded[1]) & 0xff;
  const shifted = ((encoded[1] << 3) | (encoded[1] >>> 5)) & 0xff;
  const fix2 = (((last - first) & 0xff) ^ (shifted ^ 2)) & 0xff;
  encoded[2] = (encoded[2] + fix2) & 0xff;
  for (let i = 0; i < n - 4; i++) {
    const sh = ((encoded[i + 2] << 3) | (encoded[i + 2] >>> 5)) & 0xff;
    const temp = (sh ^ encoded[i + 1] ^ ((i + 3) & 0xff)) & 0xff;
    encoded[i + 3] = ((~temp & 0xff) + encoded[i + 3]) & 0xff;
  }
  encoded[n - 1] ^= encoded[n - 2];
  let sum = 0;
  for (let i = 1; i < n; i++) {
    sum = (sum + encoded[i]) >>> 0;
  }
  encoded[0] = ((encoded[0] ^ encoded[1]) + (sum & 0xff)) & 0xff;
  return encoded;
}

function keyHash(signKey, random) {
  const r = random >>> 0;
  const hash = sm3Sum(concatBytes(signKey, le32(r), signKey));
  const d1 = (r >>> 16) & 0xff;
  let d2 = (((d1 << 11) >>> 0) | (r >>> 24)) >>> 0;
  d2 = (d2 ^ (d1 >>> 5)) >>> 0;
  d2 = (d2 ^ d1) >>> 0;
  d2 = (~d2) >>> 0;
  return { hash, seed: le32(d2) };
}

function newMedusaV5Input(query, body, ts) {
  const querySM3 = sm3Sum(utf8Bytes(query));
  const bodyMD5 = body ? md5Bytes(body) : new Uint8Array(16);
  const digest = f13V5(querySM3, bodyMD5, ts >>> 0);
  if (!digest) return null;
  return { querySM3, bodyMD5, digest, ts: ts >>> 0 };
}

function medusaV5JSON(env) {
  return (
    `{"cmr":16777216,"cmr2":16777216,"un_h":${env.unH},"vpn":0,"sts":${env.sts},` +
    `"kd":0,"fkd":${env.fkd},"pd":${env.pd},"lp":${JSON.stringify(env.lp)},` +
    `"fl":${JSON.stringify(env.fl)},"dyn":"","do":0,"tk":true}`
  );
}

function medusaV5Device(deviceID, env) {
  const parts = [protoSInt(1, 1), protoString(3, APP_ID), protoString(4, deviceID)];
  for (let tag = 5; tag <= 40; tag++) {
    if (
      tag === 5 ||
      tag === 6 ||
      (tag >= 11 && tag <= 13) ||
      tag === 15 ||
      tag === 22 ||
      (tag >= 30 && tag <= 37)
    ) {
      parts.push(protoString(tag, NOT_SET));
    } else if (
      (tag >= 7 && tag <= 10) ||
      tag === 14 ||
      (tag >= 23 && tag <= 25) ||
      tag === 27 ||
      tag === 29 ||
      tag === 38
    ) {
      parts.push(protoSInt(tag, UNSET_INT));
    } else if (tag >= 16 && tag <= 21) {
      parts.push(protoFloat(tag, UNSET_INT));
    } else if (tag === 26 || tag === 28 || tag === 40) {
      parts.push(protoSInt(tag, env.launchMillis));
    }
  }
  return concatBytes(...parts);
}

function medusaV5DeviceBlock(deviceID, env, nowMillis) {
  const d = env.device;
  const str = (tag, s) => protoString(tag, s || NOT_SET);
  return concatBytes(
    protoSInt(1, 1),
    protoString(3, APP_ID),
    protoString(4, deviceID),
    protoString(5, NOT_SET),
    protoString(6, NO_PERM),
    protoSInt(7, NO_PERM_INT),
    protoSInt(8, NO_PERM_INT),
    protoSInt(9, 2),
    protoSInt(10, NO_PERM_INT),
    protoString(11, NOT_SET),
    protoString(12, "Asia/Shanghai,8"),
    protoString(13, "zh_CN"),
    protoSInt(14, 8),
    protoFloat(16, d.storageGB),
    protoFloat(17, d.storageFreeGB),
    protoFloat(18, d.memoryGB),
    protoFloat(19, d.memoryFreeGB),
    protoFloat(20, Math.fround(d.storageGB * 2)),
    protoFloat(21, Math.fround(d.storageFreeGB * 2)),
    str(22, d.osVersion),
    protoSInt(23, 60),
    protoSInt(24, 10),
    protoSInt(25, d.installMillis),
    protoSInt(26, env.launchMillis + 540),
    protoSInt(27, d.installMillis),
    protoSInt(28, nowMillis),
    protoSInt(29, 1),
    str(30, d.model),
    str(31, d.brand),
    protoString(32, NOT_SET),
    protoString(33, NOT_SET),
    protoString(34, NOT_SET),
    str(35, d.brand),
    protoString(36, NOT_SET),
    protoSInt(38, 3),
    protoSInt(40, env.launchMillis)
  );
}

function medusaV5Env(ts, deviceID, env, rnd, profile) {
  const envVersion = profile ? profile.envVersion : MEDUSA_V5_ENV_VERSION;
  const d = env.device;
  if (d) {
    let uptime = ts - Math.trunc(env.launchMillis / 1000);
    if (uptime < 1) uptime = 1;
    const version = d.appVersion || NOT_SET;
    const nowMillis = ts * 1000 + ((rnd.message >>> 0) % 1000);
    return concatBytes(
      protoSInt(1, uptime),
      protoString(6, envVersion),
      protoSInt(7, env.pid),
      protoString(8, env.channel),
      protoBytes(12, medusaV5DeviceBlock(deviceID, env, nowMillis)),
      protoEmpty(13),
      protoString(14, version),
      protoSInt(15, env.ppid),
      protoSInt(18, ts + env.clock18),
      protoSInt(19, ts + env.clock19),
      protoSInt(20, ts + env.clock20)
    );
  }
  return concatBytes(
    protoString(6, envVersion),
    protoSInt(7, env.pid),
    protoString(8, env.channel),
    protoBytes(12, medusaV5Device(deviceID, env)),
    protoEmpty(13),
    protoString(14, NOT_SET),
    protoSInt(15, env.ppid),
    protoSInt(18, ts + env.clock18),
    protoSInt(19, ts + env.clock19),
    protoSInt(20, ts + env.clock20)
  );
}

function medusaV5Message(input, deviceID, env, rnd, profile = null) {
  const prof = profile || PLAYBACK_PROFILES[0];
  const ts = input.ts >>> 0;
  const unset = 694367;
  let counters = concatBytes(
    protoSInt(1, unset),
    protoSInt(2, unset),
    protoSInt(3, unset),
    protoSInt(5, unset)
  );
  let appVersion = new Uint8Array(0);
  if (env.device) {
    const countVal = typeof env.counter === "number" ? env.counter : 21;
    counters = concatBytes(
      protoSInt(1, countVal),
      protoSInt(2, 5),
      protoSInt(3, unset),
      protoSInt(5, unset)
    );
    appVersion = protoString(7, env.device.appVersion);
  }
  return concatBytes(
    protoBytes(1, playbackProfileMagic(prof)),
    protoSInt(2, MEDUSA_V5_VERSION),
    protoSInt(3, rnd.message >>> 0),
    protoString(4, APP_ID),
    protoString(5, deviceID),
    protoString(6, prof.license),
    appVersion,
    protoString(8, prof.sdkVersion),
    protoSInt(9, prof.sdkCode),
    protoBytes(10, envFlags(env)),
    protoSInt(12, ts),
    protoBytes(13, input.digest),
    protoBytes(14, input.querySM3.subarray(0, 6)),
    protoBytes(15, counters),
    protoSInt(17, ts),
    protoString(20, "none"),
    protoSInt(21, env.status),
    protoBytes(23, medusaV5Env(ts, deviceID, env, rnd, prof)),
    protoString(24, medusaV5JSON(env))
  );
}

function sealMedusaV5(message, input, rnd, flags, profile = null) {
  const ts = input.ts >>> 0;
  const prof = profile || PLAYBACK_PROFILES[0];
  const signKey = playbackProfileSignKey(prof);
  const { hash, seed } = keyHash(signKey, rnd.key >>> 0);
  const transformed = concatBytes(flags, xmxor(message, hash));
  transformed.reverse();
  for (let i = 0; i < transformed.length; i++) {
    transformed[i] ^= seed[(~i) & 3];
  }
  const check =
    (0x18000001 | ((input.querySM3[0] & 63) << 14) | ((input.digest[0] & 63) << 8)) >>> 0;
  const packed = concatBytes(
    new Uint8Array([MEDUSA_V5_PACKED_HEAD]),
    le32(rnd.packed >>> 0),
    le32(check),
    transformed,
    new Uint8Array([(rnd.key >>> 16) & 0xff, (rnd.key >>> 24) & 0xff])
  );
  const key = md5Bytes(signKey.subarray(0, 16));
  const iv = md5Bytes(signKey.subarray(16));
  const encrypted = encryptPlaybackV5(packed, key, iv, ts);
  const prefix = concatBytes(le32(MEDUSA_V5_VERSION), playbackProfileMagic(prof));
  for (let i = 0; i < prefix.length; i++) {
    prefix[i] ^= (ts >>> ((i & 3) * 8)) & 0xff;
  }
  return base64Encode(
    concatBytes(
      prefix,
      new Uint8Array([rnd.key & 0xff, (rnd.key >>> 8) & 0xff, 0, 1]),
      encrypted
    )
  );
}

function assembleMedusaV5(input, deviceID, env, rnd, profile = null) {
  const msg = medusaV5Message(input, deviceID, env, rnd, profile);
  return sealMedusaV5(msg, input, rnd, envFlags(env), profile);
}
return { defaultMedusaEnv, envFlags, queryValue, medusaDeviceOf, xmxor, keyHash, newMedusaV5Input, medusaV5DeviceBlock, medusaV5Message, sealMedusaV5, assembleMedusaV5 };
})();

__hgMods["sign/playback"] = (() => {
// Legacy playback Argus 551 (Simon 64/128 + AES-128-CBC) and Ladon headers
// (ported from openhongguo internal/protocol/sign/playback.go).
const { add64, and64, base64Encode, concatBytes, le32, not64, readU64LE, rol64, ror64, utf8Bytes, writeU64LE, xor64 } = __hgMods["crypto/bytes"];
const { sm3Sum } = __hgMods["crypto/sm3"];
const { ARGUS_MASK, ARGUS_TAIL, PLAYBACK_LICENSE_ID, getArgusAESIV, getArgusAESKey, getArgusSignKey } = __hgMods["sign/const"];
const { queryValue } = __hgMods["sign/medusa"];
const { pkcs7Pad16 } = __hgMods["sign/prim"];
const { pbBytes, pbString, pbVarint } = __hgMods["sign/proto"];

function simonKeySchedule() {
  const signKey = getArgusSignKey();
  const k = new Array(72);
  for (let i = 0; i < 4; i++) {
    k[i] = readU64LE(signKey, i * 8);
  }
  // z = 0x3dc94c3a046d678b
  const zHi = 0x3dc94c3a;
  const zLo = 0x046d678b;
  for (let i = 4; i < 72; i++) {
    let x = xor64(ror64(k[i - 1], 3), k[i - 3]);
    x = xor64(x, ror64(x, 1));
    const shift = (i - 4) % 62;
    const zBit = shift < 32 ? (zLo >>> shift) & 1 : (zHi >>> (shift - 32)) & 1;
    k[i] = xor64(xor64(not64(k[i - 4]), x), [0, (zBit ^ 3) >>> 0]);
  }
  return k;
}

function simonEncryptInPlace(plain) {
  const keys = simonKeySchedule();
  for (let at = 0; at < plain.length; at += 16) {
    let a = readU64LE(plain, at);
    let b = readU64LE(plain, at + 8);
    for (let r = 0; r < keys.length; r++) {
      const f = xor64(and64(rol64(b, 1), rol64(b, 8)), rol64(b, 2));
      const nextB = xor64(xor64(a, f), keys[r]);
      a = b;
      b = nextB;
    }
    writeU64LE(plain, at, a);
    writeU64LE(plain, at + 8, b);
  }
}

function playbackAID(query) {
  return queryValue(query, "aid") || "1967";
}

function argusHeader(query, bodyMD5, ts, nonce, aid, deviceID, installID) {
  const bodyHash = sm3Sum(bodyMD5);
  const queryBytes = query === "" ? new Uint8Array(16) : utf8Bytes(query);
  const queryHash = sm3Sum(queryBytes);

  const counters = concatBytes(
    pbVarint(1, 1),
    pbVarint(2, 1),
    pbVarint(3, 1),
    pbVarint(7, 0xc792eccc)
  );
  const device = concatBytes(pbString(1, "NX551J"), pbVarint(2, 8196), pbVarint(4, 0x80e0d800));
  const bean = concatBytes(
    pbVarint(1, 1077940818),
    pbVarint(2, 2),
    pbVarint(3, nonce >>> 0),
    pbString(4, aid),
    pbString(5, deviceID),
    pbString(6, PLAYBACK_LICENSE_ID),
    pbString(7, queryValue(query, "version_name")),
    pbString(8, "v04.04.05-ov-android"),
    pbVarint(9, 134744640),
    pbBytes(10, new Uint8Array(8)),
    pbVarint(11, 0),
    pbVarint(12, ((ts >>> 0) << 1) >>> 0),
    pbBytes(13, bodyHash.subarray(0, 6)),
    pbBytes(14, queryHash.subarray(0, 6)),
    pbBytes(15, counters),
    pbString(16, installID),
    pbString(20, "none"),
    pbVarint(21, 738),
    pbBytes(23, device),
    pbVarint(25, 2)
  );

  const plain = pkcs7Pad16(bean);
  simonEncryptInPlace(plain);

  const frame = concatBytes(ARGUS_MASK, plain, ARGUS_TAIL);
  for (let i = ARGUS_MASK.length; i < frame.length; i++) {
    frame[i] ^= ARGUS_MASK[i % ARGUS_MASK.length];
  }
  frame.reverse();
  const padded = pkcs7Pad16(concatBytes(frame, new Uint8Array([0x61, 0x6f])));
  const encrypted = host.crypto.aes({
    mode: "cbc",
    key: getArgusAESKey(),
    iv: getArgusAESIV(),
    data: padded,
    decrypt: false,
    padding: "none",
  });
  return base64Encode(concatBytes(new Uint8Array([0xf2, 0x81]), encrypted));
}

function ladonHeader(ts, nonce, aid) {
  const seed = le32(nonce >>> 0);
  const hexKey = utf8Bytes(host.crypto.md5(concatBytes(seed, utf8Bytes(aid))));

  const keys = new Array(34);
  let k = readU64LE(hexKey, 0);
  let p0 = readU64LE(hexKey, 8);
  let p1 = readU64LE(hexKey, 16);
  let p2 = readU64LE(hexKey, 24);
  for (let i = 0; i < 34; i++) {
    keys[i] = k;
    const x = xor64(add64(ror64(p0, 8), k), [0, i]);
    p0 = p1;
    p1 = p2;
    p2 = x;
    k = xor64(x, rol64(k, 3));
  }

  const plain = pkcs7Pad16(utf8Bytes(`${ts >>> 0}-${PLAYBACK_LICENSE_ID}-${aid}`));
  for (let at = 0; at < plain.length; at += 16) {
    let a = readU64LE(plain, at);
    let b = readU64LE(plain, at + 8);
    for (let r = 0; r < 34; r++) {
      b = xor64(keys[r], add64(a, ror64(b, 8)));
      a = xor64(b, rol64(a, 3));
    }
    writeU64LE(plain, at, a);
    writeU64LE(plain, at + 8, b);
  }
  return base64Encode(concatBytes(seed, plain));
}
return { playbackAID, argusHeader, ladonHeader };
})();

__hgMods["sign/request"] = (() => {
// Request signing entry points (ported from openhongguo internal/protocol/sign/request.go & playback_v5.go).
const { base64Encode, be32, le32, md5Bytes, readU32LE, utf8Bytes } = __hgMods["crypto/bytes"];
const { xGorgonFlags } = __hgMods["sign/gorgon"];
const { heliosV5 } = __hgMods["sign/helios"];
const { assembleMedusaV5, defaultMedusaEnv, envFlags, medusaDeviceOf, newMedusaV5Input, queryValue } = __hgMods["sign/medusa"];
const { argusHeader, ladonHeader, playbackAID } = __hgMods["sign/playback"];

const MEDUSA_PROCESS_CACHE_KEY = "medusa_process_env";

const UNRESERVED = new Set(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()".split("")
);

function encodeComponent(s) {
  const bytes = utf8Bytes(String(s));
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    const ch = String.fromCharCode(c);
    if (c < 128 && UNRESERVED.has(ch)) {
      out += ch;
    } else {
      out += "%" + c.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

function encodeQuery(pairs) {
  return pairs.map(([k, v]) => `${encodeComponent(k)}=${encodeComponent(v)}`).join("&");
}

function randUint32() {
  return readU32LE(host.crypto.randomBytes(4), 0);
}

function drawEntropy(nowMillis) {
  const buf = host.crypto.randomBytes(16);
  const low32 = readU32LE(buf, 0);
  const u16 = buf[8] | (buf[9] << 8);
  const gorgonRnd = buf[12] | (buf[13] << 8);
  return {
    envLaunch: 100 + (low32 % 21),
    envPID: 10001 + (u16 % 2000),
    nowSecs: Math.trunc(nowMillis / 1000),
    messageRandom: readU32LE(buf, 0),
    random: readU32LE(buf, 4),
    packedRandom: readU32LE(buf, 8),
    gorgonRandom: gorgonRnd,
    heliosRandom: readU32LE(buf, 12),
  };
}

function medusaRandomOf(ent) {
  return {
    message: (ent.messageRandom >>> 0) & 0x7fffffff,
    key: (ent.random >>> 0) & 0x7fffffff,
    packed: (ent.packedRandom >>> 0) & 0x7fffffff,
  };
}

function loadProcessMedusaEnv(nowMillis) {
  let state = null;
  try {
    const raw = host.cache.get(MEDUSA_PROCESS_CACHE_KEY);
    if (raw) state = JSON.parse(raw);
  } catch {
    state = null;
  }
  if (!state) {
    const rnd = host.crypto.randomBytes(8);
    const r0 = readU32LE(rnd, 0);
    const r1 = readU32LE(rnd, 4);
    state = {
      launchMillis: nowMillis,
      pid: 3000 + (r0 % 25000),
      ppid: 500 + (r1 % 700),
      counter: 20 + (r0 % 100),
    };
  }
  state.counter += 1;
  try {
    host.cache.set(MEDUSA_PROCESS_CACHE_KEY, JSON.stringify(state));
  } catch {
    // Non-fatal if cache is unavailable.
  }
  const env = defaultMedusaEnv(state.launchMillis);
  env.pid = state.pid;
  env.ppid = state.ppid;
  env.counter = state.counter;
  return env;
}

function requestMedusaEnv(query, deviceID, nowMillis, customEnv) {
  const env = customEnv ? { ...customEnv } : loadProcessMedusaEnv(nowMillis);
  if (!customEnv || customEnv.device === undefined) {
    env.device = medusaDeviceOf(query, deviceID);
  }
  return env;
}

function signRequest(
  path,
  pairs,
  nowMillis,
  deviceID,
  versionName,
  body = null,
  entropy = null,
  customEnv = null
) {
  const ent = entropy ? { ...entropy } : drawEntropy(nowMillis);
  const hasBody = body !== null && body !== undefined;
  let query = "";
  let ticket = nowMillis;
  let khronos = Math.trunc(nowMillis / 1000) >>> 0;
  let medusaIn = null;

  for (let offset = 0; offset < 256; offset++) {
    ticket = nowMillis + offset;
    khronos = Math.trunc(ticket / 1000) >>> 0;
    const withTicket = [
      ...pairs,
      ["ts", String(khronos)],
      ["_rticket", String(ticket)],
    ];
    query = encodeQuery(withTicket);
    medusaIn = newMedusaV5Input(query, hasBody ? body : null, khronos);
    if (medusaIn) break;
  }
  if (!medusaIn) {
    throw new Error("medusa v5 signing branch unavailable");
  }
  if (!ent.nowSecs) {
    ent.nowSecs = khronos;
  }
  const env = requestMedusaEnv(query, deviceID, nowMillis, customEnv);
  const headers = {
    Accept: "application/json; charset=utf-8,application/x-protobuf",
    "x-xs-from-web": "0",
    "x-ss-req-ticket": String(ticket),
    "x-tt-request-tag": "t=0;n=0",
    "sdk-version": "2",
    "passport-sdk-version": "50561",
    "x-vc-bdturing-sdk-version": "3.7.2.cn",
    "x-khronos": String(khronos),
    "x-ladon": base64Encode(be32(khronos)),
    "x-argus": base64Encode(le32(khronos)),
    "x-gorgon": xGorgonFlags(query, body, hasBody, khronos, ent.gorgonRandom, envFlags(env)),
    "x-helios": heliosV5(khronos, ent.heliosRandom),
    "x-medusa": assembleMedusaV5(medusaIn, deviceID, env, medusaRandomOf(ent)),
    "x-tt-dt": "",
  };
  if (hasBody) {
    headers["Content-Type"] = "application/json; charset=UTF-8";
    headers["x-ss-stub"] = host.crypto.md5(body).toUpperCase();
  }
  return { query, headers };
}

function signGET(pairs, nowMillis, deviceID, versionName, entropy = null, customEnv = null) {
  return signRequest(
    "/reading/bookapi/search/tab/v",
    pairs,
    nowMillis,
    deviceID,
    versionName,
    null,
    entropy,
    customEnv
  );
}

function signPOST(
  path,
  pairs,
  nowMillis,
  deviceID,
  versionName,
  body,
  entropy = null,
  customEnv = null
) {
  return signRequest(path, pairs, nowMillis, deviceID, versionName, body, entropy, customEnv);
}

function signPlaybackPOST(
  path,
  pairs,
  nowMillis,
  deviceID,
  versionName,
  body,
  entropy = null,
  customEnv = null,
  nonces = null
) {
  const { query, headers } = signRequest(
    path,
    pairs,
    nowMillis,
    deviceID,
    versionName,
    body,
    entropy,
    customEnv
  );
  const ts = Number(headers["x-khronos"]) >>> 0;
  const bodyMD5 = body && body.length > 0 ? md5Bytes(body) : new Uint8Array(16);
  const aid = playbackAID(query);
  const argusNonce = nonces ? nonces.argus >>> 0 : randUint32();
  const ladonNonce = nonces ? nonces.ladon >>> 0 : randUint32();
  headers["x-argus"] = argusHeader(
    query,
    bodyMD5,
    ts,
    argusNonce,
    aid,
    queryValue(query, "device_id"),
    queryValue(query, "iid")
  );
  headers["x-ladon"] = ladonHeader(ts, ladonNonce, aid);
  // Keep x-medusa on legacy playback: since 2026-11-23 the service returns an empty
  // 200 body when x-medusa (device layout, field 21 = 369) is omitted (openhongguo#25).
  return { query, headers };
}

function signPlaybackV5(pairs, nowMillis, body, entropy = null, customEnv = null, profile = null) {
  const ts = Math.trunc(nowMillis / 1000) >>> 0;
  const hasBody = body !== null && body !== undefined;
  const withTicket = pairs.map(([k, v]) => [k, v]);
  let slot = withTicket.findIndex(([k]) => k === "_rticket");
  if (slot < 0) {
    withTicket.push(["_rticket", ""]);
    slot = withTicket.length - 1;
  }
  const tsSlot = withTicket.findIndex(([k]) => k === "ts");
  if (tsSlot >= 0) withTicket[tsSlot][1] = String(ts);
  for (let offset = 0; offset < 1024; offset++) {
    withTicket[slot][1] = String(nowMillis + offset);
    const query = encodeQuery(withTicket);
    const medusaIn = newMedusaV5Input(query, hasBody ? body : null, ts);
    if (!medusaIn) continue;
    const ent = entropy ? { ...entropy } : drawEntropy(nowMillis);
    const deviceID = queryValue(query, "device_id");
    const env = requestMedusaEnv(query, deviceID, nowMillis, customEnv);
    const headers = {
      "x-khronos": String(ts),
      "x-helios": heliosV5(ts, ent.heliosRandom),
      "x-medusa": assembleMedusaV5(medusaIn, deviceID, env, medusaRandomOf(ent), profile),
    };
    if (hasBody) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["x-ss-stub"] = host.crypto.md5(body).toUpperCase();
    }
    return { query, headers };
  }
  throw new Error("playback V5 signing branch unavailable");
}
return { encodeComponent, encodeQuery, signRequest, signGET, signPOST, signPlaybackPOST, signPlaybackV5 };
})();

__hgMods["client"] = (() => {
// Pure JavaScript Hongguo anonymous client (ported from openhongguo sdk/).
const { fromUtf8, hexEncode, readU32BE } = __hgMods["crypto/bytes"];
const { deriveContentKey } = __hgMods["crypto/spade"];
const { ErrCode, HongguoError, isErr, isRetryable, retryAfterSeconds } = __hgMods["errors"];
const { AID, CREDENTIAL_HEADER_NAMES, DEFAULT_API_ORIGIN, DEFAULT_DEVICE, DEFAULT_DISTRIBUTION_ORIGIN, DEFAULT_LEGACY_ORIGIN, DEFAULT_REGISTER_ORIGIN, DANMAKU_FALLBACK_DURATION, PATH_ALBUM, PATH_CELL_CHANGE, PATH_DANMAKU, PATH_DISCOVER, PATH_PLAN, PATH_PLAYBACK, PATH_PLAYBACK_PRELOAD, PATH_PLAYBACK_V5, PATH_PLAYBACK_V5_LEGACY, PATH_VIDEO_TAB, VIDEO_TAB_UA, PATH_PROFILE, PATH_RANK_CELLS, PATH_REGISTER, PATH_SEARCH, PATH_SERIES, PATH_SERIES_BATCH, PATH_SERIES_MULTI, PATH_SHORT_FILTER, PATH_SUBSCRIBE_LIST, PATH_SUGGEST, PATH_USER_WORKS, SEARCH_TAB_SHORT_PLAY, SHOW_TYPE_DETAIL_RELATED_VIDEO, VERSION_NAME, deviceOrDefault, playbackUserAgent, userAgent } = __hgMods["protocol/app"];
const { resolveDiscoverChannel, resolveSearchTab, searchOffset } = __hgMods["protocol/channel"];
const { authCode, baseStatus, businessCode, classifyCode, codeName, deviceRejected } = __hgMods["protocol/codes"];
const { decodeDanmakuCursor, decodeFeedCursor, decodeShortCursor, decodeWorksCursor, encodeDanmakuCursor, encodeFeedCursor, encodeShortCursor, encodeWorksCursor, validDate } = __hgMods["protocol/cursor"];
const { parseJSONSafe } = __hgMods["protocol/json"];
const { discoverContinuationTab, parseAlbum, parseCellChange, parseDanmaku, parseDiscoverTab, parseHotSearch, parseNewReleases, parsePlanCells, parsePlayback, parseProfile, parseSearchTab, parseSeasons, parseSeries, parseSeriesBatch, parseShortFilter, parseShortRank, parseSuggest, parseUserWorks, parseWorksTab } = __hgMods["protocol/parse"];
const { buildRegisterBody, contentMD5, parseRegister } = __hgMods["protocol/register"];
const { SHORT_FILTER_KEYS, albumBody, danmakuBody, deviceQueryPairs, legacyPlaybackBody, playbackBody, playbackV5Body, playbackV5Pairs, readingRequestID, videoTabPairs, seriesBatchBody, seriesBody, seriesMultiBody, shortFilterBody, signedCellChangePairs, signedDiscoverPairsIn, signedHotSearchPairs, signedNewReleasePairs, signedPlanPairs, signedProfilePairs, signedSearchPairsFor, signedSeasonPairs, signedShortRankPairs, signedSuggestPairs, userWorksBody, userWorksTabsBody } = __hgMods["protocol/request"];
const { signGET, signPOST, signPlaybackPOST, signPlaybackV5 } = __hgMods["sign/request"];
const { PLAYBACK_PROFILES } = __hgMods["sign/const"];

const PROFILE_STORAGE_KEY = "hongguo_device_profile";
const DURATION_CACHE_PREFIX = "hongguo_ep_dur:";
const DURATION_CACHE_TTL_SEC = 3600;
const SEEN_CACHE_PREFIX = "hongguo_seen:";
const SEEN_CACHE_TTL_SEC = 1800;
// A filter or ranking page asked for with a cursor is kept under the md5 of
// the cursor: the server remembers per session what it has sent, so the
// same request sent again gets the next batch, not the same page.
const CURSOR_PAGE_PREFIX = "hongguo_page:";
const CURSOR_PAGE_TTL_SEC = 1800;
const MAX_CACHED_SEEN = 4000;
const DEVICE_ROTATE_LOCK_KEY = "hongguo_device_rotating";
// The lock lapses this long after it was last renewed: a call cancelled
// while it holds the lock runs no finally, so the lock must lapse by itself.
const DEVICE_ROTATE_LOCK_TTL_SEC = 2;
const DEVICE_ROTATE_RENEW_MS = 500;
// Without host.cache.add, a call writes the lock, waits this long and reads
// it back: of the calls that wrote at once, the last writer holds it.
const DEVICE_ROTATE_SETTLE_MS = 30;
const DEVICE_ROTATE_WAIT_MS = 12000;
const DEVICE_ROTATE_POLL_MS = 40;
const SERIES_BATCH_SIZE = 10;
const MAX_RETRY_WAIT_MS = 2000;

const SEASON_SUFFIX_RE = /\s*(第\s*[0-9一二三四五六七八九十百]+\s*[季部期]|[0-9]+)\s*$/;

const SEARCH_FILTERS = new Set([
  "content_type_short_play",
  "content_type_dynamic_comic",
  "content_type_ai_dynamic_comic",
  "content_type_long_video",
  "search_range_unread",
]);

function isAbortError(err) {
  return Boolean(err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
}

function makeAbortError() {
  const err = new Error("aborted");
  err.name = "AbortError";
  return err;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(makeAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      resolve();
    }, ms);
    function onAbort() {
      if (typeof clearTimeout === "function") clearTimeout(timer);
      reject(makeAbortError());
    }
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function readRotateLock() {
  try {
    const raw = host.cache.get(DEVICE_ROTATE_LOCK_KEY);
    if (!raw) return null;
    const lock = JSON.parse(raw);
    if (!lock || typeof lock.token !== "string") return null;
    // host.cache drops the lock when it lapses; this guards a host that keeps
    // it a little longer.
    if (Date.now() - (Number(lock.at) || 0) > DEVICE_ROTATE_LOCK_TTL_SEC * 1000) return null;
    return lock;
  } catch {
    return null;
  }
}

// acquireRotateLock takes the device lock shared by every call of the
// plugin, or returns null while another call holds it. The lock is renewed
// every DEVICE_ROTATE_RENEW_MS until released, and lapses within
// DEVICE_ROTATE_LOCK_TTL_SEC once its holder stops renewing it. With
// host.cache.add the lock is taken atomically; without it, a call writes the
// lock, waits DEVICE_ROTATE_SETTLE_MS and holds it only if the lock it reads
// back is still its own.
async function acquireRotateLock() {
  const token = hexEncode(host.crypto.randomBytes(8));
  const value = () => JSON.stringify({ token, at: Date.now() });
  try {
    if (typeof host.cache.add === "function") {
      if (!host.cache.add(DEVICE_ROTATE_LOCK_KEY, value(), DEVICE_ROTATE_LOCK_TTL_SEC)) return null;
    } else {
      if (readRotateLock()) return null;
      host.cache.set(DEVICE_ROTATE_LOCK_KEY, value(), DEVICE_ROTATE_LOCK_TTL_SEC);
      await sleep(DEVICE_ROTATE_SETTLE_MS);
      if (readRotateLock()?.token !== token) return null;
    }
  } catch {
    // Without a working cache there is nothing to coordinate with.
  }
  let released = false;
  let timer = null;
  const renew = () => {
    if (released) return;
    try {
      if (readRotateLock()?.token === token) {
        host.cache.set(DEVICE_ROTATE_LOCK_KEY, value(), DEVICE_ROTATE_LOCK_TTL_SEC);
      }
    } catch {
      // Ignore cache errors.
    }
    timer = setTimeout(renew, DEVICE_ROTATE_RENEW_MS);
  };
  timer = setTimeout(renew, DEVICE_ROTATE_RENEW_MS);
  return {
    token,
    release() {
      released = true;
      if (typeof clearTimeout === "function") clearTimeout(timer);
      try {
        if (readRotateLock()?.token === token) host.cache.delete(DEVICE_ROTATE_LOCK_KEY);
      } catch {
        // Ignore cache errors.
      }
    },
  };
}

function validID(id) {
  return typeof id === "string" && id.length >= 4 && id.length <= 25 && /^[0-9]+$/.test(id);
}

function randomInt31() {
  return readU32BE(host.crypto.randomBytes(4), 0) & 0x7fffffff;
}

function newAnonymousProfile(device, nowMs) {
  return {
    cdid: host.crypto.uuid(),
    openudid: hexEncode(host.crypto.randomBytes(8)),
    clientudid: host.crypto.uuid(),
    oaid: host.crypto.uuid(),
    req_id: host.crypto.uuid(),
    device_id_str: "",
    install_id_str: "",
    ttreq: "",
    store_region: "",
    store_region_src: "",
    created_at: new Date(nowMs).toISOString(),
    device: deviceOrDefault(device),
  };
}

function guestReady(p) {
  return Boolean(
    p &&
      p.device_id_str &&
      p.install_id_str &&
      p.device_id_str !== "0" &&
      p.install_id_str !== "0"
  );
}

// guestCookie is the Cookie header of a guest device: the same cookies the
// SDK sends, or none before the device has a ticket. The plugin always sends
// it explicitly, even empty, so the host never adds cookies from its own jar
// (plugin-design.md §11), such as those of a device already replaced.
function guestCookie(p) {
  if (!p || !p.ttreq) return "";
  return (
    `passport_csrf_token=; passport_csrf_token_default=; ` +
    `store-region=${p.store_region || ""}; store-region-src=${p.store_region_src || ""}; ` +
    `install_id=${p.install_id_str}; ttreq=${p.ttreq}`
  );
}

function extractResponseCookies(headers) {
  const cookies = {};
  if (!headers) return cookies;
  let list = [];
  if (typeof headers.getSetCookie === "function") {
    list = headers.getSetCookie();
  } else {
    const raw = headers.get("set-cookie");
    if (raw) {
      // Split comma-joined Set-Cookie headers without splitting Expires=Thu, 01 Jan ...
      list = raw.split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
    }
  }
  for (const entry of list) {
    const first = String(entry).split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (name) cookies[name] = val;
    }
  }
  return cookies;
}

function shortFilterScene(genre) {
  if (!genre || genre === "short_play") return "default";
  if (genre === "comic_series" || genre === "ai_series") return genre;
  throw new Error(`unknown short-drama genre ${JSON.stringify(genre)}`);
}

function sameSelections(a, b) {
  const norm = (m) => {
    const out = {};
    if (!m) return out;
    for (const [k, v] of Object.entries(m)) {
      if (Array.isArray(v) && v.length > 0) out[k] = v.join(",");
    }
    return out;
  };
  const na = norm(a);
  const nb = norm(b);
  const ka = Object.keys(na);
  if (ka.length !== Object.keys(nb).length) return false;
  return ka.every((k) => na[k] === nb[k]);
}

function seasonBaseTitle(title) {
  let t = String(title || "").trim();
  if (!t) return t;
  const m = SEASON_SUFFIX_RE.exec(t);
  if (m && m.index > 0) {
    t = t.slice(0, m.index).trim();
  }
  return t;
}

function sortSeasons(seasons) {
  seasons.sort((a, b) => {
    if (a.index !== b.index) return a.index - b.index;
    return a.seriesId < b.seriesId ? -1 : a.seriesId > b.seriesId ? 1 : 0;
  });
}

function mergeSeries(base, extra) {
  const seen = new Set();
  const out = [];
  for (const item of [...base, ...extra]) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

class HongguoClient {
  constructor(options = {}) {
    this.apiOrigin = (options.apiOrigin || DEFAULT_API_ORIGIN).replace(/\/+$/, "");
    this.registerOrigin = (options.registerOrigin || DEFAULT_REGISTER_ORIGIN).replace(/\/+$/, "");
    this.distOrigin = (options.distOrigin || DEFAULT_DISTRIBUTION_ORIGIN).replace(/\/+$/, "");
    // legacy 取址通道的主机与 API 主机不同（官方客户端实测 reading.snssdk.com）。
    this.legacyOrigin = (options.legacyOrigin || DEFAULT_LEGACY_ORIGIN).replace(/\/+$/, "");
    this.device = deviceOrDefault(options.device || DEFAULT_DEVICE);
    this.retryAttempts = options.retryAttempts ?? 3;
    this.deviceResets = options.deviceResets ?? 3;
    this.clock = options.clock || (() => Date.now());
    this.fetchFn = options.fetch || ((url, init) => fetch(url, init));
    this._inflightRegister = null;
    // signal, when given, cuts off every request of this client.
    this.signal = options.signal || null;
  }

  _loadProfile() {
    try {
      const raw = host.storage.get(PROFILE_STORAGE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  _saveProfile(profile) {
    host.storage.set(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  }

  _resetProfile() {
    host.storage.delete(PROFILE_STORAGE_KEY);
  }

  _deviceOf(p) {
    return deviceOrDefault(p?.device || this.device);
  }

  _identity(p) {
    return {
      deviceId: p.device_id_str,
      installId: p.install_id_str,
      cdid: p.cdid,
      openudid: p.openudid,
      device: this._deviceOf(p),
    };
  }

  _anonymousHeaders(p, ticket, headers) {
    const out = { ...(headers || {}) };
    out["User-Agent"] = userAgent(this._deviceOf(p));
    out["x-ss-dp"] = AID;
    out["lc"] = "101";
    out["x-reading-request"] = readingRequestID(ticket, randomInt31());
    out["Cookie"] = guestCookie(p);
    return out;
  }

  async _doOnce(method, rawURL, headers, body, signal = null, timeoutMs = 0) {
    signal = signal || this.signal;
    if (signal?.aborted) {
      throw makeAbortError();
    }
    const hdrs = { ...(headers || {}) };
    for (const k of Object.keys(hdrs)) {
      if (CREDENTIAL_HEADER_NAMES.includes(k.toLowerCase())) {
        throw new HongguoError(ErrCode.AuthRequired, "credential header refused");
      }
    }
    if (!Object.keys(hdrs).some((k) => k.toLowerCase() === "accept")) {
      hdrs["Accept"] = "application/json";
    }
    if (!Object.keys(hdrs).some((k) => k.toLowerCase() === "cookie")) {
      hdrs["Cookie"] = "";
    }
    let resp;
    try {
      const init = {
        method,
        headers: hdrs,
        body: body ?? undefined,
      };
      if (signal) init.signal = signal;
      // 单次请求超时（毫秒）：由调用方按通道/预算给出，宿主适配层落到 req 的 timeout。
      if (timeoutMs > 0) init.timeoutMs = timeoutMs;
      resp = await this.fetchFn(rawURL, init);
    } catch (e) {
      if (signal?.aborted || isAbortError(e)) throw e;
      throw new HongguoError(ErrCode.Transport, `network error: ${e?.message || e}`);
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
    if (!resp) {
      throw new HongguoError(ErrCode.Transport, "empty response");
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new HongguoError(ErrCode.AuthRequired, `HTTP ${resp.status}`, {
        httpStatus: resp.status,
      });
    }
    if (resp.status === 429) {
      let retryAfter = 0;
      const ra = resp.headers?.get?.("retry-after");
      if (ra) {
        const n = Number(String(ra).trim());
        if (Number.isFinite(n) && n > 0) retryAfter = n;
      }
      throw new HongguoError(ErrCode.RateLimited, "HTTP 429", { httpStatus: 429, retryAfter });
    }
    if (resp.status < 200 || resp.status >= 300) {
      throw new HongguoError(ErrCode.APIError, `HTTP ${resp.status}`, { httpStatus: resp.status });
    }
    let rawBytes;
    try {
      rawBytes = new Uint8Array(await resp.arrayBuffer());
    } catch (e) {
      if (signal?.aborted || isAbortError(e)) throw e;
      throw new HongguoError(ErrCode.Transport, `network error: ${e?.message || e}`);
    }
    if (signal?.aborted) {
      throw makeAbortError();
    }
    // Handle servers/mocks returning raw gzipped bytes without fetch auto-decompression.
    if (rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b) {
      rawBytes = host.encoding.gunzip(rawBytes);
    }
    const text = fromUtf8(rawBytes).trim();
    if (!text) {
      throw new HongguoError(ErrCode.AnonymousLimited, "anonymous response was empty");
    }
    let json;
    try {
      json = parseJSONSafe(text);
    } catch (e) {
      throw new HongguoError(ErrCode.APIError, `invalid JSON response: ${e?.message || e}`);
    }
    const biz = businessCode(json);
    if (biz && biz.code !== "" && biz.code !== "0") {
      const n = Number(biz.code);
      if (!Number.isInteger(n)) {
        if (authCode(biz.code, biz.message)) {
          throw new HongguoError(ErrCode.AuthRequired, biz.message || "authentication required");
        }
        throw new HongguoError(ErrCode.CodeError, biz.message || `code ${biz.code}`, {
          bizMessage: biz.message,
          bizKind: classifyCode(0, biz.message),
        });
      }
      const bKind = classifyCode(n, biz.message);
      throw new HongguoError(ErrCode.CodeError, biz.message || `code ${n}`, {
        bizCode: n,
        bizName: codeName(n),
        bizMessage: biz.message,
        bizKind: bKind,
      });
    }
    const base = baseStatus(json);
    if (deviceRejected(base)) {
      throw new HongguoError(ErrCode.CodeError, `device rejected (${base})`, {
        bizCode: base,
        bizName: "DEVICE_REJECTED",
        bizKind: "device_rejected",
      });
    }
    const cookies = extractResponseCookies(resp.headers);
    return { json, cookies };
  }

  // opts.timeoutMs：单次尝试的超时上限；opts.deadlineAt：整体截止时刻（毫秒时间戳）。
  // 映匣 JS 路线单次调用上限 60 秒，播放取流用 deadlineAt 把重试与回退链收进预算内：
  // 每次尝试的实际超时取 min(timeoutMs, 距截止剩余)，剩余不足 1.5 秒时不再重试。
  async _doRaw(method, rawURL, headers, body = null, signal = null, opts = null) {
    signal = signal || this.signal;
    const deadlineAt = opts && opts.deadlineAt > 0 ? opts.deadlineAt : 0;
    let lastErr = null;
    for (let attempt = 0; ; attempt++) {
      let attemptTimeoutMs = opts && opts.timeoutMs > 0 ? opts.timeoutMs : 0;
      if (deadlineAt > 0) {
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 1500) {
          throw lastErr || new HongguoError(ErrCode.Transport, "取流超时：预算内未完成，已跳过剩余通道");
        }
        attemptTimeoutMs = attemptTimeoutMs > 0 ? Math.min(attemptTimeoutMs, remainingMs) : remainingMs;
      }
      try {
        return await this._doOnce(method, rawURL, headers, body, signal, attemptTimeoutMs);
      } catch (err) {
        lastErr = err;
        if (signal?.aborted || isAbortError(err)) {
          throw err;
        }
        const rateLimited = isErr(err, ErrCode.RateLimited);
        if (!isRetryable(err) || attempt + 1 >= this.retryAttempts) {
          if (rateLimited) {
            const waitSec = Math.ceil(retryAfterSeconds(err, 30));
            console.log(
              `[hongguo] rate limited (code=${err.bizCode || err.httpStatus || "unknown"} wait=${waitSec}s), giving up after ${attempt + 1} attempt(s)`
            );
          }
          throw err;
        }
        let backoffMs = Math.min(300 * (1 << attempt), 5000);
        const jitter = 0.8 + 0.4 * ((randomInt31() % 100) / 100);
        backoffMs = Math.round(backoffMs * jitter);
        const waitSec = retryAfterSeconds(err, backoffMs / 1000);
        const waitMs = Math.round(waitSec * 1000);
        if (waitMs > MAX_RETRY_WAIT_MS) {
          if (rateLimited) {
            console.log(
              `[hongguo] rate limited (code=${err.bizCode || err.httpStatus || "unknown"} wait=${Math.ceil(waitSec)}s > ${MAX_RETRY_WAIT_MS / 1000}s), failing fast`
            );
          }
          throw err;
        }
        if (rateLimited) {
          console.log(
            `[hongguo] rate limited (code=${err.bizCode || err.httpStatus || "unknown"} wait=${waitMs}ms), retrying attempt ${attempt + 1}`
          );
        }
        // 预算内放不下这次等待时直接失败，把剩余时间留给回退链的下一条通道。
        if (deadlineAt > 0 && waitMs > deadlineAt - Date.now() - 1500) throw err;
        await sleep(waitMs, signal);
      }
    }
  }

  _profileSatisfies(p, failedDeviceId, needTicket) {
    if (!guestReady(p)) return false;
    if (needTicket && !p.ttreq) return false;
    if (failedDeviceId && p.device_id_str === failedDeviceId) return false;
    return true;
  }

  // _registerFreshProfile registers a new device unless a usable one is
  // already stored. Calls of the plugin run at once, each in a runtime of its
  // own, so registering is guarded by a lock in host.cache shared by all of
  // them: one call registers and the others wait for its device.
  async _registerFreshProfile(failedDeviceId, needTicket) {
    const existing = this._loadProfile();
    if (this._profileSatisfies(existing, failedDeviceId, needTicket)) {
      if (failedDeviceId) {
        console.log(
          `[hongguo] device already rotated from ${failedDeviceId} to ${existing.device_id_str}, reusing`
        );
      }
      return existing;
    }

    // Nested calls inside this runtime share one registration.
    if (this._inflightRegister) {
      const shared = await this._inflightRegister.catch(() => null);
      if (this._profileSatisfies(shared, failedDeviceId, needTicket)) {
        return shared;
      }
    }

    const deadline = Date.now() + DEVICE_ROTATE_WAIT_MS;
    let lock = null;
    let waited = false;
    for (;;) {
      const cur = this._loadProfile();
      if (this._profileSatisfies(cur, failedDeviceId, needTicket)) {
        if (waited) console.log(`[hongguo] reused device=${cur.device_id_str} registered by a concurrent call`);
        return cur;
      }
      lock = await acquireRotateLock();
      if (lock) break;
      if (Date.now() >= deadline) {
        console.log(`[hongguo] waited ${DEVICE_ROTATE_WAIT_MS}ms for a concurrent registration; registering anyway`);
        break;
      }
      waited = true;
      await sleep(DEVICE_ROTATE_POLL_MS);
    }

    const task = (async () => {
      try {
        // The lock may have come free because another call just finished.
        const latest = this._loadProfile();
        if (this._profileSatisfies(latest, failedDeviceId, needTicket)) return latest;
        return await this._register(failedDeviceId, needTicket);
      } finally {
        lock?.release();
      }
    })();
    this._inflightRegister = task;
    try {
      return await task;
    } finally {
      if (this._inflightRegister === task) {
        this._inflightRegister = null;
      }
    }
  }

  async _register(failedDeviceId, needTicket) {
    const nowMs = this.clock();
    const p = newAnonymousProfile(this.device, nowMs);
    const body = buildRegisterBody(p, nowMs);
    const qs = new URLSearchParams({ req_id: p.req_id, tt_data: "a" }).toString();
    const headers = {
      "User-Agent": userAgent(p.device),
      "Content-Type": "application/octet-stream;tt-data=a",
      "log-encode-type": "gzip",
      "sdk-version": "2",
      "passport-sdk-version": "5051452",
      "x-vc-bdturing-sdk-version": "4.0.3.cn",
      "x-ss-dp": AID,
      "X-SS-STUB": contentMD5(body),
      Cookie: "",
    };
    const { json, cookies } = await this._doRaw(
      "POST",
      `${this.registerOrigin}${PATH_REGISTER}?${qs}`,
      headers,
      body
    );
    const reg = parseRegister(json);
    p.device_id_str = reg.deviceId;
    p.install_id_str = reg.installId;
    if (cookies.ttreq) p.ttreq = cookies.ttreq;
    if (cookies["store-region"]) p.store_region = cookies["store-region"];
    if (cookies["store-region-src"]) p.store_region_src = cookies["store-region-src"];
    if (needTicket && Object.keys(cookies).length > 0 && !p.ttreq) {
      throw new HongguoError(ErrCode.AnonymousLimited, "guest ticket missing");
    }
    // Do not overwrite a newer device saved by a call that went ahead
    // without the lock.
    const latest = this._loadProfile();
    if (this._profileSatisfies(latest, failedDeviceId, needTicket)) {
      console.log(`[hongguo] keeping concurrently registered device=${latest.device_id_str}`);
      return latest;
    }
    this._saveProfile(p);
    console.log(
      `[hongguo] registered anonymous device=${p.device_id_str}${failedDeviceId ? ` (replaced ${failedDeviceId})` : ""}`
    );
    return p;
  }

  async ensureGuest(needTicket = true, ctx = null) {
    let p = this._loadProfile();
    if (p && !p.device) {
      p.device = this.device;
      this._saveProfile(p);
    }
    if (!guestReady(p) || (needTicket && !p.ttreq)) {
      p = await this._registerFreshProfile("", needTicket);
    }
    if (ctx) ctx.deviceId = p.device_id_str;
    return p;
  }

  // resetDevice replaces failedDeviceId with a fresh anonymous device. When
  // another call already replaced it, the stored device is reused as is.
  async resetDevice(failedDeviceId = "") {
    const targetFailed = failedDeviceId || this._loadProfile()?.device_id_str || "";
    return this._registerFreshProfile(targetFailed, false);
  }

  // _withFreshDevice runs fn, replacing the device and running it again when
  // the server rejects the device (or, for playback, limits it). fn receives
  // a context that records the device it used, so a rotation can tell
  // whether another call already replaced that device. A nested call passes
  // its caller's context as parentCtx and leaves the retries to the caller.
  async _withFreshDevice(playback, fn, parentCtx = null) {
    if (parentCtx) {
      return fn(parentCtx);
    }
    if (this.deviceResets <= 0) {
      return fn({ deviceId: "" });
    }
    for (let i = 0; ; i++) {
      const ctx = { deviceId: "" };
      try {
        return await fn(ctx);
      } catch (err) {
        const needsFresh =
          isErr(err, ErrCode.DeviceRejected) ||
          (playback && isErr(err, ErrCode.AnonymousLimited));
        if (i >= this.deviceResets || !needsFresh) {
          throw err;
        }
        const failedId = ctx.deviceId || this._loadProfile()?.device_id_str || "";
        const reason = err.bizCode ? `code=${err.bizCode}` : err.kind || err.message;
        console.log(
          `[hongguo] device ${failedId || "none"} refused (${reason}); rotating, attempt ${i + 1}/${this.deviceResets}`
        );
        try {
          await this.resetDevice(failedId);
        } catch (rotErr) {
          console.log(`[hongguo] device rotation failed: ${rotErr?.message || rotErr}`);
          throw err;
        }
      }
    }
  }

  async _cellChange(p, id, next) {
    const ticket = this.clock();
    const { query, headers } = signGET(
      signedCellChangePairs(id, next),
      ticket,
      p.device_id_str,
      VERSION_NAME
    );
    const { json } = await this._doRaw(
      "GET",
      `${this.apiOrigin}${PATH_CELL_CHANGE}?${query}`,
      this._anonymousHeaders(p, ticket, headers)
    );
    return parseCellChange(json);
  }

  _finishDiscover(items, next, more) {
    if (items.length === 0) {
      throw new HongguoError(ErrCode.AnonymousLimited, "discover returned empty");
    }
    const page = { items, hasMore: more.hasMore, cursor: "" };
    if (!more.hasMore || more.nextOffset <= 0 || more.items.length === 0) {
      return page;
    }
    const updated = {
      ...next,
      sessionId: more.sessionId || next.sessionId,
      offset: String(more.nextOffset),
    };
    try {
      page.cursor = encodeFeedCursor(updated);
    } catch {
      page.cursor = "";
    }
    return page;
  }

  async discover(opts = {}) {
    return this._withFreshDevice(false, async (ctx) => {
      const channel = resolveDiscoverChannel(opts.channel || "");
      const p = await this.ensureGuest(true, ctx);
      const id = this._identity(p);
      if (opts.cursor) {
        const next = decodeFeedCursor(opts.cursor);
        if (next.tabType !== String(channel.responseTab)) {
          throw new Error("discover cursor is not verified");
        }
        const more = await this._cellChange(p, id, next);
        return this._finishDiscover(more.items, next, more);
      }
      const ticket = this.clock();
      const { query, headers } = signGET(
        signedDiscoverPairsIn(id, channel.requestTab, channel.bottomTab),
        ticket,
        p.device_id_str,
        VERSION_NAME
      );
      let json;
      try {
        ({ json } = await this._doRaw(
          "GET",
          `${this.apiOrigin}${PATH_DISCOVER}?${query}`,
          this._anonymousHeaders(p, ticket, headers)
        ));
      } catch (err) {
        if (isErr(err, ErrCode.EndOfList)) {
          return { items: [], hasMore: false, cursor: "" };
        }
        throw err;
      }
      const parsed = parseDiscoverTab(json, channel.responseTab);
      const next = discoverContinuationTab(json, channel.responseTab);
      if (next) {
        next.offset = "0";
        const more = await this._cellChange(p, id, next);
        const merged = mergeSeries(parsed.items, more.items);
        return this._finishDiscover(merged, next, more);
      }
      if (parsed.items.length === 0) {
        throw new HongguoError(ErrCode.AnonymousLimited, "discover returned empty");
      }
      return { items: parsed.items, hasMore: parsed.hasMore, cursor: "" };
    });
  }

  async search(keyword, opts = {}) {
    return this._withFreshDevice(false, async (ctx) => {
      if (!keyword) throw new Error("missing search query");
      const tab = resolveSearchTab(opts.tab || "");
      const offset = searchOffset(opts.cursor || "");
      let selected = "";
      if (Array.isArray(opts.filters) && opts.filters.length > 0) {
        if (tab !== SEARCH_TAB_SHORT_PLAY) {
          throw new Error("search filters apply to the 综合 tab only");
        }
        const uniq = [];
        for (const f of opts.filters) {
          if (!SEARCH_FILTERS.has(f)) throw new Error(`unknown search filter ${f}`);
          if (!uniq.includes(f)) uniq.push(f);
        }
        selected = uniq.join(",");
      }
      const p = await this.ensureGuest(true, ctx);
      const count = opts.pageSize > 0 ? opts.pageSize : 20;
      const pairs = signedSearchPairsFor(this._identity(p), keyword, count, offset, tab);
      if (selected) pairs.push(["selected_items", selected]);
      const ticket = this.clock();
      const { query, headers } = signGET(pairs, ticket, p.device_id_str, VERSION_NAME);
      let json;
      try {
        ({ json } = await this._doRaw(
          "GET",
          `${this.apiOrigin}${PATH_SEARCH}?${query}`,
          this._anonymousHeaders(p, ticket, headers)
        ));
      } catch (err) {
        if (isErr(err, ErrCode.EndOfList)) {
          return { items: [], hasMore: false, cursor: "" };
        }
        throw err;
      }
      const parsed = parseSearchTab(json, Number(tab));
      if (parsed.items.length === 0) {
        throw new HongguoError(ErrCode.AnonymousLimited, "search returned empty");
      }
      const cursor =
        parsed.hasMore && parsed.nextOffset > offset ? String(parsed.nextOffset) : "";
      return { items: parsed.items, hasMore: parsed.hasMore, cursor };
    }, opts.ctx || null);
  }

  async suggest(prefix) {
    return this._withFreshDevice(false, async (ctx) => {
      const q = String(prefix || "").trim();
      if (!q) return [];
      const p = await this.ensureGuest(true, ctx);
      const ticket = this.clock();
      const { query, headers } = signGET(
        signedSuggestPairs(this._identity(p), q),
        ticket,
        p.device_id_str,
        VERSION_NAME
      );
      const { json } = await this._doRaw(
        "GET",
        `${this.apiOrigin}${PATH_SUGGEST}?${query}`,
        this._anonymousHeaders(p, ticket, headers)
      );
      return parseSuggest(json);
    });
  }

  async hotSearch() {
    return this._withFreshDevice(false, async (ctx) => {
      const p = await this.ensureGuest(true, ctx);
      const ticket = this.clock();
      const { query, headers } = signGET(
        signedHotSearchPairs(this._identity(p)),
        ticket,
        p.device_id_str,
        VERSION_NAME
      );
      const { json } = await this._doRaw(
        "GET",
        `${this.apiOrigin}${PATH_PLAN}?${query}`,
        this._anonymousHeaders(p, ticket, headers)
      );
      const hot = parseHotSearch(json);
      if (hot.boards.length === 0 && hot.guesses.length === 0) {
        throw new HongguoError(ErrCode.ContentUnavailable, "hot search empty");
      }
      return hot;
    });
  }

  // newReleases reads a page of the 上新 calendar. A page asked for by a
  // cursor is sent once only, with no retry and no device rotation: the
  // server keeps a session per cursor and answers a cursor sent again with
  // the page after. q.deviceId is the device the cursor was issued to; on
  // any other device the cursor would start the day over, so it is not sent.
  // The page carries the deviceId it was read with.
  async newReleases(q = {}) {
    const once = Boolean(q.cursor);
    const read = async (ctx) => {
      const cur = decodeShortCursor(q.cursor || "");
      let date = q.date || "";
      if (date && !validDate(date)) {
        throw new Error("date must be YYYYMMDD");
      }
      if (q.cursor && date && date !== cur.date) {
        throw new Error(`cursor belongs to ${cur.date}, not ${date}`);
      }
      if (q.cursor) {
        date = cur.date;
      }
      const p = await this.ensureGuest(true, ctx);
      if (once && q.deviceId && p.device_id_str !== q.deviceId) {
        throw new Error("calendar cursor belongs to another device");
      }
      const ticket = this.clock();
      const { query, headers } = signGET(
        signedNewReleasePairs(this._identity(p), date, cur),
        ticket,
        p.device_id_str,
        VERSION_NAME
      );
      const url = `${this.apiOrigin}${PATH_SUBSCRIBE_LIST}?${query}`;
      const hdrs = this._anonymousHeaders(p, ticket, headers);
      const { json } = once
        ? await this._doOnce("GET", url, hdrs, null, q.signal || null)
        : await this._doRaw("GET", url, hdrs, null, q.signal || null);
      const res = parseNewReleases(json);
      const pageDate = res.date || date;
      let cursor = "";
      if (res.hasMore && res.items.length > 0 && res.nextOffset > cur.offset) {
        cursor = encodeShortCursor({
          offset: res.nextOffset,
          session: res.sessionId || cur.session,
          date: pageDate,
        });
      }
      return {
        date: pageDate,
        dates: res.dates,
        items: res.items,
        hasMore: res.hasMore,
        cursor,
        deviceId: p.device_id_str,
      };
    };
    return once ? read({ deviceId: "" }) : this._withFreshDevice(false, read);
  }

  // currentDeviceId is the device stored for the plugin, or "".
  currentDeviceId() {
    return this._loadProfile()?.device_id_str || "";
  }

  _cacheEpisodeDurations(episodes) {
    for (const ep of episodes || []) {
      if (ep.id && ep.durationSeconds > 0) {
        try {
          host.cache.set(
            DURATION_CACHE_PREFIX + ep.id,
            String(ep.durationSeconds * 1000 + 1000),
            DURATION_CACHE_TTL_SEC
          );
        } catch {
          // Ignore cache error.
        }
      }
    }
  }

  async getSeriesDetail(seriesID, parentCtx = null) {
    return this._withFreshDevice(false, async (ctx) => {
      if (!validID(seriesID)) {
        throw new HongguoError(ErrCode.InvalidOptions, "invalid series ID", { invalidId: true });
      }
      // 第一路：multi_video_detail/v1（上游 12-03 起主接口，回包 data[<id>].video_data）
      try {
        const pm = await this.ensureGuest(true, ctx);
        const multiBody = seriesMultiBody(seriesID);
        const ticketM = this.clock();
        const signedM = signPOST(PATH_SERIES_MULTI, deviceQueryPairs(this._identity(pm)), ticketM, pm.device_id_str, VERSION_NAME, multiBody);
        const respM = await this._doRaw("POST", `${this.apiOrigin}${PATH_SERIES_MULTI}?${signedM.query}`, this._anonymousHeaders(pm, ticketM, signedM.headers), multiBody);
        const gotM = parseSeriesBatch(respM.json);
        const detailM = gotM[String(seriesID)] || Object.values(gotM)[0];
        if (detailM && Array.isArray(detailM.episodes) && detailM.episodes.length > 0) {
          this._cacheEpisodeDurations(detailM.episodes);
          return detailM;
        }
      } catch (eMulti) {
        // 落到旧接口第二路；两路都失败时由第二路的错误对外呈现
      }
      const p = await this.ensureGuest(true, ctx);
      const body = seriesBody(seriesID);
      const ticket = this.clock();
      const { query, headers } = signPOST(
        PATH_SERIES,
        deviceQueryPairs(this._identity(p)),
        ticket,
        p.device_id_str,
        VERSION_NAME,
        body
      );
      const { json } = await this._doRaw(
        "POST",
        `${this.apiOrigin}${PATH_SERIES}?${query}`,
        this._anonymousHeaders(p, ticket, headers),
        body
      );
      const detail = parseSeries(json);
      this._cacheEpisodeDurations(detail.episodes);
      return detail;
    }, parentCtx);
  }

  async getSeriesBatch(seriesIDs, parentCtx = null) {
    return this._withFreshDevice(false, async (ctx) => {
      const ids = [];
      const seen = new Set();
      for (const id of seriesIDs || []) {
        if (!validID(id)) continue;
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
      const found = {};
      for (let start = 0; start < ids.length; start += SERIES_BATCH_SIZE) {
        const chunk = ids.slice(start, start + SERIES_BATCH_SIZE);
        const body = seriesBatchBody(chunk);
        const p = await this.ensureGuest(true, ctx);
        const ticket = this.clock();
        const { query, headers } = signPOST(
          PATH_SERIES_BATCH,
          deviceQueryPairs(this._identity(p)),
          ticket,
          p.device_id_str,
          VERSION_NAME,
          body
        );
        const { json } = await this._doRaw(
          "POST",
          `${this.apiOrigin}${PATH_SERIES_BATCH}?${query}`,
          this._anonymousHeaders(p, ticket, headers),
          body
        );
        const got = parseSeriesBatch(json);
        for (const [id, detail] of Object.entries(got)) {
          found[id] = detail;
          this._cacheEpisodeDurations(detail.episodes);
        }
      }
      return ids.filter((id) => found[id]).map((id) => found[id]);
    }, parentCtx);
  }

  async getAlbum(albumID, parentCtx = null) {
    return this._withFreshDevice(false, async (ctx) => {
      if (!validID(albumID)) throw new HongguoError(ErrCode.InvalidOptions, "invalid album ID", { invalidId: true });
      const p = await this.ensureGuest(true, ctx);
      const body = albumBody(albumID);
      const ticket = this.clock();
      const { query, headers } = signPOST(
        PATH_ALBUM,
        deviceQueryPairs(this._identity(p)),
        ticket,
        p.device_id_str,
        VERSION_NAME,
        body
      );
      const { json } = await this._doRaw(
        "POST",
        `${this.apiOrigin}${PATH_ALBUM}?${query}`,
        this._anonymousHeaders(p, ticket, headers),
        body
      );
      return parseAlbum(json, albumID);
    }, parentCtx);
  }

  async seriesRecommend(seriesID) {
    return this._withFreshDevice(false, async (ctx) => {
      if (!validID(seriesID)) throw new HongguoError(ErrCode.InvalidOptions, "invalid series ID", { invalidId: true });
      const p = await this.ensureGuest(true, ctx);
      const ticket = this.clock();
      const { query, headers } = signGET(
        signedPlanPairs(this._identity(p), seriesID, host.crypto.uuid()),
        ticket,
        p.device_id_str,
        VERSION_NAME
      );
      const { json } = await this._doRaw(
        "GET",
        `${this.apiOrigin}${PATH_PLAN}?${query}`,
        this._anonymousHeaders(p, ticket, headers)
      );
      const cells = parsePlanCells(json);
      for (const cell of cells) {
        if (cell.showType === SHOW_TYPE_DETAIL_RELATED_VIDEO && cell.items.length > 0) {
          return { cellTitle: cell.cellName, sessionId: cell.sessionId, items: cell.items };
        }
      }
      for (const cell of cells) {
        if (cell.items.length > 0) {
          return { cellTitle: cell.cellName, sessionId: cell.sessionId, items: cell.items };
        }
      }
      throw new HongguoError(ErrCode.ContentUnavailable, "no related recommendations");
    });
  }

  async _seriesSeasons(seriesID, ctx = null) {
    const p = await this.ensureGuest(true, ctx);
    const ticket = this.clock();
    const { query, headers } = signGET(
      signedSeasonPairs(this._identity(p), seriesID, host.crypto.uuid()),
      ticket,
      p.device_id_str,
      VERSION_NAME
    );
    const { json } = await this._doRaw(
      "GET",
      `${this.apiOrigin}${PATH_PLAN}?${query}`,
      this._anonymousHeaders(p, ticket, headers)
    );
    return parseSeasons(json);
  }

  // seasons lists the seasons of seriesID. preloadedSeries is the series, or
  // a promise of it, when the caller reads the details anyway; the season
  // list is requested at once, alongside the details.
  // onList, when given, has the season list as soon as it is in, before the
  // details it waits for.
  async seasons(seriesID, preloadedSeries = null, { onList = null } = {}) {
    return this._withFreshDevice(false, async (ctx) => {
      const listP = this._seriesSeasons(seriesID, ctx).then(
        (list) => {
          try {
            onList?.(list);
          } catch {
            // The hook has no say in the answer.
          }
          return { list };
        },
        (err) => ({ list: [], err })
      );
      const series = await (preloadedSeries ||
        this.getSeriesDetail(seriesID, ctx).then((d) => d.series));
      const { list, err } = await listP;
      if (err && isErr(err, ErrCode.DeviceRejected)) throw err;
      if (list.length > 0) {
        for (const s of list) {
          if (s.seriesId === series.id) s.status = series.status;
        }
        sortSeasons(list);
        return {
          id: series.relatedAlbumId,
          title: seasonBaseTitle(series.title),
          seasonCount: list.length,
          seasons: list,
        };
      }
      if (series.relatedAlbumId) {
        try {
          const album = await this.getAlbum(series.relatedAlbumId, ctx);
          if (album.seasons.length > 0) return album;
        } catch {
          // Fallback to search.
        }
      }
      const base = seasonBaseTitle(series.title);
      if (!series.isMultiSeason && !series.relatedAlbumId) {
        return {
          id: "",
          title: base,
          seasonCount: 1,
          seasons: [
            {
              seriesId: series.id,
              title: series.title,
              index: 1,
              coverUrl: series.coverUrl,
              episodeCount: series.episodeCount,
              status: series.status,
            },
          ],
        };
      }
      const out = [
        {
          seriesId: series.id,
          title: series.title,
          index: series.seasonIndex,
          coverUrl: series.coverUrl,
          episodeCount: series.episodeCount,
          status: series.status,
        },
      ];
      const chars = Array.from(base);
      const q = chars.length > 6 ? chars.slice(0, 6).join("") : base;
      let page = null;
      try {
        page = await this.search(q, { pageSize: 20, ctx });
      } catch (err) {
        if (!isErr(err, ErrCode.AnonymousLimited)) throw err;
      }
      const candidates = [];
      for (const item of page?.items || []) {
        if (item.id === series.id || candidates.length >= SERIES_BATCH_SIZE) continue;
        const candBase = seasonBaseTitle(item.title);
        if (candBase !== base && !candBase.startsWith(base) && !base.startsWith(candBase)) {
          continue;
        }
        candidates.push(item.id);
      }
      if (candidates.length > 0) {
        const details = await this.getSeriesBatch(candidates, ctx);
        for (const d of details) {
          if (series.relatedAlbumId && d.series.relatedAlbumId !== series.relatedAlbumId) continue;
          out.push({
            seriesId: d.series.id,
            title: d.series.title,
            index: d.series.seasonIndex,
            coverUrl: d.series.coverUrl,
            episodeCount: d.series.episodeCount,
            status: d.series.status,
          });
        }
      }
      sortSeasons(out);
      return { id: series.relatedAlbumId, title: base, seasonCount: out.length, seasons: out };
    });
  }

  async _shortFilterPost(body, ctx = null) {
    const p = await this.ensureGuest(true, ctx);
    const ticket = this.clock();
    const { query, headers } = signPOST(
      PATH_SHORT_FILTER,
      deviceQueryPairs(this._identity(p)),
      ticket,
      p.device_id_str,
      VERSION_NAME,
      body
    );
    const { json } = await this._doRaw(
      "POST",
      `${this.distOrigin}${PATH_SHORT_FILTER}?${query}`,
      this._anonymousHeaders(p, ticket, headers),
      body
    );
    return parseShortFilter(json);
  }

  async shortFilterPanel(genre = "") {
    return this._withFreshDevice(false, async (ctx) => {
      const scene = shortFilterScene(genre);
      const body = shortFilterBody(scene, null, true, { offset: 0, seen: [], session: "" });
      const res = await this._shortFilterPost(body, ctx);
      if (res.rows.length === 0) {
        throw new HongguoError(ErrCode.ContentUnavailable, "filter panel empty");
      }
      return res.rows;
    });
  }

  _loadSeen(cur) {
    if (cur.seen && cur.seen.length > 0) return cur.seen;
    if (!cur.seenKey) return [];
    try {
      const raw = host.cache.get(SEEN_CACHE_PREFIX + cur.seenKey);
      if (!raw) return [];
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter((id) => typeof id === "string" && id) : [];
    } catch {
      return [];
    }
  }

  // _saveSeen stores the IDs seen up to the next page under a key of its
  // own and returns the key. Every page gets a new key, never the one its
  // cursor came with: a cursor sent again, say after the host dropped a
  // late answer, must find the same IDs and so get the same page. Old keys
  // lapse with their TTL, or go first when the cache is full.
  _saveSeen(prevSeen, newIds) {
    const key = hexEncode(host.crypto.randomBytes(6));
    const merged = [];
    const uniq = new Set();
    for (const id of prevSeen) {
      if (id && !uniq.has(id)) {
        uniq.add(id);
        merged.push(id);
      }
    }
    for (const id of newIds) {
      if (id && !uniq.has(id)) {
        uniq.add(id);
        merged.push(id);
      }
    }
    const bounded =
      merged.length > MAX_CACHED_SEEN ? merged.slice(merged.length - MAX_CACHED_SEEN) : merged;
    try {
      host.cache.set(SEEN_CACHE_PREFIX + key, JSON.stringify(bounded), SEEN_CACHE_TTL_SEC);
    } catch {
      // Ignore cache quota errors; tolerate minor duplicates if cache drops seen IDs.
    }
    return key;
  }

  // _cursorPage returns the page kept for a cursor of kind, or null.
  _cursorPage(kind, cursor) {
    if (!cursor) return null;
    try {
      const raw = host.cache.get(`${CURSOR_PAGE_PREFIX}${kind}:${host.crypto.md5(cursor)}`);
      const page = raw ? JSON.parse(raw) : null;
      return page && Array.isArray(page.items) ? page : null;
    } catch {
      return null;
    }
  }

  // _keepCursorPage keeps the page a cursor of kind got, so that the cursor
  // sent again gets the same page.
  _keepCursorPage(kind, cursor, page) {
    if (!cursor) return;
    try {
      host.cache.set(
        `${CURSOR_PAGE_PREFIX}${kind}:${host.crypto.md5(cursor)}`,
        JSON.stringify(page),
        CURSOR_PAGE_TTL_SEC
      );
    } catch {
      // Too big or no room: the cursor sent again asks the server.
    }
  }

  async shortFilter(q = {}) {
    return this._withFreshDevice(false, async (ctx) => {
      let selections = q.selections || {};
      for (const [key, values] of Object.entries(selections)) {
        if (!SHORT_FILTER_KEYS.includes(key)) {
          throw new Error(`unknown short filter row ${key}`);
        }
        for (const v of values) {
          if (!String(v).trim()) throw new Error(`empty value for short filter row ${key}`);
        }
      }
      const cur = decodeShortCursor(q.cursor || "");
      if (q.cursor) {
        if (Object.keys(selections).length === 0) {
          selections = cur.selections || {};
        } else if (!sameSelections(selections, cur.selections)) {
          throw new Error("cursor continues a different filter");
        }
      }
      const kept = this._cursorPage("filter", q.cursor);
      if (kept) return kept;
      const seen = this._loadSeen(cur);
      const genre =
        Array.isArray(selections.genre) && selections.genre.length === 1
          ? selections.genre[0]
          : "";
      const scene = shortFilterScene(genre);
      const body = shortFilterBody(scene, selections, false, { ...cur, seen });
      const res = await this._shortFilterPost(body, ctx);
      if (res.items.length === 0 && cur.offset === 0) {
        throw new HongguoError(ErrCode.ContentUnavailable, "no matching series");
      }
      const ids = res.items.map((it) => it.id);
      let cursor = "";
      if (res.hasMore && ids.length > 0 && res.nextOffset > cur.offset) {
        const seenKey = this._saveSeen(seen, ids);
        cursor = encodeShortCursor({
          offset: res.nextOffset,
          seenKey,
          session: res.sessionId,
          selections,
        });
      }
      const page = { items: res.items, hasMore: res.hasMore, cursor };
      this._keepCursorPage("filter", q.cursor, page);
      return page;
    });
  }

  async shortRank(q = {}) {
    return this._withFreshDevice(false, async (ctx) => {
      const cur = decodeShortCursor(q.cursor || "");
      let content = String(q.content || "").trim();
      let board = String(q.board || "").trim();
      if (q.cursor) {
        if ((content && content !== cur.content) || (board && board !== cur.board)) {
          throw new Error("cursor continues a different ranking");
        }
        content = cur.content;
        board = cur.board;
      }
      if (!content) content = "all";
      const kept = this._cursorPage("rank", q.cursor);
      if (kept) return kept;
      const seen = this._loadSeen(cur);
      const p = await this.ensureGuest(true, ctx);
      const ticket = this.clock();
      const { query, headers } = signGET(
        signedShortRankPairs(this._identity(p), content, board, { ...cur, seen }),
        ticket,
        p.device_id_str,
        VERSION_NAME
      );
      const { json } = await this._doRaw(
        "GET",
        `${this.apiOrigin}${PATH_RANK_CELLS}?${query}`,
        this._anonymousHeaders(p, ticket, headers)
      );
      const res = parseShortRank(json);
      if (res.items.length === 0 && cur.offset === 0) {
        throw new HongguoError(ErrCode.ContentUnavailable, "ranking empty");
      }
      let outContent = "";
      let outBoard = "";
      for (const c of res.contents) {
        if (!c.selected) continue;
        outContent = c.id;
        for (const b of c.boards) {
          if (b.selected) outBoard = b.id;
        }
      }
      if (!outContent) {
        outContent = content;
        outBoard = board;
      }
      const seenCount = seen.length || cur.offset;
      const items = res.items.map((it) => ({ ...it, position: it.position + seenCount }));
      const ids = res.items.map((it) => it.seriesId || it.actorId);
      let cursor = "";
      if (res.hasMore && ids.length > 0 && res.nextOffset > cur.offset) {
        const seenKey = this._saveSeen(seen, ids);
        cursor = encodeShortCursor({
          offset: res.nextOffset,
          seenKey,
          session: res.sessionId,
          content: outContent,
          board: outBoard,
        });
      }
      const page = {
        contents: res.contents,
        content: outContent,
        board: outBoard,
        version: res.version,
        items,
        hasMore: res.hasMore,
        cursor,
      };
      this._keepCursorPage("rank", q.cursor, page);
      return page;
    });
  }

  async person(userID) {
    return this._withFreshDevice(false, async (ctx) => {
      if (!validID(userID)) throw new HongguoError(ErrCode.InvalidOptions, "invalid user ID", { invalidId: true });
      const p = await this.ensureGuest(true, ctx);
      const ticket = this.clock();
      const { query, headers } = signGET(
        signedProfilePairs(this._identity(p), userID),
        ticket,
        p.device_id_str,
        VERSION_NAME
      );
      const { json } = await this._doRaw(
        "GET",
        `${this.apiOrigin}${PATH_PROFILE}?${query}`,
        this._anonymousHeaders(p, ticket, headers)
      );
      const person = parseProfile(json);
      if (!person.name) {
        throw new HongguoError(ErrCode.ContentUnavailable, "person not found");
      }
      return person;
    });
  }

  async _postUserProfile(p, userID, body) {
    const path = PATH_USER_WORKS(userID);
    const ticket = this.clock();
    const { query, headers } = signPOST(
      path,
      deviceQueryPairs(this._identity(p)),
      ticket,
      p.device_id_str,
      VERSION_NAME,
      body
    );
    const { json } = await this._doRaw(
      "POST",
      `${this.apiOrigin}${path}?${query}`,
      this._anonymousHeaders(p, ticket, headers),
      body
    );
    return json;
  }

  async personWorks(userID, cursor = "") {
    return this._withFreshDevice(false, async (ctx) => {
      if (!validID(userID)) throw new HongguoError(ErrCode.InvalidOptions, "invalid user ID", { invalidId: true });
      const cur = decodeWorksCursor(cursor);
      if (cursor && cur.userId !== userID) {
        throw new Error("cursor belongs to another person");
      }
      const p = await this.ensureGuest(true, ctx);
      let tab = cur.tab;
      if (!tab) {
        const tabsJson = await this._postUserProfile(p, userID, userWorksTabsBody(userID));
        tab = parseWorksTab(tabsJson);
        if (!tab) return { items: [], hasMore: false, cursor: "" };
      }
      const worksJson = await this._postUserProfile(p, userID, userWorksBody(userID, cur.next, tab));
      const res = parseUserWorks(worksJson);
      let nextCursor = "";
      if (res.hasMore && res.cursor && res.items.length > 0) {
        nextCursor = encodeWorksCursor({ userId: userID, next: res.cursor, tab });
      }
      return { items: res.items, hasMore: res.hasMore, cursor: nextCursor };
    });
  }

  async _episodeDurationMs(seriesID, episodeID, ctx = null) {
    try {
      const cached = host.cache.get(DURATION_CACHE_PREFIX + episodeID);
      if (cached) {
        const n = Number(cached);
        if (n > 0) return n;
      }
    } catch {
      // Ignore cache error.
    }
    const detail = await this.getSeriesDetail(seriesID, ctx);
    for (const ep of detail.episodes) {
      if (ep.id === episodeID) {
        return ep.durationSeconds > 0 ? ep.durationSeconds * 1000 + 1000 : DANMAKU_FALLBACK_DURATION;
      }
    }
    throw new Error(`episode ${episodeID} is not in series ${seriesID}`);
  }

  async listDanmaku(seriesID, episodeID, opts = {}) {
    return this._withFreshDevice(false, async (ctx) => {
      if (!validID(seriesID)) throw new HongguoError(ErrCode.InvalidOptions, "invalid series ID", { invalidId: true });
      if (!validID(episodeID)) throw new HongguoError(ErrCode.InvalidOptions, "invalid episode ID", { invalidId: true });
      const cur = decodeDanmakuCursor(opts.cursor || "");
      if (opts.cursor && cur.episodeId !== episodeID) {
        throw new Error("cursor belongs to another episode");
      }
      if (!opts.cursor) {
        cur.duration = await this._episodeDurationMs(seriesID, episodeID, ctx);
        cur.start = opts.startMs || 0;
        if (cur.start >= cur.duration) {
          return { items: [], startMs: cur.start, endMs: cur.start, total: 0, hasMore: false, cursor: "" };
        }
      }
      const body = danmakuBody(
        seriesID,
        episodeID,
        cur.start,
        cur.duration,
        opts.pageSize || 0,
        cur.next
      );
      const p = await this.ensureGuest(true, ctx);
      const path = PATH_DANMAKU(episodeID);
      const ticket = this.clock();
      const { query, headers } = signPOST(
        path,
        deviceQueryPairs(this._identity(p)),
        ticket,
        p.device_id_str,
        VERSION_NAME,
        body
      );
      const { json } = await this._doRaw(
        "POST",
        `${this.apiOrigin}${path}?${query}`,
        this._anonymousHeaders(p, ticket, headers),
        body
      );
      const res = parseDanmaku(json);
      let hasMore = false;
      let nextCursor = "";
      if (res.hasMore && res.next > cur.start && res.next < cur.duration) {
        hasMore = true;
        nextCursor = encodeDanmakuCursor({
          episodeId: episodeID,
          duration: cur.duration,
          start: res.next,
          next: res.cursor,
        });
      }
      return {
        items: res.items,
        startMs: res.start || cur.start,
        endMs: res.end,
        total: res.total,
        hasMore,
        cursor: nextCursor,
      };
    });
  }

  async resolvePlayback(episodeID, opts = {}) {
    if (!validID(episodeID)) throw new HongguoError(ErrCode.InvalidOptions, "invalid episode ID", { invalidId: true });
    // 60 秒预算（映匣 JS 路线单次调用上限）：取流总预算约 50 秒，
    // 每段通道给显式超时，预算耗尽后跳过剩余通道、回当前最佳诊断。
    // 截止时刻在换设备重试之外计算，整次 play 共用同一预算。
    const deadlineAt = opts && opts.deadlineAt > 0 ? opts.deadlineAt : Date.now() + 50000;
    const chanOpts = (timeoutMs) => ({ timeoutMs, deadlineAt });
    return this._withFreshDevice(true, async (ctx) => {
      const p = await this.ensureGuest(true, ctx);
      let lastErr = null;

      // 播放取址回退链：V5 现行签名档 → preload → video_tab → legacy 官方形状
      // → legacy 旧形状 → V5 旧签名档。服务端按通道轮换放行，哪条通走哪条；
      // 每条通道拿到模型后立即解析校验，模型不可用也算该通道失败、继续回退。
      const routeUnavailable = (err) =>
        err instanceof HongguoError &&
        err.kind === ErrCode.APIError &&
        (err.httpStatus === 404 || err.httpStatus === 405);
      // 通道失败后是否继续下一条：空响应、路由不存在、传输失败、模型解析失败
      // 都继续；限流/鉴权/业务码错误立即抛出，保留可见诊断。
      const canContinue = (err) =>
        isErr(err, ErrCode.AnonymousLimited) ||
        isErr(err, ErrCode.Transport) ||
        routeUnavailable(err) ||
        !(err instanceof HongguoError);
      const parseOrErr = (json) => {
        try {
          return { pb: parsePlayback(json, episodeID), err: null };
        } catch (e) {
          return { pb: null, err: e };
        }
      };
      const v5Headers = (ticket, signed) => {
        const h = this._anonymousHeaders(p, ticket, signed);
        h["User-Agent"] = playbackUserAgent(this._deviceOf(p));
        h["Accept"] = "application/json; charset=utf-8,application/x-protobuf";
        h["x-xs-from-web"] = "0";
        h["Content-Encoding"] = "gzip";
        return h;
      };

      // V5 签名档取址（现行档/旧档共用）：空响应时原地重签再试一次。
      const tryV5Profile = async (profile, timeoutMs) => {
        const body = playbackV5Body(episodeID, profile);
        const path = profile.legacy ? PATH_PLAYBACK_V5_LEGACY : PATH_PLAYBACK_V5;
        let err = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const ticket = this.clock();
            const { query, headers } = signPlaybackV5(
              playbackV5Pairs(this._identity(p), profile),
              ticket,
              body,
              null,
              null,
              profile
            );
            const reqHeaders = v5Headers(ticket, headers);
            if (profile.legacy) delete reqHeaders["Content-Encoding"];
            const out = await this._doRaw("POST", `${this.apiOrigin}${path}?${query}`, reqHeaders, body, null, chanOpts(timeoutMs));
            return parseOrErr(out.json);
          } catch (e) {
            err = e;
            if (!isErr(e, ErrCode.AnonymousLimited) || attempt === 1) break;
            await sleep(300);
          }
        }
        return { pb: null, err };
      };

      // preload 通道：V5 现行档签名 + dr_scene:"preload" 请求体。先打 preload
      // 专用路径，空响应再打 player 路径的 preload 场景（服务端统一路径时期的
      // 形状）；两路 2026-12-03 实测均可取流、码流全 bytevc1。
      const tryPreload = async () => {
        const profile = PLAYBACK_PROFILES[0];
        const body = playbackV5Body(episodeID, profile, "preload");
        let err = null;
        for (const path of [PATH_PLAYBACK_PRELOAD, PATH_PLAYBACK_V5]) {
          try {
            const ticket = this.clock();
            const { query, headers } = signPlaybackV5(
              playbackV5Pairs(this._identity(p), profile),
              ticket,
              body,
              null,
              null,
              profile
            );
            const out = await this._doRaw(
              "POST",
              `${this.apiOrigin}${path}?${query}`,
              v5Headers(ticket, headers),
              body,
              null,
              chanOpts(10000)
            );
            const r = parseOrErr(out.json);
            if (r.pb) return r;
            err = r.err;
          } catch (e) {
            err = e;
            if (!canContinue(e)) return { pb: null, err };
          }
        }
        return { pb: null, err };
      };

      // video_tab 通道（fork 自 PR#16 移植）：无请求体的 GET 通道。
      const tryVideoTab = async () => {
        try {
          const tabTicket = this.clock();
          const { query: tabQuery, headers: tabSigned } = signPlaybackV5(
            videoTabPairs(episodeID, this._identity(p)),
            tabTicket,
            null
          );
          const tabHeaders = {
            "User-Agent": VIDEO_TAB_UA,
            Accept: "application/json",
            ...tabSigned,
          };
          const out = await this._doRaw(
            "GET",
            `${this.apiOrigin}${PATH_VIDEO_TAB}?${tabQuery}`,
            tabHeaders,
            null,
            null,
            chanOpts(8000)
          );
          return parseOrErr(out.json);
        } catch (e) {
          return { pb: null, err: e };
        }
      };

      // legacy 官方形状：reading.snssdk.com + gzip 全量 biz_param + V5 签名器
      // （2026-12-02 官方客户端抓包实测形状）。device_level 3 的 1080p 以下
      // 码流为 bytevc2（可重封装播放但付转码代价、起播慢）：模型里若一条可播编码都没有，改用
      // device_level 1 重试（该档全码流 bytevc1）；仍无可播编码时保留
      // device_level 3 的模型作最佳努力，不直接判失败。
      const tryLegacyOfficial = async () => {
        let fallback = null;
        let err = null;
        for (const dl of [3, 1]) {
          const body = legacyPlaybackBody(episodeID, dl);
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const ticket = this.clock();
              const { query, headers } = signPlaybackV5(
                deviceQueryPairs(this._identity(p)),
                ticket,
                body
              );
              const out = await this._doRaw(
                "POST",
                `${this.legacyOrigin}${PATH_PLAYBACK}?${query}`,
                v5Headers(ticket, headers),
                body,
                null,
                chanOpts(12000)
              );
              const r = parseOrErr(out.json);
              if (!r.pb) {
                err = r.err;
                break;
              }
              const playable = r.pb.streams.some(
                (s) => !String(s.codec || "").toLowerCase().includes("bytevc2")
              );
              if (playable) return r;
              if (!fallback) fallback = r;
              break;
            } catch (e) {
              err = e;
              if (!isErr(e, ErrCode.AnonymousLimited) || attempt === 1) break;
              await sleep(300);
            }
          }
          if (err && !canContinue(err)) return { pb: null, err };
        }
        if (fallback) return fallback;
        return { pb: null, err };
      };

      // legacy 旧形状：API 主机 + 明文小 biz_param + 旧播放签名器。官方形状
      // 不通时作额外回退保留。
      const tryLegacyOldShape = async () => {
        try {
          const legacyBody = playbackBody(episodeID);
          const ticket = this.clock();
          const { query, headers } = signPlaybackPOST(
            PATH_PLAYBACK,
            deviceQueryPairs(this._identity(p)),
            ticket,
            p.device_id_str,
            VERSION_NAME,
            legacyBody
          );
          const out = await this._doRaw(
            "POST",
            `${this.apiOrigin}${PATH_PLAYBACK}?${query}`,
            this._anonymousHeaders(p, ticket, headers),
            legacyBody,
            null,
            chanOpts(10000)
          );
          return parseOrErr(out.json);
        } catch (e) {
          return { pb: null, err: e };
        }
      };

      const channels = [
        () => tryV5Profile(PLAYBACK_PROFILES[0], 12000),
        tryPreload,
        tryVideoTab,
        tryLegacyOfficial,
        tryLegacyOldShape,
        () => tryV5Profile(PLAYBACK_PROFILES[1], 8000),
      ];
      for (const channel of channels) {
        // 预算耗尽：跳过剩余通道，回当前最佳诊断（已有通道错误优先）。
        if (Date.now() >= deadlineAt) break;
        const r = await channel();
        if (r.pb) return r.pb;
        lastErr = r.err;
        if (!canContinue(lastErr)) throw lastErr;
      }
      if (Date.now() >= deadlineAt) {
        // 预算耗尽时以超时错误收尾（附最近通道错误），避免换设备重试再耗一轮预算。
        const recent = lastErr ? `（最近错误：${String(lastErr.message || lastErr).slice(0, 80)}）` : "";
        throw new HongguoError(ErrCode.Transport, "取流超时：预算内未完成，已跳过剩余通道" + recent);
      }
      throw lastErr;
    });
  }

  contentKey(pb) {
    if (!pb || !pb.protected) return null;
    return deriveContentKey(pb.keyMaterial);
  }
}
return { HongguoClient };
})();


// ---------------------------------------------------------------------------
// 映匣爬虫层：把红果协议客户端映射到 CatVod 爬虫契约。
// 约定：失败返回可见诊断条目（vod_id = hg_diag），不静默吞错；
// 只列 playable 的免费集，锁定集过滤并在备注计数。
// ---------------------------------------------------------------------------

const __hgClientMod = __hgMods["client"];
const __hgAppMod = __hgMods["protocol/app"];
const __hgRequestMod = __hgMods["protocol/request"];

let __hgExt = {};
let __hgClient = null;
let __hgLastDiag = null;
const __hgCursorCache = new Map(); // key -> { cursors: {pg: cursor}, pages: {pg: page} }
let __hgFilterMetaCache = null; // { at, filters }

function __hgGetClient() {
  if (!__hgClient) {
    const opts = { retryAttempts: 3, deviceResets: 3, fetch: __hgFetch };
    if (__hgExt.apiOrigin) opts.apiOrigin = String(__hgExt.apiOrigin);
    if (__hgExt.registerOrigin) opts.registerOrigin = String(__hgExt.registerOrigin);
    if (__hgExt.distOrigin) opts.distOrigin = String(__hgExt.distOrigin);
    __hgClient = new __hgClientMod.HongguoClient(opts);
  }
  return __hgClient;
}

const __hgKindText = {
  transport: "网络失败",
  anonymous_limited: "匿名限流或空响应",
  rate_limited: "触发限流",
  auth_required: "需要登录或鉴权被拒",
  device_rejected: "设备被拒",
  signature_rejected: "签名被拒",
  challenge_required: "触发平台验证",
  content_unavailable: "内容不可用",
  api_error: "接口错误",
  code_error: "业务错误",
  param_invalid: "参数错误",
  invalid_options: "参数错误",
  end_of_list: "已到列表末尾",
  drm_protected: "内容受保护",
};

function __hgShortErr(err) {
  const kind = err && err.kind ? String(err.kind) : "";
  const kindText = kind ? (__hgKindText[kind] || kind) : "";
  const http = err && err.httpStatus ? "HTTP " + err.httpStatus : "";
  const biz = err && err.bizCode ? "上游码 " + err.bizCode + (err.bizMessage ? " " + String(err.bizMessage).slice(0, 40) : "") : "";
  const msg = String((err && err.message) || err || "未知错误").replace(/\s+/g, " ").slice(0, 160);
  return [kindText, http, biz, msg].filter(Boolean).join(" · ");
}

function __hgDeviceState() {
  try {
    const client = __hgGetClient();
    const p = typeof client._loadProfile === "function" ? client._loadProfile() : null;
    const id = p && p.device_id_str ? String(p.device_id_str) : "";
    return id ? "已注册（尾号 " + id.slice(-6) + "）" : "未注册";
  } catch {
    return "未知";
  }
}

function __hgRecordDiag(stage, err) {
  __hgLastDiag = { stage, message: __hgShortErr(err), at: new Date().toISOString() };
  return __hgLastDiag;
}

function __hgDiagItem(stage, err) {
  const d = __hgRecordDiag(stage, err);
  return {
    vod_id: "hg_diag",
    vod_name: "红果诊断：" + stage + "失败",
    vod_pic: "",
    vod_remarks: d.message.slice(0, 60),
  };
}

function __hgDiagVod() {
  const d = __hgLastDiag || { stage: "未知", message: "暂无诊断记录", at: "" };
  return {
    vod_id: "hg_diag",
    vod_name: "红果诊断",
    vod_pic: "",
    vod_remarks: d.stage + "失败",
    vod_content: "阶段：" + d.stage + "\n错误：" + d.message + "\n匿名设备：" + __hgDeviceState() + "\n时间：" + d.at + "\n说明：上游接口、网络或地区限制异常时会显示此条目。请稍后重试；若持续出现，请把本页截图发给维护者（错误与设备尾号能定位是限流、地区还是设备问题）。",
    vod_play_from: "诊断",
    vod_play_url: "诊断说明$hg_diag",
  };
}

function __hgSan(text) {
  return String(text || "").replace(/[$#]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40);
}

function __hgFmtCount(n) {
  const v = Number(n) || 0;
  if (v >= 100000000) return (v / 100000000).toFixed(1) + "亿";
  if (v >= 10000) return (v / 10000).toFixed(1) + "万";
  return String(v);
}

function __hgShowToVod(item, remarksOverride) {
  const id = String(item.id || item.seriesId || "");
  const remarks = remarksOverride != null ? remarksOverride
    : (item.episodeCount > 0 ? "全" + item.episodeCount + "集" : String(item.category || ""));
  return {
    vod_id: id,
    vod_name: String(item.title || "").trim(),
    vod_pic: String(item.coverUrl || ""),
    vod_remarks: remarks,
  };
}

async function __hgPaged(key, pg, fetchPage) {
  const page = Math.max(1, Math.min(30, Number(pg) || 1));
  let entry = __hgCursorCache.get(key);
  if (!entry) { entry = { cursors: { 1: "" }, pages: {} }; __hgCursorCache.set(key, entry); }
  for (let p = 1; p <= page; p++) {
    if (entry.pages[p]) continue;
    const cursor = entry.cursors[p];
    if (cursor === undefined) throw new Error("分页游标已失效，请从第一页重新进入");
    const result = await fetchPage(cursor);
    entry.pages[p] = result;
    entry.cursors[p + 1] = result.hasMore ? String(result.cursor || "") : "";
    if (!result.hasMore && p < page) break;
  }
  const current = entry.pages[page] || entry.pages[Object.keys(entry.pages).length] || { items: [], hasMore: false, cursor: "" };
  const limit = current.items.length || 20;
  return {
    page,
    pagecount: current.hasMore ? page + 1 : page,
    limit,
    total: (page - 1) * limit + current.items.length,
    items: current.items,
    raw: current,
  };
}

const __hgCats = [
  { type_id: "rec", type_name: "推荐" },
  { type_id: "live", type_name: "真人剧" },
  { type_id: "comic", type_name: "漫剧" },
  { type_id: "rank_all", type_name: "综合榜" },
  { type_id: "rank_human", type_name: "真人榜" },
  { type_id: "rank_comic", type_name: "漫剧榜" },
  { type_id: "rank_ai", type_name: "AI榜" },
  { type_id: "filter", type_name: "分类筛选" },
];
const __hgDiscoverChannels = { rec: "推荐", live: "真人剧", comic: "漫剧" };
const __hgRankContents = { rank_all: "all", rank_human: "human", rank_comic: "comic_series_rank", rank_ai: "ai_playlet" };

async function __hgBuildFilters() {
  if (__hgFilterMetaCache && Date.now() - __hgFilterMetaCache.at < 600000) return __hgFilterMetaCache.filters;
  const filters = {};
  const client = __hgGetClient();
  try {
    const rank = await client.shortRank({ content: "all", board: "", cursor: "" });
    for (const content of rank.contents || []) {
      const tid = Object.keys(__hgRankContents).find((k) => __hgRankContents[k] === content.id);
      if (!tid || !content.boards || content.boards.length === 0) continue;
      filters[tid] = [{
        key: "board",
        name: "榜单",
        value: [{ n: "默认榜单", v: "" }, ...content.boards.filter((b) => b.id).map((b) => ({ n: b.name || b.id, v: b.id }))],
      }];
    }
  } catch (err) {
    __hgRecordDiag("榜单筛选", err);
  }
  try {
    const rows = await client.shortFilterPanel("");
    const groups = [];
    for (const row of rows || []) {
      if (!row.key || !row.options || row.options.length === 0) continue;
      groups.push({
        key: row.key,
        name: row.name || row.key,
        value: [{ n: "全部", v: "" }, ...row.options.map((o) => ({ n: o.name || o.value, v: o.value }))],
      });
    }
    if (groups.length > 0) filters.filter = groups;
  } catch (err) {
    __hgRecordDiag("分类筛选面板", err);
  }
  __hgFilterMetaCache = { at: Date.now(), filters };
  return filters;
}

// 发现流空响应兜底（2026-12-02 真机实证：移动网络匿名请求 tab 返回成功但 0 条）。
// 顺序：原请求 → 换匿名设备重试一次 → 榜单兜底（仅第一页）→ 抛原错误出诊断。
const __hgRankFallback = { rec: "all", live: "human", comic: "comic_series_rank" };

async function __hgDiscoverPage(client, tid, channel, cursor) {
  try {
    return await client.discover({ channel, cursor });
  } catch (err) {
    if (!err || err.kind !== "anonymous_limited") throw err;
    if (cursor) return { items: [], hasMore: false, cursor: "" }; // 续页空 = 到底，不算失败
    try {
      await client.resetDevice("");
    } catch (rotErr) {
      __hgRecordDiag("换设备重试", rotErr);
    }
    try {
      return await client.discover({ channel, cursor: "" });
    } catch (err2) {
      if (!err2 || err2.kind !== "anonymous_limited") throw err2;
      const rank = await client.shortRank({ content: __hgRankFallback[tid] || "all", board: "", cursor: "" });
      const items = (rank.items || []).filter((it) => it.seriesId);
      if (items.length === 0) throw err2;
      __hgRecordDiag("发现流空响应，已用榜单兜底", err2);
      return { items, hasMore: false, cursor: "", fallback: true };
    }
  }
}

async function __hgCategoryPage(tid, pg, extend) {
  const client = __hgGetClient();
  const ext = extend || {};
  if (__hgDiscoverChannels[tid]) {
    const channel = __hgDiscoverChannels[tid];
    const paged = await __hgPaged("cat:" + tid, pg, (cursor) => __hgDiscoverPage(client, tid, channel, cursor));
    if (paged.raw && paged.raw.fallback) {
      return { ...paged, list: paged.items.map((it) => __hgShowToVod(it, "榜单兜底 · 第" + it.position + "名" + (it.episodeCount > 0 ? " · 全" + it.episodeCount + "集" : ""))) };
    }
    return { ...paged, list: paged.items.map((it) => __hgShowToVod(it)) };
  }
  if (__hgRankContents[tid]) {
    const board = String(ext.board || "");
    const paged = await __hgPaged("cat:" + tid + ":" + board, pg, (cursor) => client.shortRank({ content: __hgRankContents[tid], board, cursor }));
    const list = paged.items.filter((it) => it.seriesId).map((it) => __hgShowToVod(it, "第" + it.position + "名" + (it.episodeCount > 0 ? " · 全" + it.episodeCount + "集" : "") + (it.score ? " · " + it.score : "")));
    return { ...paged, list };
  }
  if (tid === "filter") {
    const selections = {};
    for (const key of __hgRequestMod.SHORT_FILTER_KEYS || []) {
      const v = ext[key];
      if (v != null && String(v).trim()) selections[key] = [String(v).trim()];
    }
    const paged = await __hgPaged("cat:filter:" + JSON.stringify(selections), pg, (cursor) => client.shortFilter({ selections, cursor }));
    return { ...paged, list: paged.items.map((it) => __hgShowToVod(it)) };
  }
  throw new Error("未知分类 " + tid);
}

// 季号解析：优先上游 index，其次标题「第X季」，最后按列表顺序。
// 实测依据（2026-12-02）：季元数据 index 可靠；集号每季从 1 重新编号且连续；
// 集数以实际 episode 列表为准（曾见季元数据 272 vs 实际 271，元数据不可全信）；
// 末尾 0 集季是未上线占位季。
function __hgCnNumeral(text) {
  const digits = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  let total = 0, section = 0, number = 0;
  for (const ch of String(text || "")) {
    if (ch in digits) { number = digits[ch]; }
    else if (ch === "十") { section += (number || 1) * 10; number = 0; }
    else if (ch === "百") { section += (number || 1) * 100; number = 0; }
    else if (ch === "千") { section += (number || 1) * 1000; number = 0; }
    else if (ch === "万") { total += (section + number) * 10000; section = 0; number = 0; }
  }
  return total + section + number;
}

function __hgSeasonNumber(season, fallbackIdx) {
  const idx = Number(season && season.index) || 0;
  if (idx >= 1) return idx;
  const title = String((season && season.title) || "");
  const cn = title.match(/第\s*([0-9]+|[一二三四五六七八九十百千万零]+)\s*季/);
  if (cn) {
    const n = /^[0-9]+$/.test(cn[1]) ? Number(cn[1]) : __hgCnNumeral(cn[1]);
    if (n >= 1) return n;
  }
  const en = title.match(/season\s*([0-9]+)/i);
  if (en) return Number(en[1]);
  return fallbackIdx + 1;
}

function __hgEpisodeName(ep, dupIndex) {
  const base = "第" + ep.number + "集";
  let name = dupIndex > 1 ? base + "（" + dupIndex + "）" : base;
  const title = __hgSan(ep.title);
  if (title && title !== base && !/^第[0-9]+集$/.test(title)) name = name + " " + title;
  return name.slice(0, 40);
}

// 官网明文路线（全通版不用 CENC 的播放来源）：详情页 seriesDetail.vid_list 给出
// 前几集官网 vid（v1_ 开头），fallback-play-info 回明文 MP4 直链（360P）。
const __hgWebVidCache = new Map();

async function __hgWebVidList(sid) {
  try {
    const resp = await __hgFetch("https://hongguoduanju.com/detail?series_id=" + encodeURIComponent(String(sid)), {
      headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15", Accept: "text/html,application/xhtml+xml,*/*" },
      timeoutMs: 9000,
    });
    const html = __hgUtf8Decode(new Uint8Array(await resp.arrayBuffer()));
    const i = html.indexOf("\"seriesDetail\":");
    if (i < 0) return [];
    const seg = html.slice(i, i + 120000);
    const m = /"vid_list"\s*:\s*\[([^\]]*)\]/.exec(seg);
    if (!m) return [];
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  } catch {
    return [];
  }
}

async function __hgWebPlayUrl(webVid) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = await __hgWebPlayUrlOnce(webVid);
    if (url) return url;
    if (attempt === 0) await new Promise((r) => setTimeout(r, 800));
  }
  return "";
}

async function __hgWebPlayUrlOnce(webVid) {
  const resp = await __hgFetch("https://hongguoduanju.com/api/video/protected/fallback-play-info?aid=8662", {
    method: "POST",
    headers: {
      "X-Xs-From-Web": "1",
      Referer: "https://hongguoduanju.com/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ item_id: String(webVid) }),
    timeoutMs: 12000,
  });
  const text = __hgUtf8Decode(new Uint8Array(await resp.arrayBuffer()));
  let d = {};
  try { d = JSON.parse(text); } catch {}
  const url = String((d && d.main_url) || "");
  return /^https?:\/\//i.test(url) ? url : "";
}

async function __hgBuildDetail(id) {
  const client = __hgGetClient();
  const detail = await client.getSeriesDetail(id);
  const series = detail.series;
  let seasonList = [{ seriesId: series.id, title: series.title, index: series.seasonIndex || 1, episodeCount: series.episodeCount }];
  try {
    const seasonsInfo = await client.seasons(id, series);
    if (seasonsInfo && Array.isArray(seasonsInfo.seasons) && seasonsInfo.seasons.length > 0) seasonList = seasonsInfo.seasons;
  } catch (err) {
    __hgRecordDiag("多季查询", err);
  }
  seasonList = seasonList
    .map((season, idx) => ({ ...season, seasonNo: __hgSeasonNumber(season, idx) }))
    .sort((a, b) => a.seasonNo - b.seasonNo);
  const isMulti = seasonList.length > 1;
  const detailById = new Map([[series.id, detail]]);
  if (isMulti) {
    try {
      const batch = await client.getSeriesBatch(seasonList.map((s) => s.seriesId));
      for (const d of batch) detailById.set(d.series.id, d);
    } catch (err) {
      __hgRecordDiag("多季详情", err);
    }
  }
  const webVids = await __hgWebVidList(series.id);
  const playFrom = [];
  const playUrl = [];
  let totalEps = 0;
  let lockedEps = 0;
  const unreleasedSeasons = []; // 详情已取到但 0 集：未上线占位季
  const missingSeasons = []; // 详情未取到
  const lockedSeasons = []; // 有集但全部锁定
  const seasonBreakdown = [];
  const usedNames = new Set();
  seasonList.forEach((season) => {
    const d = detailById.get(season.seriesId);
    if (!d) { missingSeasons.push(season.seasonNo); return; }
    const seenIds = new Set();
    const eps = [...(d.episodes || [])]
      .filter((e) => { if (seenIds.has(e.id)) return false; seenIds.add(e.id); return true; })
      .sort((a, b) => a.number - b.number);
    totalEps += eps.length;
    if (eps.length === 0) { unreleasedSeasons.push(season.seasonNo); return; }
    const playable = eps.filter((e) => e.playable !== false);
    lockedEps += eps.length - playable.length;
    seasonBreakdown.push("第" + season.seasonNo + "季 " + eps.length + "集");
    if (playable.length === 0) { lockedSeasons.push(season.seasonNo); return; }
    let name = isMulti ? "第" + season.seasonNo + "季·" + playable.length + "集" : "全集·" + playable.length + "集";
    if (usedNames.has(name)) name = name + "(" + season.seasonNo + ")";
    usedNames.add(name);
    playFrom.push(name);
    const numberCounts = new Map();
    playUrl.push(playable.map((e) => {
      const dup = (numberCounts.get(e.number) || 0) + 1;
      numberCounts.set(e.number, dup);
      const wv = season.seriesId === series.id ? webVids[(Number(e.number) || 1) - 1] : "";
      return __hgEpisodeName(e, dup) + "$" + e.id + "@" + (wv || "") + "@" + season.seriesId + "@" + (Number(e.number) || 1);
    }).join("#"));
  });
  const remarksParts = [];
  if (totalEps > 0) remarksParts.push("全" + totalEps + "集");
  if (webVids.length > 0) remarksParts.push("前" + webVids.length + "集官网明文可播");
  if (isMulti) remarksParts.push("共" + seasonList.length + "季");
  if (unreleasedSeasons.length > 0) remarksParts.push("第" + unreleasedSeasons.join("、") + "季未上线");
  if (missingSeasons.length > 0) remarksParts.push("第" + missingSeasons.join("、") + "季待补");
  if (lockedSeasons.length > 0) remarksParts.push("第" + lockedSeasons.join("、") + "季暂无可播集");
  if (lockedEps > 0) remarksParts.push("已过滤锁定" + lockedEps + "集");
  if (!isMulti && series.rightText && totalEps === 0) remarksParts.push(series.rightText);
  const contentParts = [];
  if (series.description) contentParts.push(series.description);
  if (isMulti && seasonBreakdown.length > 0) contentParts.push("季集对应：" + seasonBreakdown.join(" · "));
  if (series.playCount > 0) contentParts.push("播放量：" + __hgFmtCount(series.playCount));
  if (series.followCount > 0) contentParts.push("追剧：" + __hgFmtCount(series.followCount));
  if (unreleasedSeasons.length > 0) contentParts.push("说明：第" + unreleasedSeasons.join("、") + "季尚未上线，上线后重新打开详情会自动出现。");
  if (missingSeasons.length > 0) contentParts.push("说明：第" + missingSeasons.join("、") + "季详情本次未取到，已先列出其余季；重新打开详情可重试补全。");
  if (lockedSeasons.length > 0) contentParts.push("说明：第" + lockedSeasons.join("、") + "季的剧集目前全部被上游锁定，暂无可播集。");
  if (lockedEps > 0) contentParts.push("说明：上游标记锁定的 " + lockedEps + " 集已过滤，仅列可播集。");
  const year = series.createdAt > 0 ? String(new Date(series.createdAt * 1000).getFullYear()) : "";
  return {
    vod_id: String(series.id),
    vod_name: String(series.title || ""),
    vod_pic: String(series.coverUrl || ""),
    vod_remarks: remarksParts.join(" · "),
    vod_content: contentParts.join("\n"),
    vod_actor: "",
    vod_director: "",
    vod_year: year,
    vod_area: "",
    vod_lang: "中文",
    type_name: "红果短剧",
    vod_play_from: playFrom.length > 0 ? playFrom.join("$$$") : "诊断",
    vod_play_url: playUrl.length > 0 ? playUrl.join("$$$") : "无可播集（可能已下架或全部锁定）$hg_diag",
  };
}

function __hgPickStream(streams) {
  // 全通版：明文与加密流都可选（加密流走宿主原生 decryptKey）；同档明文优先
  const usable = streams.filter((s) => s && /^https?:\/\//i.test(String(s.url || "")) && !s.dash);
  const scored = usable.map((s) => {
    // 以短边判定清晰度：竖屏 1080x1920 与横屏 1920x1080 都算 1080 档。
    const w = Number(s.width) || 0;
    const h = Number(s.height) || 0;
    const shortSide = w > 0 && h > 0 ? Math.min(w, h) : Math.max(w, h);
    // 360P 及以下一律移除（短边 <480 不选）
    if (shortSide > 0 && shortSide < 480) return { s, score: -1e9 };
    let score = shortSide > 0 ? -Math.abs(shortSide - 1080) * 10 : -100000;
    if (s.hls) score -= 30;
    const codec = String(s.codec || "").toLowerCase();
    if (codec.includes("hevc") || codec.includes("265") || codec.includes("bytevc1")) score += 5;
    // bytevc2 是平台给部分剧 720p 及以下档的编码；映匣播放器可重封装播放，
    // 但付转码代价、起播慢，只在没有其他流时才用它（2026-12-03 源码研读结论）。
    if (codec.includes("bytevc2")) score -= 100000;
    if (!s.protected) score += 3;
    score += Math.min(20, (Number(s.bitrate) || 0) / 500000);
    return { s, score };
  });
  scored.sort((a, b) => b.score - a.score);
  const best = scored.length > 0 ? scored[0] : null;
  return best && best.score > -1e8 ? best.s : null;
}

export default {
  async init(ext) {
    try {
      if (typeof ext === "string" && ext.trim().startsWith("{")) __hgExt = JSON.parse(ext);
      else if (ext && typeof ext === "object") __hgExt = ext.ext && typeof ext.ext === "string" && ext.ext.trim().startsWith("{") ? JSON.parse(ext.ext) : ext;
    } catch {
      __hgExt = {};
    }
    __hgClient = null;
  },

  async home(filter) {
    const result = { class: __hgCats, list: [] };
    if (filter) {
      try {
        const filters = await __hgBuildFilters();
        if (Object.keys(filters).length > 0) result.filters = filters;
      } catch (err) {
        result.list = [__hgDiagItem("首页筛选", err)];
      }
    }
    return result;
  },

  async homeVod() {
    try {
      const paged = await __hgCategoryPage("rec", 1, {});
      return { list: paged.list };
    } catch (err) {
      return { list: [__hgDiagItem("首页推荐", err)] };
    }
  },

  async category(tid, pg, filter, extend = {}) {
    const stage = "分类 " + String(tid || "");
    try {
      const paged = await __hgCategoryPage(String(tid || "rec"), pg, extend || {});
      if (paged.list.length === 0) {
        return { page: paged.page, pagecount: paged.pagecount, limit: paged.limit, total: paged.total, list: [__hgDiagItem(stage, new Error("上游返回空列表"))] };
      }
      return { page: paged.page, pagecount: paged.pagecount, limit: paged.limit, total: paged.total, list: paged.list };
    } catch (err) {
      return { page: Math.max(1, Number(pg) || 1), pagecount: Math.max(1, Number(pg) || 1), limit: 20, total: 1, list: [__hgDiagItem(stage, err)] };
    }
  },

  async detail(ids) {
    const raw = Array.isArray(ids) ? ids : String(ids == null ? "" : ids).split(",");
    const list = [];
    for (const rawId of raw.slice(0, 5)) {
      const id = String(rawId || "").trim();
      if (!id) continue;
      if (id === "hg_diag") { list.push(__hgDiagVod()); continue; }
      try {
        list.push(await __hgBuildDetail(id));
      } catch (err) {
        const d = __hgRecordDiag("详情", err);
        list.push({
          vod_id: id,
          vod_name: "红果诊断：详情失败",
          vod_pic: "",
          vod_remarks: d.message.slice(0, 60),
          vod_content: "阶段：详情\n错误：" + d.message + "\n时间：" + d.at + "\n说明：请稍后重试，或返回列表重新进入。",
          vod_play_from: "诊断",
          vod_play_url: "诊断说明$hg_diag",
        });
      }
    }
    if (list.length === 0) list.push(__hgDiagVod());
    return { list };
  },

  async search(wd, quick, pg) {
    const keyword = String(wd || "").trim();
    const page = Math.max(1, Number(pg) || 1);
    if (!keyword) return { page, pagecount: page, limit: 20, total: 0, list: [] };
    try {
      const client = __hgGetClient();
      const paged = await __hgPaged("search:" + keyword, page, (cursor) => client.search(keyword, { cursor }));
      const list = paged.items.map((it) => __hgShowToVod(it));
      if (list.length === 0) {
        return { page, pagecount: page, limit: 20, total: 1, list: [__hgDiagItem("搜索", new Error("无结果或匿名限流，请稍后重试"))] };
      }
      return { page: paged.page, pagecount: paged.pagecount, limit: paged.limit, total: paged.total, list };
    } catch (err) {
      const kind = err && err.kind ? String(err.kind) : "";
      const friendly = kind === "anonymous_limited" ? new Error("无结果或匿名限流，请稍后重试") : err;
      return { page, pagecount: page, limit: 20, total: 1, list: [__hgDiagItem("搜索", friendly)] };
    }
  },

  async play(flag, id, flags) {
    // 失败文案同时写 msg 与 errMsg：映匣宿主在 url 为空时透传 errMsg/msg/message，
    // 双写保证用户看到的是具体失败原因而不是通用报错。
    const playFail = (stage, message) => {
      const text = "红果播放失败（" + stage + "）：" + message;
      return { parse: 0, url: "", msg: text, errMsg: text };
    };
    const rawId = String(id || "").trim();
    const idParts = rawId.split("@");
    const episodeId = idParts[0] || "";
    let webVid = idParts[1] || "";
    const playSid = idParts[2] || "";
    const playEpNo = Number(idParts[3]) || 0;
    if (!episodeId || episodeId === "hg_diag") {
      const d = __hgLastDiag || { stage: "播放", message: "缺少剧集标识", at: "" };
      return playFail(d.stage, d.message);
    }
    const tryWebRoute = async () => {
      let wv = webVid;
      if (!wv && playSid && playEpNo > 0) {
        try {
          let list = __hgWebVidCache.get(playSid);
          if (!list) {
            list = await __hgWebVidList(playSid);
            __hgWebVidCache.set(playSid, list);
          }
          wv = list[playEpNo - 1] || "";
        } catch {}
      }
      if (!wv) return "";
      try {
        return await __hgWebPlayUrl(wv);
      } catch (errWeb) {
        __hgRecordDiag("官网明文取流", errWeb);
        return "";
      }
    };
    try {
      const client = __hgGetClient();
      // 60 秒预算：play 入口起算约 50 秒截止，取流回退链超时后跳过剩余通道。
      const pb = await client.resolvePlayback(episodeId, { deadlineAt: Date.now() + 50000 });
      if (typeof globalThis.__hgStreamsHook === "function") { try { globalThis.__hgStreamsHook(pb.streams || []); } catch {} }
      if (pb.audioUrl) {
        const d = __hgRecordDiag("播放取流", new Error("该集为音视频分离流，暂不支持"));
        return playFail("播放取流", d.message);
      }
      const chosen = __hgPickStream(pb.streams || []);
      if (!chosen) {
        const webUrl = await tryWebRoute();
        if (webUrl) {
          return { parse: 0, url: webUrl, header: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15" } };
        }
        const d = __hgRecordDiag("播放取流", new Error("没有可用的视频流（360P 及以下已移除，官网明文路线也未通）"));
        return playFail("播放取流", d.message);
      }
      const result = {
        parse: 0,
        url: String(chosen.url),
        header: { "User-Agent": __hgAppMod.playbackUserAgent(__hgAppMod.deviceOrDefault(null)) },
      };
      // backupUrls 只收同一流条目（同集同档）的备用节点：解析层已按条目填充
      // backup_url/backup_url_1/backup_url_2 并去重，这里再过滤非法地址与主地址本身。
      // 宿主在 Range 层按节点切换，各节点须为同一文件（总长一致）。
      const backups = [...new Set((chosen.backupUrls || []).map((u) => String(u || "")))]
        .filter((u) => /^https?:\/\//i.test(u) && u !== result.url);
      if (backups.length > 0) result.backupUrls = backups;
      result.retryHeader = { Referer: "https://www.hongguoduanju.com/" };
      // 模型带时长（video_duration 秒）时透传 duration，供宿主弹幕分段与进度使用。
      if (Number(pb.durationSeconds) > 0) result.duration = Math.round(Number(pb.durationSeconds));
      if (chosen.protected || pb.protected) {
        // 加密流：宿主原生 AES-CTR 解密（无中继、无 VPS）；密钥材料缺失时改走官网明文兜底
        let hex = "";
        if (pb.keyMaterial) {
          const key = client.contentKey({ protected: true, keyMaterial: pb.keyMaterial });
          hex = String((key && key.hex) || "").toLowerCase();
        }
        if (/^[0-9a-f]{32}$/.test(hex)) {
          result.decryptKey = hex;
        } else {
          const webUrl = await tryWebRoute();
          if (webUrl) {
            return { parse: 0, url: webUrl, header: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15" } };
          }
          const d = __hgRecordDiag("播放解密", new Error("加密流未返回密钥材料，官网明文路线也未通"));
          return playFail("播放解密", d.message);
        }
      }
      return result;
    } catch (err) {
      const webUrl = await tryWebRoute();
      if (webUrl) {
        return { parse: 0, url: webUrl, header: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15" } };
      }
      const d = __hgRecordDiag("播放取流", err);
      return playFail("播放取流", d.message);
    }
  },

  async proxy(params) {
    return [404, "text/plain; charset=utf-8", "红果全通版不使用代理"];
  },
};
