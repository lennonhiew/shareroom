// ShareRoom Phone Bridge
// Runs UxPlay (open-source AirPlay receiver) so an iPhone can "Screen Mirror" to this PC,
// then hands the phone's H.264 video and PCM sound to the ShareRoom page over a local WebSocket.
// The page decodes it with the graphics card (WebCodecs) and shares it like a screen.
'use strict';
const http = require('http');
const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const VERSION = '2.0.0';
const WS_PORT = 52170, VIDEO_PORT = 52171, AUDIO_PORT = 52172, AIRPLAY_PORT = 52180;
// only these pages may read the phone stream (any other website gets refused)
const ALLOWED = [/^https:\/\/lennonhiew\.github\.io$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];

const isExe = !!process.execPath.match(/PhoneBridge\.exe$/i) && !process.argv[1]?.endsWith('.js');
const HOME = isExe ? path.dirname(process.execPath) : __dirname;
const UXDIR = path.join(HOME, 'uxplay');
const LOG = path.join(HOME, 'bridge.log');
const NAME = `ShareRoom (${os.hostname().split('.')[0]})`.slice(0, 60);

function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(' ')}\n`;
  try { if (fs.existsSync(LOG) && fs.statSync(LOG).size > 2e6) fs.renameSync(LOG, LOG + '.old'); fs.appendFileSync(LOG, line); } catch {}
  if (process.stdout.isTTY) process.stdout.write(line);
}

// ---------- start hidden: the visible launch re-runs itself without a console window ----------
if (isExe && !process.argv.includes('--child')) {
  registerProtocol();
  const c = spawn(process.execPath, ['--child', ...process.argv.slice(2)], { detached: true, stdio: 'ignore', windowsHide: true });
  c.unref();
  setTimeout(() => process.exit(0), 300);
  return;
}
// shareroom-bridge:// links on the ShareRoom page open this app
function registerProtocol() {
  const cmd = `"${process.execPath}" "%1"`;
  const k = 'HKCU\\Software\\Classes\\shareroom-bridge';
  const run = args => new Promise(r => execFile('reg', args, { windowsHide: true }, () => r()));
  return run(['add', k, '/ve', '/d', 'URL:ShareRoom Phone Bridge', '/f'])
    .then(() => run(['add', k, '/v', 'URL Protocol', '/d', '', '/f']))
    .then(() => run(['add', k + '\\shell\\open\\command', '/ve', '/d', cmd, '/f']));
}

// ---------- state shared with the page ----------
const clients = new Set();
const state = { v: VERSION, name: NAME, phone: null, live: false, width: 0, height: 0, error: '' };
function status(patch) { Object.assign(state, patch); broadcastText(JSON.stringify({ t: 'status', ...state })); }

// ---------- UxPlay ----------
let ux = null, restarts = 0, quitting = false;
// iPhones send a keyframe only when mirroring starts, so a viewer that misses anything could never recover.
// UxPlay therefore decodes the phone's video on the graphics card and re-encodes it with a keyframe every
// 60 frames. NVIDIA cards use NVENC; other cards use the Windows (Media Foundation) encoder.
const ENCODERS = [
  'nvd3d11h264enc preset=p4 tune=ultra-low-latency rc-mode=vbr bitrate=24000 max-bitrate=40000 gop-size=60 bframes=0 zerolatency=true',
  'mfh264enc bitrate=24000 gop-size=60 low-latency=true ! h264parse',
];
let enc = 0, startedAt = 0, sawEncoderError = false;
function startUxPlay() {
  const exe = path.join(UXDIR, 'uxplay.exe');
  if (!fs.existsSync(exe)) { status({ error: 'uxplay.exe is missing next to the bridge' }); log('missing', exe); return; }
  const args = [
    '-n', NAME, '-nh',
    '-p', String(AIRPLAY_PORT),
    // the phone scales its picture to this; height decides, width follows the phone's shape
    '-s', '1920x1920@60', '-fps', '60',
    '-vp', 'h264parse', '-vd', 'd3d11h264dec', '-vc', 'identity',
    '-vs', `${ENCODERS[enc]} ! rtph264pay config-interval=-1 mtu=60000 ! udpsink host=127.0.0.1 port=${VIDEO_PORT} async=false`,
    '-artp', `pt=96 ! udpsink host=127.0.0.1 port=${AUDIO_PORT} sync=false async=false`,
    '-al', '0.05',
    '-nohold', '-reset', '0', '-d',
  ];
  const env = { ...process.env, PATH: `${UXDIR};${process.env.PATH}`, GST_PLUGIN_PATH: path.join(UXDIR, 'gstreamer-1.0'),
    GST_PLUGIN_SYSTEM_PATH: path.join(UXDIR, 'gstreamer-1.0'), GST_REGISTRY: path.join(HOME, 'gst-registry.bin'), UXPLAY_NO_VIDEOSCALE: '1' };
  log('starting uxplay', args.join(' '));
  startedAt = Date.now(); sawEncoderError = false;
  ux = spawn(exe, args, { cwd: UXDIR, env, windowsHide: true });
  let buf = '';
  const onOut = d => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
  };
  ux.stdout.on('data', onOut); ux.stderr.on('data', onOut);
  ux.on('exit', code => {
    log('uxplay exited', code); ux = null;
    status({ live: false, phone: null });
    if (quitting) return;
    // this PC's graphics card can't run that encoder: try the next one
    if (sawEncoderError && Date.now() - startedAt < 15000 && enc < ENCODERS.length - 1) { enc++; log('switching encoder to', ENCODERS[enc].split(' ')[0]); }
    if (++restarts > 20) { status({ error: 'The AirPlay receiver keeps stopping. Check bridge.log.' }); return; }
    setTimeout(startUxPlay, Math.min(10000, 1000 * restarts));
  });
}
function onLine(l) {
  if (!l) return;
  if (!/^(raop_rtp|rtp|ntp|httpd|audio_renderer_render|video_renderer_render|mirror.*packet)/i.test(l)) log('ux:', l.slice(0, 300));
  if (/no element|could not link|gst_parse_launch error|failed to (open|initialize)|not-negotiated/i.test(l)) sawEncoderError = true;
  let m;
  if ((m = l.match(/connection request from (.+?) \((.+?)\) with deviceID/))) { status({ phone: m[1], error: '' }); restarts = 0; }
  if ((m = l.match(/geometry is \(w,h\)=\((\d+),(\d+)\) \(source\); \(x,y\)=\((\d+),(\d+)\); \(w,h\)=\((\d+),(\d+)\)/))) {
    status({ live: true, width: +m[5], height: +m[6], src: { w: +m[1], h: +m[2], x: +m[3], y: +m[4] } });
    video.reset();
  }
  if (/Open connections: 0|lost connection with client|RTP_Shutdown|video_reset: type = NoHold/.test(l)) {
    if (/Open connections: 0|lost connection/.test(l)) status({ live: false, phone: null }); else status({ live: false });
    video.reset();
  }
}

// ---------- RTP: H.264 video -> whole frames (Annex-B) ----------
const SC = Buffer.from([0, 0, 0, 1]);
const video = {
  nals: [], ts: null, fu: null, lastSeq: -1, broken: false,
  gop: [], // frames since the last keyframe (at most ~1 s), so a page that opens now shows the phone at once
  reset() { this.nals = []; this.fu = null; this.ts = null; this.gop = []; this.broken = false; },
  push(pkt) {
    if (pkt.length < 13 || (pkt[0] >> 6) !== 2) return;
    const cc = pkt[0] & 15, hasExt = pkt[0] & 16, pad = pkt[0] & 32, marker = pkt[1] & 128;
    const seq = pkt.readUInt16BE(2), ts = pkt.readUInt32BE(4);
    let off = 12 + cc * 4, end = pkt.length;
    if (hasExt) off += 4 + pkt.readUInt16BE(off + 2) * 4;
    if (pad) end -= pkt[end - 1];
    if (off >= end) return;
    if (this.lastSeq >= 0 && seq !== ((this.lastSeq + 1) & 0xffff)) { this.broken = true; this.fu = null; log('video packet loss', this.lastSeq, '->', seq); }
    this.lastSeq = seq;
    if (this.ts !== null && ts !== this.ts && this.nals.length) this.flush();
    this.ts = ts;
    const p = pkt.subarray(off, end), type = p[0] & 31;
    if (type >= 1 && type <= 23) this.nals.push(Buffer.from(p));
    else if (type === 24) { // STAP-A
      for (let i = 1; i + 2 <= p.length;) { const n = p.readUInt16BE(i); i += 2; if (i + n > p.length) break; this.nals.push(Buffer.from(p.subarray(i, i + n))); i += n; }
    } else if (type === 28 && p.length > 2) { // FU-A
      const s = p[1] & 128, e = p[1] & 64;
      if (s) this.fu = [Buffer.from([(p[0] & 0xe0) | (p[1] & 31)]), Buffer.from(p.subarray(2))];
      else if (this.fu) this.fu.push(Buffer.from(p.subarray(2)));
      if (e && this.fu) { this.nals.push(Buffer.concat(this.fu)); this.fu = null; }
    }
    if (marker) this.flush();
  },
  flush() {
    const nals = this.nals; this.nals = [];
    if (!nals.length) return;
    const key = nals.some(n => (n[0] & 31) === 5);
    if (this.broken && !key) return; // wait for a clean keyframe after a loss
    if (key) this.broken = false;
    const parts = [];
    for (const n of nals) parts.push(SC, n);
    const frame = Buffer.concat([Buffer.from([1, key ? 1 : 0, 0, 0, 0, 0]), ...parts]);
    frame.writeUInt32BE(this.ts >>> 0, 2);
    if (key) this.gop = [];
    if (this.gop.length < 600) this.gop.push(frame);
    broadcastBin(frame);
  },
};
const vsock = dgram.createSocket('udp4');
vsock.on('message', m => { try { video.push(m); } catch (e) { log('video err', e.message); } });
vsock.bind(VIDEO_PORT, '127.0.0.1', () => { try { vsock.setRecvBufferSize(16 * 1024 * 1024); } catch {} });

// ---------- RTP: L16 audio (44.1 kHz stereo, big-endian) passed straight through ----------
const asock = dgram.createSocket('udp4');
asock.on('message', pkt => {
  if (pkt.length < 13 || !clients.size) return;
  const cc = pkt[0] & 15; let off = 12 + cc * 4;
  if (pkt[0] & 16) off += 4 + pkt.readUInt16BE(off + 2) * 4;
  const head = Buffer.from([2, 0, 0, 0, 0, 0]); head.writeUInt32BE(pkt.readUInt32BE(4), 2);
  broadcastBin(Buffer.concat([head, pkt.subarray(off)]));
});
asock.bind(AUDIO_PORT, '127.0.0.1');

// ---------- tiny WebSocket server (no dependencies) ----------
function wsFrame(op, payload) {
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255]) : Buffer.alloc(10);
  if (n >= 65536) { head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, payload]);
}
function send(sock, op, payload) {
  // a page that falls behind skips video until the next keyframe (about a second) instead of building a delay;
  // sound keeps flowing
  if (op === 2 && payload[0] === 1) {
    if (sock.writableLength > 4e6) { sock._lag = true; return; }
    if (sock._lag) { if (payload[1] !== 1) return; sock._lag = false; }
  }
  sock.write(wsFrame(op, payload));
}
function replay(sock) {
  if (!video.gop.length) return;
  sock.write(wsFrame(1, Buffer.from(JSON.stringify({ t: 'gop', n: video.gop.length }))));
  for (const f of video.gop) sock.write(wsFrame(2, f));
}
function broadcastBin(buf) { for (const s of clients) send(s, 2, buf); }
function broadcastText(str) { const b = Buffer.from(str); for (const s of clients) send(s, 1, b); }

const server = http.createServer((req, res) => {
  const origin = req.headers.origin || '';
  if (origin && ALLOWED.some(r => r.test(origin))) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Access-Control-Allow-Private-Network', 'true'); }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ app: 'ShareRoom Phone Bridge', ...state }));
});
server.on('upgrade', (req, sock) => {
  const origin = req.headers.origin || '';
  if (!ALLOWED.some(r => r.test(origin))) { log('refused page', origin); sock.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  sock.setNoDelay(true);
  clients.add(sock);
  log('page connected', origin, clients.size);
  send(sock, 1, Buffer.from(JSON.stringify({ t: 'status', ...state })));
  replay(sock);
  let inbuf = Buffer.alloc(0);
  sock.on('data', d => {
    inbuf = Buffer.concat([inbuf, d]);
    while (inbuf.length >= 2) {
      const op = inbuf[0] & 15, masked = inbuf[1] & 128; let n = inbuf[1] & 127, o = 2;
      if (n === 126) { if (inbuf.length < 4) return; n = inbuf.readUInt16BE(2); o = 4; }
      else if (n === 127) { if (inbuf.length < 10) return; n = Number(inbuf.readBigUInt64BE(2)); o = 10; }
      if (inbuf.length < o + (masked ? 4 : 0) + n) return;
      const mask = masked ? inbuf.subarray(o, o + 4) : null; o += masked ? 4 : 0;
      const data = Buffer.from(inbuf.subarray(o, o + n)); inbuf = inbuf.subarray(o + n);
      if (mask) for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      if (op === 8) { sock.end(wsFrame(8, Buffer.alloc(0))); return; }
      if (op === 9) { sock.write(wsFrame(10, data)); continue; }
      if (op === 1) onCommand(data.toString());
    }
  });
  const bye = () => { if (clients.delete(sock)) log('page left', clients.size); };
  sock.on('close', bye); sock.on('error', bye);
});
function onCommand(s) {
  let m; try { m = JSON.parse(s); } catch { return; }
  if (m.cmd === 'quit') shutdown();
}
server.on('error', e => {
  if (e.code === 'EADDRINUSE') { log('already running'); process.exit(0); }
  log('server error', e.message);
});
server.listen(WS_PORT, '127.0.0.1', () => { log(`Phone Bridge ${VERSION} ready on ${WS_PORT} as "${NAME}"`); startUxPlay(); });

function shutdown() {
  quitting = true; log('quitting');
  try { ux?.kill(); } catch {}
  for (const s of clients) try { s.end(wsFrame(8, Buffer.alloc(0))); } catch {}
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('uncaughtException', e => log('crash', e.stack || e.message));
