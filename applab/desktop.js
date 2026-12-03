// متصفح حاسوب حقيقي: Google Chrome يشتغل على جهاز الأكشن نفسه (لينكس) على شاشة مستقلة 1366x768.
// الرصد عن طريق DevTools داخل المتصفح (بدون mitmproxy) فبصمة الاتصال تبقى بصمة كروم الأصلية.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws');

const L = process.env.LAB_DIR || '/tmp/lab';
const FLOWS = L + '/flows.jsonl';
const BIN = process.env.CHROME_BIN || 'google-chrome';
const PORT = 9333;
const DISPLAY = process.env.DESK_DISPLAY || ':98';

const STREAM_PATH = /\.(m3u8|mpd|f4m|ism\/manifest|isml?\/manifest)(\/|\?|$)/i;
const STREAM_CT = /mpegurl|dash\+xml|vnd\.ms-sstr/i;
const VIDEO_PATH = /\.(mp4|mkv|webm|flv|mov|m4v|mp3|m4a)(\?|$)/i;
const SEG_PATH = /\.(ts|m4s|cmfv|cmfa|aac)(\?|$)/i;

let proc = null, ws = null, mode = null, seq = 0, starting = Promise.resolve();
const waiting = new Map();
const reqs = new Map();

function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error('المتصفح مو متصل'));
    const id = ++seq;
    const t = setTimeout(() => { waiting.delete(id); reject(new Error('المتصفح ما رد: ' + method)); }, 15000);
    waiting.set(id, { resolve, reject, t });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}
const quiet = (p) => p.catch(() => {});

function classify(url, ct) {
  const p = url.split('?')[0];
  if (STREAM_PATH.test(url) || STREAM_CT.test(ct)) return 'stream';
  if (SEG_PATH.test(p) || /mp2t|iso\.segment/i.test(ct)) return 'segment';
  if (VIDEO_PATH.test(p) || /^(video|audio)\//i.test(ct)) return 'video';
  return 'other';
}
function write(r, kind) {
  const headers = {};
  for (const [k, v] of Object.entries({ ...r.headers, ...r.extra })) if (!k.startsWith(':')) headers[k.toLowerCase()] = v;
  const rec = { t: Math.floor(Date.now() / 1000), kind, method: r.method, status: r.status || 0, url: r.url, host: new URL(r.url).host, ct: r.ct || '', headers, from: 'desktop' };
  fs.appendFile(FLOWS, JSON.stringify(rec) + '\n', () => {});
}

async function setupSession(sid) {
  quiet(send('Network.enable', { maxTotalBufferSize: 30e6, maxResourceBufferSize: 3e6 }, sid));
  quiet(send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sid));
  quiet(send('Runtime.runIfWaitingForDebugger', {}, sid));
}

function onEvent(method, p, sid) {
  if (method === 'Target.attachedToTarget') { setupSession(p.sessionId); return; }
  if (!method.startsWith('Network.')) return;
  const key = sid + ':' + p.requestId;
  let r = reqs.get(key);
  if (!r) {
    r = { headers: {}, extra: {} };
    reqs.set(key, r);
    if (reqs.size > 4000) reqs.delete(reqs.keys().next().value);
  }
  if (method === 'Network.requestWillBeSent') {
    r.url = p.request.url; r.method = p.request.method; r.type = p.type;
    Object.assign(r.headers, p.request.headers);
  } else if (method === 'Network.requestWillBeSentExtraInfo') {
    Object.assign(r.extra, p.headers);
  } else if (method === 'Network.responseReceived') {
    if (!/^https?:/i.test(p.response.url)) return;
    r.url = p.response.url; r.method = r.method || 'GET'; r.type = p.type;
    r.status = p.response.status;
    r.ct = p.response.mimeType || '';
    r.kind = classify(r.url, r.ct);
    if (r.kind !== 'segment') write(r, r.kind);
  } else if (method === 'Network.loadingFinished') {
    // روابط بدون امتداد: نفحص بداية المحتوى
    if (r.kind === 'other' && /XHR|Fetch|Other/.test(r.type || '') && p.encodedDataLength < 2e6) {
      send('Network.getResponseBody', { requestId: p.requestId }, sid).then((b) => {
        const head = (b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body).slice(0, 400).trimStart();
        if (head.startsWith('#EXTM3U') || head.includes('<MPD')) write(r, 'stream');
      }).catch(() => {}).finally(() => reqs.delete(key));
    } else reqs.delete(key);
  }
}

function getJson(path) {
  return new Promise((resolve, reject) => {
    const q = http.get({ host: '127.0.0.1', port: PORT, path, timeout: 2000 }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    q.on('error', reject);
    q.on('timeout', () => q.destroy(new Error('timeout')));
  });
}

function stop() {
  return new Promise((resolve) => {
    if (ws) { ws.removeAllListeners(); ws.on('error', () => {}); ws.close(); ws = null; }
    reqs.clear(); mode = null;
    const p = proc; proc = null;
    if (!p || p.exitCode !== null || p.signalCode) return resolve();
    const t = setTimeout(() => p.kill('SIGKILL'), 5000);
    p.once('exit', () => { clearTimeout(t); setTimeout(resolve, 500); });
    p.kill('SIGTERM');
  });
}

function version() {
  try { return execFileSync(BIN, ['--version']).toString().match(/(\d+)\./)[1]; } catch (e) { return '140'; }
}

async function launch(ua, noSandbox) {
  const args = [
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${L}/chrome-desk`,
    '--no-first-run', '--no-default-browser-check', '--password-store=basic',
    '--window-position=0,0', '--window-size=1366,768', '--start-maximized',
    '--disable-quic', '--autoplay-policy=no-user-gesture-required',
    '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled', '--lang=ar',
  ];
  let proxy = '';
  try { proxy = fs.readFileSync(L + '/proxy.txt', 'utf8').trim(); } catch (e) {}
  if (/^[A-Za-z0-9._-]+:\d{1,5}$/.test(proxy)) args.push('--proxy-server=http://' + proxy);
  // "real" = هوية الجهاز الأصلية (لينكس). win / mac = تغيير الهوية فقط.
  const os = { win: 'Windows NT 10.0; Win64; x64', mac: 'Macintosh; Intel Mac OS X 10_15_7' }[ua];
  if (os) args.push(`--user-agent=Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version()}.0.0.0 Safari/537.36`);
  if (noSandbox) args.push('--no-sandbox');
  args.push('about:blank');
  const log = fs.openSync(L + '/chrome-desk.log', 'a');
  proc = spawn(BIN, args, { env: { ...process.env, DISPLAY }, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  let spawnErr = null;
  proc.on('error', (e) => { spawnErr = e; });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (spawnErr) throw new Error('كروم مو موجود على الجهاز: ' + spawnErr.message);
    if (proc.exitCode !== null) break;
    try {
      const v = await getJson('/json/version');
      await new Promise((resolve, reject) => {
        ws = new WebSocket(v.webSocketDebuggerUrl, { maxPayload: 64e6 });
        ws.once('open', resolve); ws.once('error', reject);
      });
      ws.on('error', () => {});
      ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        if (m.id) {
          const w = waiting.get(m.id); if (!w) return;
          waiting.delete(m.id); clearTimeout(w.t);
          if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result);
        } else { try { onEvent(m.method, m.params, m.sessionId); } catch (e) {} }
      });
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      return;
    } catch (e) { if (i === 39) throw e; }
  }
  throw new Error('كروم الحاسوب ما اشتغل (شوف chrome-desk.log)');
}

async function openNow(url, ua) {
  const want = ['win', 'mac'].includes(ua) ? ua : 'real';
  if (!ws || ws.readyState !== WebSocket.OPEN || mode !== want) {
    await stop();
    try { await launch(want, false); }
    catch (e) { await stop(); await launch(want, true); }
    mode = want;
  }
  await send('Target.createTarget', { url });
  return want;
}
// طلب واحد في كل مرة عشان ما يتشغل كرومين
function open(url, ua) {
  const run = starting.then(() => openNow(url, ua));
  starting = run.catch(() => {});
  return run;
}

module.exports = { open, stop };
