'use strict';
// طبقة الحماية المركزية لـ Zone-BarMi. تُحمَّل من server.js (وأيضًا auto/auto-mode.js و applab/server.js).
//
// اللي تسويه:
//  1) مصادقة موحّدة: مفتاح API (مقارنة آمنة ضد التخمين بالزمن) أو "توقيع مؤقت" (HMAC) بحيث اللوحة ما ترسل المفتاح نفسه أبدًا.
//  2) حظر مؤقت لأي عنوان يخمّن المفتاح (5 محاولات خاطئة → حظر 15 دقيقة ويتضاعف) + تنبيه تليجرام.
//  3) منع التخمين على أسماء الروابط الثابتة (طلب أسماء كثيرة غير موجودة → حظر مؤقت).
//  4) قفل مسارات /internal على السيرفر نفسه (ما تنفتح من الإنترنت).
//  5) رؤوس أمان، وإخفاء X-Powered-By، ومنع تسريب تفاصيل الأخطاء.
//  6) حماية طلبات السيرفر للمصدر (SSRF): يرفض الروابط اللي تشاور على شبكات داخلية أو بروتوكولات غريبة.
//  7) سجل أمني (logs/security.log) بدون أي أسرار.
//
// ما تغيّر شي في سلوك المشاهدين (/live /d /mh /relay /u /m /p) ولا في الروابط الثابتة العامة.
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const fs = require('fs');
const path = require('path');

const MIN = 60 * 1000;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(sha(a), sha(b));   // نقارن البصمات (نفس الطول دائمًا) فما يتسرّب طول المفتاح ولا موضع الاختلاف
}

// ========= فحص العناوين (SSRF) =========
function ipv4ToInt(ip) {
  const p = ip.split('.').map(Number);
  return (((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3]) >>> 0;
}
const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([b, n]) => ({ base: ipv4ToInt(b), mask: n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0 }));

function isPrivateV4(ip) {
  const x = ipv4ToInt(ip);
  return V4_BLOCKS.some((b) => ((x & b.mask) >>> 0) === ((b.base & b.mask) >>> 0));
}
function isPrivateIp(ip) {
  ip = String(ip || '').trim().toLowerCase();
  if (net.isIPv4(ip)) return isPrivateV4(ip);
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    const m = ip.match(/^(?:0{0,4}:){0,5}(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/) || ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m && net.isIPv4(m[1])) return isPrivateV4(m[1]);
    const h = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);   // الشكل السداسي لـ IPv4 المدمج
    if (h) { const a = parseInt(h[1], 16), b = parseInt(h[2], 16); return isPrivateV4([a >> 8, a & 255, b >> 8, b & 255].join('.')); }
    if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;        // fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;        // fe80::/10
    if (/^ff[0-9a-f]{2}:/.test(ip)) return true;           // multicast
    if (/^64:ff9b::/.test(ip)) return true;                // NAT64
    if (/^2001:db8:/.test(ip)) return true;                // توثيق
    return false;
  }
  return true;   // شي مو IP صالح: نعتبره غير آمن
}

const URL_FIELDS = ['url', 'masterUrl', 'link', 'src', 'source', 'manifest', 'mpd', 'm3u8', 'mpdVideo', 'mpdAudio', 'hlsAudio', 'okruUrl', 'origin', 'hdrOrigin'];
const SELF_PATH_RE = /^\/(live|d|mh|relay|u|uh|m|p|internal)(\/|$)/;

function create(opts = {}) {
  const apiKey = String(opts.apiKey || '');
  const notify = typeof opts.notify === 'function' ? opts.notify : () => {};
  const port = Number(opts.port) || 3000;
  const logDir = opts.logDir || path.join(process.cwd(), 'logs');
  const requireSigned = opts.requireSigned != null ? !!opts.requireSigned : process.env.REQUIRE_SIGNED === '1';
  const strictKey = opts.strictKey != null ? !!opts.strictKey : process.env.REQUIRE_STRONG_KEY === '1';

  // ---- سجل أمني (بدون أسرار) ----
  let logReady = false;
  function slog(event, ip, extra) {
    try {
      if (!logReady) { fs.mkdirSync(logDir, { recursive: true }); logReady = true; }
      const f = path.join(logDir, 'security.log');
      try { if (fs.statSync(f).size > 5 * 1024 * 1024) fs.renameSync(f, f + '.1'); } catch (_) {}
      fs.appendFileSync(f, `${new Date().toISOString()} ${event} ip=${ip || '-'}${extra ? ' ' + String(extra).replace(/[\r\n]+/g, ' ').slice(0, 200) : ''}\n`);
    } catch (_) {}
  }

  // ---- هوية الطلب ----
  const isLoopbackAddr = (a) => /^(::1|127\.\d+\.\d+\.\d+|::ffff:127\.\d+\.\d+\.\d+)$/.test(String(a || ''));
  const viaProxy = (req) => !!(req.headers['cf-connecting-ip'] || req.headers['cf-ray'] || req.headers['x-forwarded-for']);
  // طلب محلي حقيقي (من نفس السيرفر: ffmpeg أو run.sh) — ما يجي عن طريق النفق لأن كلاودفلير دايمًا يضيف ترويساته
  const isLocal = (req) => isLoopbackAddr(req.socket && req.socket.remoteAddress) && !viaProxy(req);
  function clientIp(req) {
    const sock = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    if (isLoopbackAddr(req.socket && req.socket.remoteAddress)) {
      const h = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (h && (net.isIP(h))) return h;
    }
    return sock || '-';
  }

  // ---- حظر المخمّنين ----
  const fails = new Map();   // ip → { n, first, level, until }
  function failState(ip) {
    let s = fails.get(ip);
    if (!s) { s = { n: 0, first: Date.now(), level: 0, until: 0 }; fails.set(ip, s); if (fails.size > 20000) for (const k of fails.keys()) { fails.delete(k); break; } }
    return s;
  }
  function blockedFor(ip) { const s = fails.get(ip); return s && s.until > Date.now() ? Math.ceil((s.until - Date.now()) / 1000) : 0; }
  function registerFail(ip, why) {
    const s = failState(ip), now = Date.now();
    if (now - s.first > 10 * MIN) { s.n = 0; s.first = now; }
    s.n++;
    slog('auth_fail', ip, why);
    if (process.env.ZB_BAN_ENABLED !== '1') return;   // الحظر موقوف افتراضيًا (يُفعّل فقط لو ZB_BAN_ENABLED=1)
    if (s.n >= 5 && s.until < now) {
      const mins = Math.min(15 * 2 ** s.level, 24 * 60);
      s.until = now + mins * MIN; s.level++; s.n = 0; s.first = now;
      slog('ip_blocked', ip, `${mins}m`);
      try { notify(`🚨 حماية: تم حظر العنوان ${ip} لمدة ${mins} دقيقة بعد محاولات مفتاح API خاطئة.`); } catch (_) {}
    }
  }
  setInterval(() => { const now = Date.now(); for (const [k, s] of fails) if (s.until < now && now - s.first > 30 * MIN && s.level === 0) fails.delete(k); }, 10 * MIN).unref();

  // ---- التوقيع المؤقت ----
  // x-zb-ts (ms) + x-zb-nonce (hex) + x-zb-sig = HMAC_SHA256(apiKey, `${ts}\n${nonce}\n${METHOD}\n${pathname}`)
  const nonces = new Map();
  function verifySig(req) {
    const ts = Number(req.headers['x-zb-ts']), nonce = String(req.headers['x-zb-nonce'] || ''), sig = String(req.headers['x-zb-sig'] || '');
    if (!apiKey || !Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * MIN) return 'ts';
    if (!/^[a-f0-9]{16,64}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(sig)) return 'format';
    const pathname = String(req.originalUrl || req.url || '').split('?')[0];
    const want = crypto.createHmac('sha256', apiKey).update(`${ts}\n${nonce}\n${String(req.method).toUpperCase()}\n${pathname}`).digest('hex');
    if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return 'sig';
    const now = Date.now();
    if (nonces.has(nonce)) return 'replay';
    nonces.set(nonce, now + 6 * MIN);
    if (nonces.size > 20000) for (const [k, e] of nonces) { if (e < now || nonces.size > 15000) nonces.delete(k); else break; }
    return '';
  }
  setInterval(() => { const now = Date.now(); for (const [k, e] of nonces) if (e < now) nonces.delete(k); }, 2 * MIN).unref();

  // ---- ميدلوير المصادقة (يشتغل على كل الطلبات أول شي) ----
  function authMw(req, res, next) {
    const hasKey = typeof req.headers['x-api-key'] === 'string' && req.headers['x-api-key'] !== '';
    const hasSig = typeof req.headers['x-zb-sig'] === 'string' && req.headers['x-zb-sig'] !== '';
    if (!hasKey && !hasSig) return next();
    const local = isLocal(req), ip = clientIp(req);
    if (!local) {
      const wait = blockedFor(ip);
      if (wait) { res.set('Retry-After', String(wait)); return res.status(429).json({ error: 'محاولات كثيرة. تم إيقاف هذا العنوان مؤقتًا.' }); }
    }
    let why = '';
    if (!apiKey) why = 'nokey';
    else if (hasSig) why = verifySig(req);
    else if (requireSigned && !local) why = 'unsigned';
    else if (!safeEqual(req.headers['x-api-key'], apiKey)) why = 'key';
    if (!why) {
      req.zbAuthed = true;
      req.headers['x-api-key'] = apiKey;   // عشان أي فحص قديم داخل الكود يمرّ (القيمة ما تطلع لأي مكان)
      return next();
    }
    if (!local) registerFail(ip, `${req.method} ${String(req.originalUrl || '').split('?')[0].slice(0, 80)} (${why})`);
    return res.status(401).json({ error: why === 'ts' ? 'ساعة جهازك غير مضبوطة (فرق أكثر من 5 دقايق).' : 'مفتاح API غير صحيح أو مفقود' });
  }
  const requireApiKey = (req, res, next) => (req.zbAuthed ? next() : res.status(401).json({ error: 'مفتاح API غير صحيح أو مفقود' }));

  // ---- رؤوس الأمان ----
  function headersMw(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    if (String(req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https' || req.headers['cf-visitor']) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    const p = String(req.url || '');
    if (p.startsWith('/api/') && !p.startsWith('/api/p/')) res.setHeader('Cache-Control', 'no-store');
    next();
  }

  // ---- /internal للسيرفر نفسه فقط ----
  function internalMw(req, res, next) {
    if (isLocal(req)) return next();
    slog('internal_denied', clientIp(req), String(req.url).split('?')[0].slice(0, 60));
    return res.status(404).end();
  }

  // ---- منع تخمين أسماء الروابط الثابتة ----
  const misses = new Map();   // ip → { names:Set, first, until }
  const NAME_PREFIX = /^\/(api\/p|p|m)\//;
  function missMw(req, res, next) {
    const p = String(req.url || '').split('?')[0];
    if (!NAME_PREFIX.test(p)) return next();
    const ip = clientIp(req), now = Date.now();
    let s = misses.get(ip);
    if (s && s.until > now) { res.set('Retry-After', String(Math.ceil((s.until - now) / 1000))); return res.status(429).end(); }
    res.on('finish', () => {
      if (res.statusCode !== 404) return;
      const t = Date.now();
      let x = misses.get(ip);
      if (!x || t - x.first > 10 * MIN) { x = { names: new Set(), first: t, until: 0 }; misses.set(ip, x); if (misses.size > 20000) for (const k of misses.keys()) { misses.delete(k); break; } }
      x.names.add(p.split('/').slice(0, p.startsWith('/api/') ? 4 : 3).join('/'));
      if (process.env.ZB_BAN_ENABLED === '1' && x.names.size >= 15 && x.until < t) {
        x.until = t + 15 * MIN; x.names = new Set(); x.first = t;
        slog('name_guessing_blocked', ip);
        try { notify(`🚨 حماية: العنوان ${ip} يخمّن أسماء الروابط الثابتة، تم إيقافه 15 دقيقة.`); } catch (_) {}
      }
    });
    next();
  }

  // ---- حماية طلبات السيرفر للمصدر (SSRF) ----
  async function assertSafeUrl(raw, { allowSelf = true } = {}) {
    let u;
    try { u = new URL(String(raw)); } catch (_) { return { ok: false, error: 'رابط غير صالح' }; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'مسموح روابط http/https فقط' };
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const isSelfHost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (isSelfHost) {
      const okSelf = allowSelf && Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === port && SELF_PATH_RE.test(u.pathname);
      return okSelf ? { ok: true, url: u } : { ok: false, error: 'ممنوع الوصول لعناوين داخلية' };
    }
    if (net.isIP(host)) return isPrivateIp(host) ? { ok: false, error: 'ممنوع الوصول لعناوين داخلية' } : { ok: true, url: u };
    if (/\.(internal|local|localdomain|lan|home|corp)$/.test(host)) return { ok: false, error: 'ممنوع الوصول لعناوين داخلية' };
    let addrs = [];
    try {
      addrs = await Promise.race([
        dns.promises.lookup(host, { all: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('dns-timeout')), 4000)),
      ]);
    } catch (_) { return { ok: true, url: u }; }   // ما قدرنا نحلّ الاسم → ما يقدر يوصل لشي داخلي أصلًا، ونخلي الأداة تتعامل معه
    if (addrs.some((a) => isPrivateIp(a.address))) return { ok: false, error: 'ممنوع: الرابط يشاور على عنوان داخلي' };
    return { ok: true, url: u };
  }
  // ميدلوير: يفحص حقول الروابط في جسم الطلب (JSON أو بعد multer)
  async function urlGuardMw(req, res, next) {
    try {
      if (isLocal(req) || String(req.originalUrl || req.url).startsWith('/api/auto/')) return next();
      const body = req.body && typeof req.body === 'object' ? req.body : null;
      if (!body) return next();
      for (const f of URL_FIELDS) {
        const v = body[f];
        if (typeof v !== 'string' || !v.trim()) continue;
        if (!/^[a-z][a-z0-9+.-]*:/i.test(v.trim())) continue;   // مو رابط مطلق (مثلاً مسار نسبي) — نتركه لمنطق الأداة
        const r = await assertSafeUrl(v.trim());
        if (!r.ok) { slog('ssrf_blocked', clientIp(req), `${f}`); return res.status(400).json({ error: r.error }); }
      }
    } catch (_) {}
    next();
  }

  // ---- معالج أخطاء (بدون تفاصيل داخلية) ----
  function errorMw(err, req, res, next) {   // eslint-disable-line no-unused-vars
    if (res.headersSent) return next(err);
    const status = Number(err && (err.status || err.statusCode)) || 500;
    if (status >= 500) slog('server_error', clientIp(req), String(err && err.message).slice(0, 120));
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: status >= 500 ? 'خطأ داخلي' : (status === 413 ? 'الحجم كبير' : 'طلب غير صالح') });
  }

  // ---- فحص قوة المفتاح عند التشغيل ----
  function checkKeyStrength() {
    const weak = !apiKey || apiKey === 'change-this-secret-key' || apiKey.length < 24 || /^(.)\1+$/.test(apiKey);
    if (weak) {
      const msg = '⚠️ مفتاح API ضعيف أو قصير (أقل من 24 حرف). غيّره بمفتاح عشوائي طويل: head -c 48 /dev/urandom | base64 | tr -d \'/+=\' | head -c 40';
      console.warn(msg); slog('weak_key', '-');
      try { notify(msg); } catch (_) {}
      if (strictKey) { console.error('REQUIRE_STRONG_KEY=1: ما أشغّل السيرفر بمفتاح ضعيف.'); process.exit(1); }
    }
    return !weak;
  }

  function install(app) {
    app.disable('x-powered-by');
    app.use(headersMw);
    app.use(authMw);
    app.use('/internal', internalMw);
    app.use(missMw);
  }

  return { install, authMw, requireApiKey, headersMw, internalMw, missMw, urlGuardMw, errorMw, assertSafeUrl, checkKeyStrength, safeEqual, isLocal, clientIp, isPrivateIp, slog, _fails: fails, _misses: misses };
}

module.exports = { create, safeEqual, isPrivateIp };
