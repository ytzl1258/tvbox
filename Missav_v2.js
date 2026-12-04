import 'lib/crypto-js.js';
import 'lib/jsencrypt.js';
import * as cheerio from 'lib/cheerio.min.js';
const parseHTML = html => cheerio.load(String(html || ''));
// Shared helpers inlined into every spider below, so each file stands alone.
const CryptoJS = globalThis.CryptoJS;
const JSE = () => new globalThis.JSEncrypt();
const utf8 = text => CryptoJS.enc.Utf8.parse(String(text));
const native = typeof globalThis.nativeCrypto === 'function' ? globalThis.nativeCrypto : null;
const hash = (alg, text) => native ? native({ op: 'hash', alg, dataText: String(text) }).hex : CryptoJS[alg.toUpperCase()](String(text)).toString();
const md5 = text => hash('md5', text);
const aesEncrypt = (text, key, iv, { mode = 'CBC', output = 'base64' } = {}) => {
    if (native) {
        const answer = native({ op: 'aes', encrypt: true, mode, keyText: String(key), ivText: mode === 'ECB' ? '' : String(iv), dataText: String(text), output: output === 'hex' ? 'hex' : 'base64' });
        return output === 'hex' ? answer.hex : answer.data;
    }
    const options = { mode: CryptoJS.mode[mode], padding: CryptoJS.pad.Pkcs7 };
    if (mode !== 'ECB') options.iv = utf8(iv);
    const cipher = CryptoJS.AES.encrypt(utf8(text), utf8(key), options).ciphertext;
    return output === 'hex' ? cipher.toString(CryptoJS.enc.Hex) : cipher.toString(CryptoJS.enc.Base64);
};
const aesDecrypt = (data, key, iv, { mode = 'CBC', input = 'base64' } = {}) => {
    if (native) {
        const request = { op: 'aes', encrypt: false, mode, keyText: String(key), ivText: mode === 'ECB' ? '' : String(iv), output: 'text' };
        request[input === 'hex' ? 'dataHex' : 'data'] = String(data).trim();
        return native(request).text;
    }
    const options = { mode: CryptoJS.mode[mode], padding: CryptoJS.pad.Pkcs7 };
    if (mode !== 'ECB') options.iv = utf8(iv);
    const cipher = (input === 'hex' ? CryptoJS.enc.Hex : CryptoJS.enc.Base64).parse(String(data).trim());
    return CryptoJS.AES.decrypt({ ciphertext: cipher }, utf8(key), options).toString(CryptoJS.enc.Utf8);
};
const rsaEncrypt = (text, publicKey) => {
    const rsa = JSE();
    rsa.setPublicKey(publicKey);
    const result = rsa.encrypt(String(text));
    if (!result) throw new Error('RSA encryption failed');
    return result;
};
const rsaDecrypt = (data, privateKey) => {
    const rsa = JSE();
    rsa.setPrivateKey(String(privateKey).replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
    const result = rsa.decrypt(String(data));
    if (result === false || result == null) throw new Error('RSA decryption failed');
    return result;
};
const randomHex = bytes => {
    let out = '';
    for (let i = 0; i < bytes; i++) out += Math.floor(Math.random() * 256).toString(16).padStart(2, '0');
    return out;
};
const formBody = data => Object.keys(data).map(key => encodeURIComponent(key) + '=' + encodeURIComponent(data[key] == null ? '' : data[key])).join('&');
const store = name => ({
    get: key => globalThis.local.get('spider_' + name, key),
    set: (key, value) => globalThis.local.set('spider_' + name, key, value == null ? '' : String(value)),
    json(key) { try { return JSON.parse(this.get(key) || 'null'); } catch { return null; } },
    setJSON(key, value) { this.set(key, JSON.stringify(value)); },
});

// MissAV (missav.live): MacCMS-style cards and a player page whose `eval(function(p,a,c,k,e,d)…` payload
// (Dean Edwards packer) names the surrit.com HLS address, or a UUID that builds `https://surrit.com/<uuid>/…`.
//
// 网络通道（直连与代理都可用）：
//   1) 直连 —— globalThis.req 走 App 的网络栈。App 配了代理就走代理、没配就直连，两种环境天然兼容。
//   2) 阅读代理 —— 直连被 Cloudflare 拦或超时后，逐个尝试 ext.readers 里的多个 reader（默认 r.jina.ai 及
//      其 http/https 变体），由它们从自己的出口取回原始 HTML，承载列表/详情/播放页。reader 可能被限流，
//      所以内置多个备选自动降级。ext.readers 用逗号分隔可自定义；设为 "-"/none/off/direct 可关闭。
//   3) cf_clearance Cookie —— 绑定出口 IP 与 User-Agent、约半小时过期，作为最后手段，在直连通道随请求带上。
//   4) 浏览器兜底 —— 页面里没有流地址时 play 返回 parse:1，把页面交给 App 内置浏览器过验证。
// 流媒体：surrit.com 也带 Cloudflare，play 先用 3 套 header 探测 m3u8 是否可读；探测通过则直连播放
//   (parse:0)，探测不通过也仍返回最高档地址交给 App 网络判定（403 随出口 IP 变化，本网络不通≠用户网络不通）。
// ext: {"site": "https://missav.live/dm247/cn", "cookie": "cf_clearance=...", "userAgent": "...",
//       "readers": "https://r.jina.ai/,https://r.jina.ai/http://", "reader": "https://r.jina.ai/", "quality": "1080p"}

const DEFAULT_SITE = 'https://missav.live/dm247/cn';
// 阅读代理备选：直连被 Cloudflare 拦或直连网络不通时逐个尝试。
// 末尾带 ?url= / ?quest= 的前缀会把目标地址 URL 编码后附加；其余前缀直接拼接完整目标地址。
// 这些是应用层公共代理，App 走不走系统代理都不影响它们自身的可达性——这正是「直连也能用」的关键。
const DEFAULT_READERS = [
    'https://r.jina.ai/',                       // jina reader，返回 HTML（带 x-respond-with: html）
    'https://api.allorigins.win/raw?url=',      // allorigins，返回原始 HTML
    'https://api.codetabs.com/v1/proxy?quest=', // codetabs，返回原始内容
    'https://corsproxy.io/?',                   // corsproxy，返回原始内容
];
// 可在 ext.readers 用逗号分隔覆盖，末尾 '-'/none/off/direct 表示关闭阅读代理。
// 若某个代理在你网络下可达但被限流，把它单独放到 ext.readers 第一位即可。
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const COVER = 'https://fourhoi.com';
const CATEGORIES = [
    { type_id: 'new', type_name: '最近更新' },
    { type_id: 'release', type_name: '新作上市' },
    { type_id: 'chinese-subtitle', type_name: '中文字幕' },
    { type_id: 'uncensored-leak', type_name: '无码流出' },
    { type_id: 'amateur', type_name: '素人' },
    { type_id: 'fc2', type_name: 'FC2' }
];
const NOT_VIDEO = new Set([
    'new', 'release', 'chinese-subtitle', 'english-subtitle', 'uncensored-leak', 'amateur', 'fc2', 'popular',
    'search', 'actresses', 'genres', 'makers', 'series', 'labels', 'directors', 'tags', 'playlists', 'saved',
    'en', 'cn', 'zh', 'ja', 'dm265', 'login', 'signup', 'about', 'contact', 'dmca',
]);

const saved = store('missav');
let settings = {};
let config = null;

const clean = value => String(value || '').replace(/\s+/g, ' ').trim();

function siteConfig() {
    const raw = String(settings.site || saved.get('site') || DEFAULT_SITE).trim();
    const match = /^(https?:\/\/[^/\s?#]+)(\/[^?#\s]*)?/i.exec(raw) || /^(https?:\/\/[^/\s?#]+)(\/[^?#\s]*)?/i.exec(DEFAULT_SITE);
    const origin = match[1].replace(/\/+$/, '');
    let basePath = (match[2] || '').replace(/\/+$/, '');
    const language = String(settings.lang || 'auto').trim();
    if (language && language !== 'auto') {
        const dm = /^(\/dm\d+)(?:\/[a-z]{2,3})?$/i.exec(basePath);
        basePath = dm ? dm[1] + '/' + language : '/' + language;
    } else if (!basePath) {
        basePath = '/dm265/en';
    }
    const lang = (/\/([a-z]{2,3})$/i.exec(basePath) || [])[1] || 'en';
    return { origin, basePath, lang: lang.toLowerCase(), baseUrl: origin + basePath };
}

function userAgent() {
    return String(settings.userAgent || '').replace(/[\r\n]+/g, ' ').trim() || UA;
}

function pageHeaders(referer) {
    const h = {
        'User-Agent': userAgent(),
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
        Referer: referer || config.origin + '/',
    };
    const cookie = String(settings.cookie || '').replace(/[\r\n]+/g, '; ').trim();
    if (cookie) h.Cookie = cookie;
    return h;
}

// A Cloudflare answer, either the managed challenge or the firewall block page.
const CHALLENGE = /Just a moment|Attention Required|Enable JavaScript and cookies|cf-browser-verification|challenge-platform|__cf_chl_|Sorry, you have been blocked/i;

function isChallenge(code, body) {
    return (code === 403 || code === 503 || code === 429) && CHALLENGE.test(String(body || ''));
}

// reader 列表：ext.readers 逗号分隔可覆盖；'-'/none/off/direct 表示关闭阅读代理。
function readerPrefixes() {
    const raw = settings.readers != null ? settings.readers : settings.reader;
    let value;
    if (raw == null || String(raw).trim() === '') value = DEFAULT_READERS.join(',');
    else value = String(raw).trim();
    if (value === '-' || /^(?:none|off|direct)$/i.test(value)) return [];
    const out = [];
    for (const item of value.split(/[,，\s]+/)) {
        let p = item.trim();
        if (!p) continue;
        // 拼接式前缀（无 query）补尾斜杠；query 式前缀原样保留。
        if (!/\?/.test(p) && !/\/$/.test(p)) p += '/';
        out.push(p);
    }
    return out;
}

// 把 reader 前缀和目标地址拼成最终请求 URL。
// 两类前缀：① query 参数式（含 ?url= / ?quest= 等）——目标地址要 encodeURIComponent；
//           ② 拼接式（如 r.jina.ai/）——目标地址原样拼在后面，r.jina.ai 会自动识别其中的 http(s)://。
function readerTarget(prefix, url) {
    if (/[?&](?:url|quest|target|q|apiurl)=?$/i.test(prefix)) return prefix + encodeURIComponent(url);
    return prefix + url;
}

// 上次成功过的 reader 前缀，优先重试（避免每次都从最慢的那个开始）。
const READER_GOOD_KEY = 'reader_good';
function orderedReaders() {
    const all = readerPrefixes();
    const good = String(saved.get(READER_GOOD_KEY) || '');
    if (!good) return all;
    const hit = all.find(p => p === good);
    if (!hit) return all;
    return [hit].concat(all.filter(p => p !== hit));
}

// 从 reader 返回的文本里提取真正的 HTML。
function cleanReaderData(data) {
    let out = String(data || '');
    // allorigins 等会把 HTML 作为 JSON 字符串返回，先尝试还原。
    if (/^\s*"/.test(out)) {
        try { const un = JSON.parse(out); if (typeof un === 'string') out = un; } catch {}
    }
    // 有些 reader 在正文前加一段 `Title: …` 说明，真正文档从 `<` 开始；转义的 \u003c 也可能是 HTML 起点。
    const head = out.search(/<|\\u003c/i);
    if (head > 0) out = out.slice(head);
    out = out.replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>').replace(/\\\//g, '/');
    // reader 没穿透验证时，会把拦截页原样吐回来，这种不算成功。
    if (CHALLENGE.test(out) && !/class=["']thumbnail|og:title|player_aaaa/i.test(out)) return '';
    if (out.indexOf('<') < 0) return '';
    return out;
}

// 阅读代理取页面：从自己的出口发起请求，不带站点 Cookie/Referer。
// 逐个 reader 尝试，任一成功即记住并优先复用；全失败返回空串交给上层判断。
function readerHtml(url, timeout) {
    const prefixes = orderedReaders();
    for (const prefix of prefixes) {
        try {
            const response = globalThis.req(readerTarget(prefix, url), {
                headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'X-Return-Format': 'html', 'x-respond-with': 'html' },
                timeout: timeout || 12000,
            });
            const code = response ? response.code : 0;
            const raw = response && typeof response.content === 'string' ? response.content : '';
            if (code < 200 || code >= 300 || !raw) continue;
            const data = cleanReaderData(raw);
            if (!data) continue;
            saved.set(READER_GOOD_KEY, prefix);
            return data;
        } catch { /* 这个 reader 失败，换下一个 */ }
    }
    return '';
}

// 直连取页面：走 App 网络栈（App 配代理即代理、没配即直连），短超时以便快速降级。
function directHtml(url, referer) {
    const response = globalThis.req(url, { headers: pageHeaders(referer || config.baseUrl), timeout: 8000 });
    const code = response ? response.code : 0;
    const data = response && typeof response.content === 'string' ? response.content : '';
    return { code, data };
}

// 直连是否值得尝试：直连连续失败时短暂跳过，避免每次都先干等 8 秒直连超时。
const DIRECT_BAD_KEY = 'direct_bad';
const DIRECT_BAD_TTL = 60000; // 60 秒内直连失败过就先走 reader
function directIsBad() {
    const t = Number(saved.get(DIRECT_BAD_KEY) || 0);
    return t > 0 && Date.now() - t < DIRECT_BAD_TTL;
}
function markDirect(bad) {
    saved.set(DIRECT_BAD_KEY, bad ? String(Date.now()) : '0');
}

// 多通道取页面：
//   通道 1 直连（8s 短超时）——App 配代理即走代理、没配即直连，两种环境天然兼容；
//   通道 2 多个应用层的公共 reader 代理（12s）——绕开 Cloudflare，也绕开 App 的直连/代理设置，
//          这是「纯直连网络下也能加载」的关键。任一通道成功即返回。
// 直连失败会自动记入短期黑名单，之后这段时间优先走 reader，避免每次都干等直连超时。
function fetchHtml(url, options) {
    const opts = options || {};
    let direct = { code: 0, data: '' };
    if (!directIsBad()) {
        try { direct = directHtml(url, opts.referer); } catch { direct = { code: 0, data: '' }; }
    }

    const blocked = isChallenge(direct.code, direct.data);
    const usable = direct.code >= 200 && direct.code < 300 && !!direct.data && !blocked;

    if (usable) { markDirect(false); return direct.data; }

    // 直连失败（CF 验证 / 超时 / 4xx）：记一笔，立即降级到 reader。
    if (direct.code || !direct.code) markDirect(true);

    const relayed = readerHtml(url);
    if (relayed) return relayed;

    // 所有通道都没拿到内容。
    if (direct.code === 404) { if (opts.notFoundAsEmpty) return ''; throw new Error('请求的内容不存在'); }
    if (direct.code === 429) throw new Error('请求过于频繁，请稍后再试');
    throw new Error('[v2] 直连与所有阅读代理均未能取回页面（站点触发 Cloudflare 验证，或当前网络到不了境外）。请在源设置填写 cf_clearance Cookie 与对应 User-Agent，或在 ext.readers 里加入你网络下可用的代理');
}

function absolute(raw, base) {
    const text = String(raw || '').trim();
    if (!text || /^(?:javascript|data|blob|#)/i.test(text)) return '';
    if (text.startsWith('//')) return 'https:' + text;
    if (/^https?:\/\//i.test(text)) return text;
    try { return new URL(text, base || config.origin + '/').href; } catch { return ''; }
}

function codeOf(href, origin) {
    let path = String(href || '').trim();
    if (path.startsWith(origin)) path = path.slice(origin.length);
    else if (/^https?:\/\//i.test(path)) { const m = /^https?:\/\/[^/]+(\/.*)$/i.exec(path); if (!m) return null; path = m[1]; }
    path = path.split(/[?#]/)[0].replace(/\/+$/, '');
    if (!path || path[0] !== '/') return null;
    const parts = path.split('/').filter(Boolean);
    if (!parts.length) return null;
    for (let i = 0; i < parts.length - 1; i++) {
        if (/^(?:actresses|genres|makers|series|labels|directors|tags|search|playlists|saved)$/i.test(parts[i])) return null;
    }
    const slug = parts[parts.length - 1];
    if (!slug || NOT_VIDEO.has(slug.toLowerCase()) || /^dm\d+$/i.test(slug)) return null;
    if (!/^[a-zA-Z0-9_-]{3,120}$/.test(slug) || !/[0-9-]/.test(slug)) return null;
    return { id: slug.toLowerCase(), path };
}

function posterUrl(raw) {
    const value = String(raw || '').trim();
    if (!value || /\.(?:mp4|webm|m3u8|ts|mov|mkv|avi|mp3|m4a|ogg)(?:[?#]|$)/i.test(value)) return '';
    if (/(?:placeholder|loading|blank|spacer|1x1|logo|favicon|avatar|empty)\.(?:gif|png|svg|jpg|webp)/i.test(value.split(/[?#]/)[0])) return '';
    return value;
}

// 封面清晰度：fourhoi.com 同一部片有多个尺寸，实测 ssni-888 的
//   cover-t.jpg  330x222   31 KB   （旧版用的这张，糊）
//   cover-n.jpg  800x538  152 KB
//   cover.jpg    800x538  153 KB
// 所以统一升到 cover.jpg。图床认不出 cover.jpg 时会退回 cover-n.jpg。
function bigCover(url) {
    const text = String(url || '');
    if (!text) return '';
    if (!/^https?:\/\/(?:[a-z0-9-]+\.)?fourhoi\.com\//i.test(text)) return text;
    return text.replace(/\/cover(?:-t|-n|-s)?\.(jpg|jpeg|png|webp)$/i, '/cover.jpg');
}

function card(block, origin) {
    const $ = parseHTML(block);
    let info = null, title = '', alt = '';
    $('a[href]').each((i, element) => {
        const link = $(element);
        const found = codeOf(link.attr('href'), origin);
        if (!found) return;
        if (!info) info = found;
        const text = clean(link.text());
        if (text.length >= 3 && !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(text) && !/^(?:HD|4K|NEW|VR)$/i.test(text)) title = text;
        const image = link.find('img').first();
        if (!alt && image.attr('alt')) alt = clean(image.attr('alt'));
    });
    if (!info) return null;
    const name = (title || alt || info.id.toUpperCase()).slice(0, 240);
    const item = { vod_id: info.id, vod_name: name };
    let poster = '';
    $('img').each((i, element) => {
        if (poster) return;
        const image = $(element);
        for (const attribute of ['data-src', 'data-original', 'data-lazy-src', 'src']) {
            const value = image.attr(attribute);
            if (!value) continue;
            const candidate = posterUrl(absolute(value.split(',')[0].trim().split(/\s+/)[0], origin + '/'));
            if (/^https?:\/\//i.test(candidate)) { poster = candidate; return; }
        }
    });
    if (!poster) {
        const covered = /https?:\/\/(?:[a-z0-9-]+\.)?fourhoi\.com\/([a-zA-Z0-9_-]+)\//i.exec(block);
        poster = COVER + '/' + (covered ? covered[1] : info.id) + '/cover.jpg';
    }
    if (poster) item.vod_pic = bigCover(poster);
    return item;
}

function cards(html, origin) {
    if (!html) return [];
    const out = [], seen = new Set();
    const starts = [];
    const regex = /<div\b[^>]*class=["'][^"']*\bthumbnail\b[^"']*["'][^>]*>/gi;
    let match;
    while ((match = regex.exec(html)) !== null) starts.push(match.index);
    for (let i = 0; i < starts.length; i++) {
        const end = i + 1 < starts.length ? starts[i + 1] : Math.min(html.length, starts[i] + 4500);
        const item = card(html.slice(starts[i], end), origin);
        if (!item || seen.has(item.vod_id)) continue;
        seen.add(item.vod_id);
        out.push(item);
        if (out.length >= 1000) return out;
    }
    if (out.length) return out;
    // The grid changed shape: group every anchor that names a code and parse the surrounding block.
    const grouped = new Map();
    const anchors = /<a\b([^>]*\bhref=["']([^"']+)["'][^>]*)>([\s\S]*?)<\/a>/gi;
    while ((match = anchors.exec(html)) !== null) {
        const found = codeOf(match[2], origin);
        if (!found || seen.has(found.id)) continue;
        const snippet = html.slice(Math.max(0, match.index - 400), Math.min(html.length, match.index + match[0].length + 600));
        if (!grouped.has(found.id)) grouped.set(found.id, []);
        grouped.get(found.id).push(snippet);
    }
    for (const [, snippets] of grouped) {
        const item = card(snippets.join('\n'), origin);
        if (!item || seen.has(item.vod_id)) continue;
        seen.add(item.vod_id);
        out.push(item);
    }
    return out;
}

function listing(category, pageNumber, keyword) {
    let base;
    if (keyword) base = config.baseUrl + '/search/' + encodeURIComponent(keyword);
    else if (category === 'home' || !category) base = config.baseUrl;
    else base = config.baseUrl + '/' + String(category).replace(/^\/+|\/+$/g, '');
    const query = [];
    if (pageNumber > 1) query.push('page=' + pageNumber);
    const url = base + (query.length ? (base.includes('?') ? '&' : '?') + query.join('&') : '');
    let html = fetchHtml(url, { notFoundAsEmpty: pageNumber > 1 });
    if (!html && pageNumber === 1 && /^\/dm\d+\//i.test(config.basePath)) {
        html = fetchHtml(config.origin + '/' + config.lang + (keyword ? '/search/' + encodeURIComponent(keyword) : (category ? '/' + category : '')), { notFoundAsEmpty: true });
    }
    const list = cards(html, config.origin);
    const next = pageNumber + 1;
    const more = !!html && list.length > 0 && (new RegExp('[?&]page=' + next + '(?:[&#"\']|$)', 'i').test(html) || /rel=["\']next["\']/i.test(html) || !/[?&]page=\d+/i.test(html));
    return { list, page: pageNumber, pagecount: more ? next : pageNumber, limit: 30, total: more ? next * 30 : pageNumber * 30 };
}

// Dean Edwards packer: eval(function(p,a,c,k,e,d){…}('…',radix,count,'word|word|…'.split('|'),0,{}))
function unpack(html) {
    const chunks = [];
    const packer = /eval\(function\(p,a,c,k,e,[dr]\)\{[\s\S]*?\}\(\s*(['"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])([\s\S]*?)\5\.split\(['"]\|['"]\)/g;
    let match;
    while ((match = packer.exec(html)) !== null) {
        try {
            const payload = match[2].replace(/\\'/g, "'").replace(/\\"/g, '"');
            const radix = parseInt(match[3], 10), count = parseInt(match[4], 10), table = match[6].split('|');
            if (!radix || !count || !table.length) continue;
            const encode = (value, base) => {
                const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
                const head = value < base ? '' : encode(Math.floor(value / base), base);
                const rest = value % base;
                return head + (rest > 35 ? String.fromCharCode(rest + 29) : alphabet.charAt(rest));
            };
            const dict = new Map();
            for (let i = count - 1; i >= 0; i--) dict.set(encode(i, radix), table[i] || encode(i, radix));
            chunks.push(payload.replace(/\b\w+\b/g, word => dict.has(word) ? dict.get(word) : word));
        } catch { /* ignore a payload that is not the packer's */ }
    }
    return chunks.join('\n');
}

function streams(html) {
    const out = [], seen = new Set();
    const add = (id, name, url) => {
        const cleaned = String(url || '').replace(/\\\//g, '/').replace(/\\u0026/gi, '&').trim();
        if (!/^https?:\/\/[^\s"'<>]+\.m3u8(?:\?[^\s"'<>]*)?$/i.test(cleaned) || seen.has(cleaned)) return;
        seen.add(cleaned);
        out.push({ id, name, url: cleaned });
    };
    const combined = unpack(html) + '\n' + String(html || '');
    const direct = /(https?:\\?\/\\?\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?)/gi;
    let match;
    while ((match = direct.exec(combined)) !== null) {
        const url = match[1].replace(/\\\//g, '/');
        if (/playlist\.m3u8/i.test(url)) add('auto', '自动 (Master HLS)', url);
        else if (/1080p|1920x1080/i.test(url)) add('1080p', '1080p 高清', url);
        else if (/720p|1280x720/i.test(url)) add('720p', '720p 清晰', url);
        else if (/480p|842x480|854x480/i.test(url)) add('480p', '480p 流畅', url);
        else if (/360p|640x360/i.test(url)) add('360p', '360p 极速', url);
        else add('stream-' + (out.length + 1), '默认线路', url);
    }
    const uuids = [];
    const seenUuids = new Set();
    const take = value => {
        const lower = String(value || '').toLowerCase();
        if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(lower) && !seenUuids.has(lower)) {
            seenUuids.add(lower);
            uuids.push(lower);
        }
    };
    for (const pattern of [
        /surrit\.com[\\/]+([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi,
        /fourhoi\.com[\\/]+([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi,
        /\b([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/gi,
    ]) {
        while ((match = pattern.exec(combined)) !== null) take(match[1]);
    }
    if (uuids.length) {
        const uuid = uuids[0];
        add('auto', '自动 (Master HLS)', 'https://surrit.com/' + uuid + '/playlist.m3u8');
        add('1080p', '1080p 高清', 'https://surrit.com/' + uuid + '/1080p/video.m3u8');
        add('720p', '720p 清晰', 'https://surrit.com/' + uuid + '/720p/video.m3u8');
        add('480p', '480p 流畅', 'https://surrit.com/' + uuid + '/480p/video.m3u8');
        add('360p', '360p 极速', 'https://surrit.com/' + uuid + '/360p/video.m3u8');
    }
    return out;
}

function videoPage(code, refresh) {
    return config.baseUrl + '/' + encodeURIComponent(code);
}

// The HLS host (surrit.com) sits behind its own Cloudflare firewall rule, so an address that the page names may
// still answer 403 to this network. A playlist reads back as `#EXTM3U`; anything else means the player would fail.
// Only a working address is remembered: a refusal is retried next time, since the block can lift.
function streamUsable(url) {
    const key = 'stream:' + md5(url).slice(0, 24);
    if (saved.get(key) === 'ok') return true;
    // 两套 header 依次尝试：带完整来源头（surrit 校验 Referer），和精简头（部分代理环境下 Origin 会触发 403）。
    const headersList = [
        { 'User-Agent': userAgent(), Accept: '*/*', Referer: config.origin + '/', Origin: config.origin },
        { 'User-Agent': userAgent(), Accept: '*/*', Referer: config.origin + '/' },
        { 'User-Agent': userAgent(), Accept: '*/*' },
    ];
    for (const headers of headersList) {
        try {
            const response = globalThis.req(url, { headers, timeout: 15000 });
            const code = response ? response.code : 0;
            const body = response && typeof response.content === 'string' ? response.content : '';
            const usable = code >= 200 && code < 300 && /#EXTM3U/i.test(body);
            if (usable) { saved.set(key, 'ok'); return true; }
        } catch { /* 换下一套 header */ }
    }
    return false;
}

// 流媒体探测失败时也不轻易判死：surrit 的 403 会随出口 IP 变化，本网络不通不等于用户网络不通。
// 保存一个「待定」标记，让播放器仍返回地址，由 App 的实际网络去最终判定。
function streamMaybe(url) {
    const key = 'stream:' + md5(url).slice(0, 24);
    return saved.get(key) === 'ok' || streamUsable(url);
}

export default {
    init(ext) {
        settings = parseExt(ext);
        config = siteConfig();
    },

    home() {
        const first = listing('new', 1);
        return JSON.stringify({
            class: CATEGORIES.map(entry => ({ type_id: entry.type_id, type_name: entry.type_name })),
            list: first.list,
        });
    },

    homeVod() {
        return JSON.stringify({ list: listing('new', 1).list });
    },

    category(tid, pg) {
        const pageNumber = Math.max(1, Number(pg) || 1);
        return JSON.stringify(listing(String(tid || 'new'), pageNumber));
    },

    search(keyword, quick, pg) {
        const query = String(keyword || '').trim();
        if (!query) return JSON.stringify({ list: [] });
        const pageNumber = Math.max(1, Number(pg) || 1);
        return JSON.stringify(listing('new', pageNumber, query));
    },

    detail(id) {
        const code = String(id || '').trim().toLowerCase();
        if (!/^[a-zA-Z0-9_-]{3,120}$/.test(code)) throw new Error('内容不存在');
        let html = fetchHtml(videoPage(code, false), { notFoundAsEmpty: true });
        if (!html && /^\/dm\d+\//i.test(config.basePath)) {
            html = fetchHtml(config.origin + '/' + config.lang + '/' + encodeURIComponent(code));
        } else if (!html) {
            throw new Error('请求的内容不存在');
        }
        const $ = parseHTML(html);
        const title = clean($('h1').first().text() || $("meta[property='og:title']").attr('content')).replace(/\s*[-|]\s*MissAV.*$/i, '').trim();
        const result = { vod_id: code, vod_name: (title || code.toUpperCase()).slice(0, 240), vod_year: '', vod_area: '', vod_actor: '', vod_director: '' };
        let poster = posterUrl(absolute($("meta[property='og:image']").attr('content'), config.origin + '/')) || posterUrl(absolute($('video[poster]').attr('poster'), config.origin + '/'));
        if (!poster) poster = COVER + '/' + code + '/cover.jpg';
        result.vod_pic = bigCover(poster);
        const summary = [];
        const description = clean($("meta[property='og:description']").attr('content') || $("meta[name='description']").attr('content'));
        if (description) summary.push(description);
        $('.text-secondary').each((i, element) => {
            const line = clean($(element).text());
            if (line && line.length <= 200 && /发行日期|番號|番号|女优|女優|演员|類型|类型|片商|標籤|标签|Release date|Code|Actress|Genre|Maker|Label/i.test(line)) summary.push(line);
        });
        if (summary.length) result.vod_content = summary.join('\n\n').slice(0, 65536);
        result.vod_play_from = '默认线路';
        result.vod_play_url = '正片$' + code;
        return JSON.stringify({ list: [result] });
    },

    play(flag, id) {
        const code = String(id || '').trim().toLowerCase();
        if (!/^[a-zA-Z0-9_-]{3,120}$/.test(code)) return JSON.stringify({ parse: 0, url: '' });
        const page = videoPage(code, true);
        let html = '';
        try { html = fetchHtml(page, { notFoundAsEmpty: true }); } catch { html = ''; }
        if (!html && /^\/dm\d+\//i.test(config.basePath)) {
            try { html = fetchHtml(config.origin + '/' + config.lang + '/' + encodeURIComponent(code)); } catch { html = ''; }
        }
        const found = html ? streams(html) : [];
        // 清晰度：默认取最高。settings.quality 可以指定 auto/1080p/720p/480p/360p。
        // 之前的写法只把「指定的那一档」排到最前，其余保持原顺序，而 surrit 的地址是按
        // 1080p→720p→480p→360p 顺序加进来的，只有 auto（master playlist）会排在第一个，
        // 结果默认播的往往是 master 而不是最高码率那一档。这里改成按清晰度显式排序。
        const rank = { '1080p': 5, '720p': 4, '480p': 3, '360p': 2, 'auto': 1 };
        const preferred = String(settings.quality || '1080p').toLowerCase();
        if (preferred === 'auto') {
            // 明确要 auto 时才用 master playlist；否则一律按最高清晰度挑。
            const master = found.find(item => item.id === 'auto');
            if (master) found.unshift(...found.splice(found.indexOf(master), 1));
        } else if (rank[preferred] !== undefined) {
            found.sort((a, b) => (rank[b.id] || 0) - (rank[a.id] || 0));
        }
        // 逐个试：本网络探测可用的地址优先返回。surrit 的 403 跟出口 IP 绑定，
        // 探测不通不代表用户 App 的网络也不通，所以仍把最高档地址作为直连播放项给出（parse:0），
        // 由 App 用自己的网络（直连或代理）去播放，header 带全以提高成功率。
        let first = null;
        for (const candidate of found) {
            if (!first) first = candidate;
            if (streamMaybe(candidate.url)) {
                return JSON.stringify({
                    parse: 0,
                    url: candidate.url,
                    header: JSON.stringify({ 'User-Agent': userAgent(), Referer: config.origin + '/', Origin: config.origin }),
                    playUrl: '',
                });
            }
        }
        // 探测都没过但有候选地址：仍然直连返回最高档，交给 App 网络判定（比 parse:1 浏览器兜底更快更稳）。
        if (first) {
            return JSON.stringify({
                parse: 0,
                url: first.url,
                header: JSON.stringify({ 'User-Agent': userAgent(), Referer: config.origin + '/', Origin: config.origin }),
                playUrl: '',
            });
        }
        // 页面里没有任何地址：把页面交给 App 内置浏览器，由它过 Cloudflare 后接管播放。
        return JSON.stringify({ parse: 1, url: page });
    },
};

function parseExt(ext) {
    try {
        const value = JSON.parse(String(ext || '{}'));
        return value && typeof value === 'object' ? value : {};
    } catch {
        return {};
    }
}
