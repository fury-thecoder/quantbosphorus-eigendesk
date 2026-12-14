import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { WebSocketServer, WebSocket } from 'ws';
import { encode as msgpackEncode } from '@msgpack/msgpack';

/**
 * QuantBosphorus / EigenDesk — Unified Production Cloud & Local Backend Server
 *
 * Serves the Owari-inspired institutional web frontend (`web/public/index.html` + `web/dist/app.js`)
 * alongside every QuantBosphorus backend capability on a single HTTP + WebSocket port (Render-ready):
 *   1. Binary SBE (Template 10002 via worker_threads + SharedArrayBuffer) + @msgpack/msgpack WebSocket relay (/ws)
 *   2. Live upstream Binance Spot, Binance Futures (trades, mark/funding, liquidations, OI) & Deribit Options
 *   3. Geo-unrestricted market + web catalyst aggregator (`GET /api/market-intel?symbol=BTCUSDT`)
 *   4. Zero-dependency RFC-5321 implicit-TLS Gmail SMTP notifier (`POST /api/alerts/send-email`, `/api/alerts/config`, `/api/alerts/outbox`)
 *   5. Health & full backend module catalog endpoints (`GET /api/health`, `GET /api/backend-catalog`)
 *
 * Author: Utkan Salkım (2024502090) — Boğaziçi University MIS 233
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const DIST_DIR = path.join(__dirname, 'dist');

const PORT = Number(process.env.PORT || process.env.QUANT_RELAY_PORT || 3099);
const HOST = process.env.HOST || '0.0.0.0';
const PAIR = (process.env.QUANT_SYMBOL || 'btcusdt').toLowerCase();
const BINANCE_API_KEY = process.env.BINANCE_API_KEY || '';
const DISABLE_UPSTREAM_WS = process.env.QUANT_DISABLE_UPSTREAM_WS === '1';
const STARTED_AT = Date.now();

// ============================================================================
// 1. SharedArrayBuffer + Atomics Worker Thread for Zero-Jank SBE Encoding
// ============================================================================
const SAB_SIZE = 4096;
const sab = new SharedArrayBuffer(SAB_SIZE);
const ctrl = new Int32Array(sab, 0, 8);
const slabF64 = new Float64Array(sab, 32, 128);
const outU8 = new Uint8Array(sab, 32 + 128 * 8, 2048);

const encoderWorkerCode = `
  const { parentPort, workerData } = require('node:worker_threads');
  const ctrl = new Int32Array(workerData.sab, 0, 8);
  const inp = new Float64Array(workerData.sab, 32, 128);
  const outU8 = new Uint8Array(workerData.sab, 32 + 128 * 8, 2048);
  const outDv = new DataView(workerData.sab, 32 + 128 * 8, 2048);

  parentPort.on('message', (msg) => {
    if (!msg || msg.cmd !== 'ENCODE_DEPTH') return;
    const sym = msg.symbol || 'BTCUSDT';
    const numBids = Atomics.load(ctrl, 2);
    const numAsks = Atomics.load(ctrl, 3);
    const eventTimeMs = inp[0];
    const updateId = inp[1];
    const priceExp = -2;
    const qtyExp = -5;
    const pScale = 100;
    const qScale = 100000;

    const rootBlockLen = 18;
    const totalBytes = 8 + rootBlockLen + 4 + numBids * 16 + 4 + numAsks * 16 + 1 + sym.length;
    outDv.setUint16(0, rootBlockLen, true);
    outDv.setUint16(2, 10002, true);
    outDv.setUint16(4, 1, true);
    outDv.setUint16(6, 0, true);

    let ptr = 8;
    outDv.setBigInt64(ptr, BigInt(Math.round(eventTimeMs * 1000)), true); ptr += 8;
    outDv.setBigInt64(ptr, BigInt(Math.round(updateId)), true); ptr += 8;
    outDv.setInt8(ptr++, priceExp);
    outDv.setInt8(ptr++, qtyExp);

    outDv.setUint16(ptr, 16, true);
    outDv.setUint16(ptr + 2, numBids, true);
    ptr += 4;
    let r = 2;
    for (let i = 0; i < numBids; i++) {
      outDv.setBigInt64(ptr, BigInt(Math.round(inp[r++] * pScale)), true);
      outDv.setBigInt64(ptr + 8, BigInt(Math.round(inp[r++] * qScale)), true);
      ptr += 16;
    }

    outDv.setUint16(ptr, 16, true);
    outDv.setUint16(ptr + 2, numAsks, true);
    ptr += 4;
    for (let i = 0; i < numAsks; i++) {
      outDv.setBigInt64(ptr, BigInt(Math.round(inp[r++] * pScale)), true);
      outDv.setBigInt64(ptr + 8, BigInt(Math.round(inp[r++] * qScale)), true);
      ptr += 16;
    }

    outDv.setUint8(ptr++, sym.length);
    for (let i = 0; i < sym.length; i++) outU8[ptr++] = sym.charCodeAt(i) & 0x7f;

    Atomics.store(ctrl, 4, totalBytes);
    Atomics.store(ctrl, 0, 2);
    parentPort.postMessage({ done: true, bytes: totalBytes });
  });
`;

const encoderWorker = new Worker(encoderWorkerCode, { eval: true, workerData: { sab } });

// ============================================================================
// 2. Zero-Dependency Direct Gmail TLS SMTP Notifier (smtp.gmail.com:465)
// ============================================================================
const mailRelayConfig = {
  enabled: true,
  recipientEmail: (process.env.GMAIL_RECIPIENT_EMAIL || '').trim(),
  senderEmail: (process.env.GMAIL_SENDER_EMAIL || process.env.GMAIL_RECIPIENT_EMAIL || '').trim(),
  appPassword: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, ''),
};
const emailOutbox = [];

function readJsonBody(req, maxBytes = 131072) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function encodeMimeHeaderUtf8(str) {
  const clean = String(str || '').replace(/[\r\n]+/g, ' ').trim();
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function sanitizeEmailAddress(addr) {
  return String(addr || '').replace(/[\r\n<>]/g, '').trim();
}

function sendGmailViaTlsSmtp({ senderEmail, appPassword, recipientEmail, subject, htmlBody }) {
  return new Promise((resolve, reject) => {
    const sender = sanitizeEmailAddress(senderEmail);
    const recipient = sanitizeEmailAddress(recipientEmail);
    const cleanPass = String(appPassword || '').replace(/\s+/g, '');
    if (!sender || !recipient || !cleanPass) {
      reject(new Error('Missing senderEmail, recipientEmail, or Gmail App Password'));
      return;
    }

    const messageId = `<qb-${Date.now()}-${Math.floor(Math.random() * 1e6)}@quantbosphorus.local>`;
    const base64Body = Buffer.from(String(htmlBody || ''), 'utf8')
      .toString('base64')
      .replace(/.{1,76}/g, '$&\r\n');

    const mimeMessage = [
      `From: QuantBosphorus Alerts <${sender}>`,
      `To: <${recipient}>`,
      `Subject: ${encodeMimeHeaderUtf8(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${messageId}`,
      `MIME-Version: 1.0`,
      `Content-Type: text/html; charset=UTF-8`,
      `Content-Transfer-Encoding: base64`,
      ``,
      base64Body,
      `.`,
    ].join('\r\n');

    const steps = [
      { expect: 220, send: `EHLO quantbosphorus.local` },
      { expect: 250, send: `AUTH LOGIN` },
      { expect: 334, send: Buffer.from(sender, 'utf8').toString('base64') },
      { expect: 334, send: Buffer.from(cleanPass, 'utf8').toString('base64') },
      { expect: 235, send: `MAIL FROM:<${sender}>` },
      { expect: 250, send: `RCPT TO:<${recipient}>` },
      { expect: 250, send: `DATA` },
      { expect: 354, send: mimeMessage },
      { expect: 250, send: `QUIT`, done: true },
    ];

    let stepIdx = 0;
    let lineBuf = '';
    let settled = false;

    const finishOk = (smtpLine) => {
      if (settled) return;
      settled = true;
      socket.end();
      resolve({ messageId, smtpResponse: smtpLine });
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    const socket = tls.connect(
      { host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com', rejectUnauthorized: true },
      () => {}
    );
    socket.setEncoding('utf8');
    socket.setTimeout(8500, () => finishErr(new Error('Gmail SMTP TLS timeout (8.5s)')));
    socket.on('error', (err) => finishErr(err));

    socket.on('data', (chunk) => {
      lineBuf += chunk;
      let nl = lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = lineBuf.slice(0, nl).replace(/\r$/, '');
        lineBuf = lineBuf.slice(nl + 1);
        nl = lineBuf.indexOf('\n');
        if (!/^\d{3} /.test(line)) continue;

        const code = Number(line.slice(0, 3));
        const current = steps[stepIdx];
        if (!current) {
          finishOk(line);
          return;
        }
        if (code !== current.expect) {
          finishErr(new Error(`SMTP rejected step ${stepIdx + 1} (expected ${current.expect}, got ${line})`));
          return;
        }
        stepIdx++;
        if (current.done) {
          socket.write(`${current.send}\r\n`);
          finishOk(line);
          return;
        }
        socket.write(`${current.send}\r\n`);
      }
    });
  });
}

// ============================================================================
// 3. Market & Web Intelligence Helpers (Geo-Unrestricted Mirror Fallback)
// ============================================================================
async function fetchJsonTimed(url, timeoutMs = 2600) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchBinanceSpotJson(endpointPath, timeoutMs = 2600) {
  try {
    return await fetchJsonTimed(`https://api.binance.com${endpointPath}`, timeoutMs);
  } catch {
    return fetchJsonTimed(`https://data-api.binance.vision${endpointPath}`, timeoutMs);
  }
}

async function fetchWebNewsHeadlines(symbol) {
  const base = symbol.replace(/USDT$/i, '');
  const topic =
    base === 'BTC' ? 'Bitcoin BTC' : base === 'ETH' ? 'Ethereum ETH' : base === 'SOL' ? 'Solana SOL' : base;
  try {
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(
      `${topic} crypto market when:1d`
    )}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetch(rssUrl, { signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const xml = await res.text();
      const items = [];
      const itemRe =
        /<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?(?:<source[^>]*>([\s\S]*?)<\/source>)?[\s\S]*?<\/item>/g;
      let m;
      while ((m = itemRe.exec(xml)) !== null && items.length < 5) {
        const title = String(m[1] || '')
          .replace(/&amp;/g, '&')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/\s+/g, ' ')
          .trim();
        const source = String(m[2] || 'Web News').trim();
        if (title.length > 8) items.push({ title, source });
      }
      if (items.length > 0) return items;
    }
  } catch {
    // fall through
  }
  try {
    const cc = await fetchJsonTimed('https://min-api.cryptocompare.com/data/v2/news/?lang=EN', 2500);
    if (Array.isArray(cc?.Data)) {
      return cc.Data.slice(0, 5).map((d) => ({
        title: String(d.title || '').trim(),
        source: String(d.source || 'CryptoCompare').trim(),
      }));
    }
  } catch {
    // ignore offline
  }
  return [];
}

const BACKEND_CATALOG = [
  {
    id: 'binary-sbe-msgpack',
    name: 'Binary SBE + MessagePack Relay',
    file: 'web/server.mjs & packages/quant-core/src/binaryProtocols.ts',
    protocol: 'Binance SBE Template 10002 (Little-Endian DataView) + @msgpack/msgpack',
    status: 'ACTIVE',
  },
  {
    id: 'sab-worker-seqlock',
    name: 'Zero-Copy SharedArrayBuffer & Worker Pool',
    file: 'packages/quant-core/src/sharedMemoryMap.ts & marketTelemetryWorker.ts',
    protocol: '16 KB 64-byte Cache-Line Aligned SeqLock + Atomics',
    status: 'ACTIVE',
  },
  {
    id: 'wasm-essvi-dupire',
    name: 'WASM eSSVI Joint Calibrator & Analytical Dupire Local Vol',
    file: 'packages/quant-core/src/blackScholesSvi.ts & sviWasmBridge.ts',
    protocol: 'Zero-Import IEEE-754 f64 WASM 1.0 + Durrleman g(k) Static Arbitrage Verification',
    status: 'ACTIVE',
  },
  {
    id: 'microstructure-wasm-iforest',
    name: 'L2 Order Book Microstructure & WASM Isolation Forest',
    file: 'packages/quant-core/src/microstructureAi.ts & isolationForestWasmBridge.ts',
    protocol: 'Stoikov Micro-Price, CKS OFI, Volume-Bucketed VPIN & Spoofing Radar',
    status: 'ACTIVE',
  },
  {
    id: 'derivatives-flow-suite',
    name: 'Derivatives Flow Engine (Hawkes, GEX, Liquidations, Lead-Lag)',
    file: 'packages/quant-core/src/derivativesFlowSuite.ts',
    protocol: 'Multivariate Hawkes MLE, Deribit Net GEX, 2D Liquidation Heatmap, Hayashi-Yoshida Lead-Lag',
    status: 'ACTIVE',
  },
  {
    id: 'rmt-mst-mc-hrp',
    name: 'Marchenko-Pastur RMT Topology, Mantegna MST, Heston/Merton MC & HRP',
    file: 'packages/quant-core/src/rmtTopology.ts & monteCarloBacktest.ts',
    protocol: 'Random Matrix Eigen-Denoising, Kruskal MST, VaR/CVaR, Lopez de Prado HRP',
    status: 'ACTIVE',
  },
  {
    id: 'global-execution-ml',
    name: 'Global Execution AI (Kalman + Walk-Forward Ridge ML + Audio)',
    file: 'packages/quant-core/src/globalExecutionEngine.ts & GlobalExecutionPortal.tsx',
    protocol: 'Inverse-Variance Fused 0-15m Benefit Forecaster + Strict Bullet Chatbot',
    status: 'ACTIVE',
  },
  {
    id: 'gmail-whale-alerts',
    name: 'Registered Gmail TLS SMTP Notifier & Whale Transaction Radar',
    file: 'packages/quant-core/src/marketAlertEngine.ts & WhaleAndMailAlertPortal.tsx',
    protocol: 'Direct smtp.gmail.com:465 TLS + Real-Time High-Capital Whale Toast Engine',
    status: 'ACTIVE',
  },
];

// ============================================================================
// 4. Upstream Exchange WebSockets & Binary Fan-Out
// ============================================================================
let binanceWs = null;
let binanceFuturesWs = null;
let deribitWs = null;
let futuresOiTimer = null;
let latestFuturesOi = 0;

const upstreamStatus = {
  binanceSpot: false,
  binanceFutures: false,
  deribitOptions: false,
  lastSpotTickAt: 0,
  lastFuturesTickAt: 0,
  lastDeribitTickAt: 0,
};

function eventTimeSafe(val) {
  return Number.isFinite(val) && val > 0 ? val : Date.now();
}

function sendStaticFile(res, filePath, contentType) {
  try {
    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Asset not built yet (${path.basename(filePath)}). Run npm run build:web.`);
      return;
    }
    const content = fs.readFileSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': filePath.endsWith('.html') ? 'no-cache' : 'public, max-age=300',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    });
    res.end(content);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Error reading static file: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const httpServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'quantbosphorus-eigendesk',
        author: 'Utkan Salkım (2024502090)',
        uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        wsClients: clients.size,
        upstreamStatus,
        engineCount: BACKEND_CATALOG.length,
        hasFrontendBundle: fs.existsSync(path.join(DIST_DIR, 'app.js')),
      })
    );
    return;
  }

  if (pathname === '/api/backend-catalog' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'QuantBosphorus / EigenDesk',
        author: 'Utkan Salkım (2024502090) — Boğaziçi University MIS 233',
        rootDir: path.basename(ROOT_DIR),
        engines: BACKEND_CATALOG,
      })
    );
    return;
  }

  if (pathname === '/api/alerts/config' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      if (typeof body.recipientEmail === 'string') mailRelayConfig.recipientEmail = body.recipientEmail.trim();
      if (typeof body.senderEmail === 'string') mailRelayConfig.senderEmail = body.senderEmail.trim();
      if (typeof body.appPassword === 'string' && body.appPassword.trim()) {
        mailRelayConfig.appPassword = body.appPassword.replace(/\s+/g, '');
      }
      if (typeof body.enabled === 'boolean') mailRelayConfig.enabled = body.enabled;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          recipientEmail: mailRelayConfig.recipientEmail,
          senderEmail: mailRelayConfig.senderEmail,
          hasSmtpCredentials: Boolean(mailRelayConfig.senderEmail && mailRelayConfig.appPassword),
        })
      );
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'Bad request' }));
    }
    return;
  }

  if (pathname === '/api/alerts/outbox' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        recipientEmail: mailRelayConfig.recipientEmail,
        senderEmail: mailRelayConfig.senderEmail,
        hasSmtpCredentials: Boolean(mailRelayConfig.senderEmail && mailRelayConfig.appPassword),
        outbox: emailOutbox,
      })
    );
    return;
  }

  if (pathname === '/api/alerts/send-email' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const recipientEmail = sanitizeEmailAddress(body.recipientEmail || mailRelayConfig.recipientEmail);
      const senderEmail = sanitizeEmailAddress(body.senderEmail || mailRelayConfig.senderEmail || recipientEmail);
      const appPassword = String(body.appPassword || mailRelayConfig.appPassword || '').replace(/\s+/g, '');
      const subject = String(body.subject || '[QuantBosphorus] Market Action Notification');
      const htmlBody = String(body.htmlBody || body.textBody || '');
      const category = String(body.category || 'MARKET_ACTION');
      const symbol = String(body.symbol || PAIR.toUpperCase());

      if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recipientEmail)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Valid recipientEmail is required.' }));
        return;
      }

      if (senderEmail && appPassword) {
        try {
          const smtp = await sendGmailViaTlsSmtp({
            senderEmail,
            appPassword,
            recipientEmail,
            subject,
            htmlBody,
          });
          emailOutbox.unshift({
            timestamp: Date.now(),
            recipientEmail,
            category,
            symbol,
            subject,
            deliveryMode: 'GMAIL_SMTP_TLS',
            messageId: smtp.messageId,
          });
          if (emailOutbox.length > 50) emailOutbox.pop();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              deliveryMode: 'GMAIL_SMTP_TLS',
              messageId: smtp.messageId,
              detail: `Delivered live via smtp.gmail.com:465 to ${recipientEmail}`,
            })
          );
          return;
        } catch (smtpErr) {
          const errMsg = smtpErr instanceof Error ? smtpErr.message : String(smtpErr);
          emailOutbox.unshift({
            timestamp: Date.now(),
            recipientEmail,
            category,
            symbol,
            subject,
            deliveryMode: 'OUTBOX_SMTP_FALLBACK',
            error: errMsg,
          });
          if (emailOutbox.length > 50) emailOutbox.pop();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, deliveryMode: 'SMTP_ERROR', error: `Gmail SMTP error: ${errMsg}` }));
          return;
        }
      }

      const queuedId = `outbox-${Date.now()}`;
      emailOutbox.unshift({
        timestamp: Date.now(),
        recipientEmail,
        category,
        symbol,
        subject,
        deliveryMode: 'OUTBOX_QUEUED_NO_APP_PASSWORD',
        messageId: queuedId,
      });
      if (emailOutbox.length > 50) emailOutbox.pop();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          deliveryMode: 'OUTBOX_QUEUED_NO_APP_PASSWORD',
          messageId: queuedId,
          detail: `Queued for ${recipientEmail}. Enter a 16-char Google App Password (or set GMAIL_APP_PASSWORD in Render env) for direct Gmail inbox delivery.`,
        })
      );
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'Bad request' }));
    }
    return;
  }

  if (pathname === '/api/market-intel' && req.method === 'GET') {
    const t0 = performance.now();
    const rawSym = (parsedUrl.searchParams.get('symbol') || PAIR).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const sym = rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`;
    const [tickerRes, klinesRes, depthRes, premRes, newsRes] = await Promise.allSettled([
      fetchBinanceSpotJson(`/api/v3/ticker/24hr?symbol=${sym}`),
      fetchBinanceSpotJson(`/api/v3/klines?symbol=${sym}&interval=1m&limit=60`),
      fetchBinanceSpotJson(`/api/v3/depth?symbol=${sym}&limit=20`),
      fetchJsonTimed(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}`),
      fetchWebNewsHeadlines(sym),
    ]);

    const body = {
      ok: true,
      symbol: sym,
      fetchedAt: Date.now(),
      serverLatencyMs: Number((performance.now() - t0).toFixed(2)),
      spot24h: tickerRes.status === 'fulfilled' ? tickerRes.value : null,
      klines1m: klinesRes.status === 'fulfilled' ? klinesRes.value : null,
      depth20: depthRes.status === 'fulfilled' ? depthRes.value : null,
      futuresMark: premRes.status === 'fulfilled' ? premRes.value : null,
      latestFuturesOi,
      webHeadlines: newsRes.status === 'fulfilled' ? newsRes.value : [],
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }

  if (pathname === '/app.js') {
    sendStaticFile(res, path.join(DIST_DIR, 'app.js'), 'application/javascript; charset=utf-8');
    return;
  }

  // SPA fallback to index.html for /, /dashboard, /landing, etc.
  sendStaticFile(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8');
});

const wss = new WebSocketServer({ server: httpServer });
const clients = new Set();

function broadcastBinary(u8) {
  for (const c of clients) {
    if (c.readyState === WebSocket.OPEN) {
      c.send(u8, { binary: true });
    }
  }
}

encoderWorker.on('message', (msg) => {
  if (msg?.done && msg.bytes > 0) {
    const frameCopy = new Uint8Array(msg.bytes);
    frameCopy.set(outU8.subarray(0, msg.bytes));
    broadcastBinary(frameCopy);
  }
});

wss.on('connection', (socket) => {
  clients.add(socket);
  socket.on('close', () => clients.delete(socket));
  socket.on('error', () => clients.delete(socket));
});

function connectUpstreamBinance() {
  const url = BINANCE_API_KEY
    ? `wss://stream-sbe.binance.com:9443/stream?streams=${PAIR}@depth20/${PAIR}@trade`
    : `wss://data-stream.binance.vision/stream?streams=${PAIR}@depth20@100ms/${PAIR}@aggTrade/!miniTicker@arr`;
  const headers = BINANCE_API_KEY ? { 'X-MBX-APIKEY': BINANCE_API_KEY } : undefined;
  try {
    binanceWs = new WebSocket(url, { headers });
    binanceWs.binaryType = 'arraybuffer';
    binanceWs.on('open', () => {
      upstreamStatus.binanceSpot = true;
    });
    binanceWs.on('message', (data, isBinary) => {
      upstreamStatus.lastSpotTickAt = Date.now();
      if (isBinary && data instanceof ArrayBuffer) {
        broadcastBinary(new Uint8Array(data));
        return;
      }
      try {
        const msg = JSON.parse(data.toString());
        const stream = msg.stream || '';
        const payload = msg.data;
        if (!payload) return;
        if (stream.includes('@depth20')) {
          const bids = (payload.bids || []).slice(0, 20);
          const asks = (payload.asks || []).slice(0, 20);
          slabF64[0] = eventTimeSafe(Number(payload.E));
          slabF64[1] = Number(payload.lastUpdateId || 0);
          let r = 2;
          for (const [p, q] of bids) {
            slabF64[r++] = parseFloat(p);
            slabF64[r++] = parseFloat(q);
          }
          for (const [p, q] of asks) {
            slabF64[r++] = parseFloat(p);
            slabF64[r++] = parseFloat(q);
          }
          Atomics.store(ctrl, 2, bids.length);
          Atomics.store(ctrl, 3, asks.length);
          Atomics.store(ctrl, 0, 1);
          encoderWorker.postMessage({ cmd: 'ENCODE_DEPTH', symbol: PAIR.toUpperCase() });
        } else if (stream.includes('@aggTrade')) {
          broadcastBinary(
            msgpackEncode({
              t: 'TR',
              E: eventTimeSafe(Number(payload.E || payload.T)),
              s: PAIR.toUpperCase(),
              p: parseFloat(payload.p),
              q: parseFloat(payload.q),
              m: Boolean(payload.m),
            })
          );
        } else if (stream === '!miniTicker@arr' && Array.isArray(payload)) {
          const map = {};
          let maxE = 0;
          for (const it of payload) {
            if (it.s && String(it.s).endsWith('USDT')) {
              map[it.s] = parseFloat(it.c);
              if (it.E && it.E > maxE) maxE = Number(it.E);
            }
          }
          broadcastBinary(msgpackEncode({ t: 'MK', E: maxE || Date.now(), p: map }));
        }
      } catch {
        // ignore
      }
    });
    binanceWs.on('close', () => {
      upstreamStatus.binanceSpot = false;
      setTimeout(connectUpstreamBinance, 4000);
    });
    binanceWs.on('error', () => {});
  } catch {
    setTimeout(connectUpstreamBinance, 5000);
  }
}

function connectUpstreamDeribit() {
  try {
    deribitWs = new WebSocket('wss://www.deribit.com/ws/api/v2');
    const req = () => {
      if (deribitWs?.readyState === WebSocket.OPEN) {
        deribitWs.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 23302,
            method: 'public/get_book_summary_by_currency',
            params: { currency: PAIR.startsWith('eth') ? 'ETH' : 'BTC', kind: 'option' },
          })
        );
      }
    };
    let pollTimer = null;
    deribitWs.on('open', () => {
      upstreamStatus.deribitOptions = true;
      req();
      pollTimer = setInterval(req, 12000);
    });
    deribitWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (!Array.isArray(msg.result) || msg.result.length === 0) return;
        upstreamStatus.lastDeribitTickAt = Date.now();
        const exchangeE = msg.usOut ? Math.round(msg.usOut / 1000) : Date.now();
        const compact = msg.result.slice(0, 400).map((o) => [
          o.instrument_name,
          Number(o.mark_iv || 0),
          Number(o.underlying_price || 0),
          Number(o.creation_timestamp || exchangeE),
          Number(o.open_interest || 0),
        ]);
        broadcastBinary(msgpackEncode({ t: 'DR', E: exchangeE, o: compact }));
      } catch {
        // ignore
      }
    });
    deribitWs.on('close', () => {
      upstreamStatus.deribitOptions = false;
      if (pollTimer) clearInterval(pollTimer);
      setTimeout(connectUpstreamDeribit, 6000);
    });
    deribitWs.on('error', () => {});
  } catch {
    setTimeout(connectUpstreamDeribit, 7000);
  }
}

function pollBinanceFuturesOi() {
  const sym = PAIR.toUpperCase();
  fetch(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${sym}`)
    .then((res) => (res.ok ? res.json() : null))
    .then((json) => {
      const oi = Number(json?.openInterest || 0);
      if (Number.isFinite(oi) && oi > 0) latestFuturesOi = oi;
    })
    .catch(() => {});
}

function connectUpstreamBinanceFutures() {
  const url = `wss://fstream.binance.com/stream?streams=${PAIR}@aggTrade/${PAIR}@markPrice@1s/${PAIR}@forceOrder`;
  try {
    binanceFuturesWs = new WebSocket(url);
    binanceFuturesWs.on('open', () => {
      upstreamStatus.binanceFutures = true;
      pollBinanceFuturesOi();
      if (futuresOiTimer) clearInterval(futuresOiTimer);
      futuresOiTimer = setInterval(pollBinanceFuturesOi, 12000);
    });
    binanceFuturesWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        const stream = msg.stream || '';
        const payload = msg.data;
        if (!payload) return;
        upstreamStatus.lastFuturesTickAt = Date.now();
        if (stream.includes('@aggTrade')) {
          broadcastBinary(
            msgpackEncode({
              t: 'FT',
              E: eventTimeSafe(Number(payload.E || payload.T)),
              p: parseFloat(payload.p),
              q: parseFloat(payload.q),
              m: Boolean(payload.m),
            })
          );
        } else if (stream.includes('@markPrice')) {
          broadcastBinary(
            msgpackEncode({
              t: 'FM',
              E: eventTimeSafe(Number(payload.E)),
              mp: parseFloat(payload.p),
              ip: parseFloat(payload.i || payload.p),
              r: parseFloat(payload.r || 0),
              T: Number(payload.T || 0),
              oi: latestFuturesOi,
            })
          );
        } else if (stream.includes('@forceOrder') && payload.o) {
          const o = payload.o;
          broadcastBinary(
            msgpackEncode({
              t: 'LQ',
              E: eventTimeSafe(Number(payload.E || o.T)),
              s: String(o.s || PAIR.toUpperCase()),
              side: o.S === 'SELL' ? 'LONG_LIQ' : 'SHORT_LIQ',
              p: parseFloat(o.ap || o.p),
              q: parseFloat(o.z || o.q),
            })
          );
        }
      } catch {
        // ignore
      }
    });
    binanceFuturesWs.on('close', () => {
      upstreamStatus.binanceFutures = false;
      if (futuresOiTimer) {
        clearInterval(futuresOiTimer);
        futuresOiTimer = null;
      }
      setTimeout(connectUpstreamBinanceFutures, 5000);
    });
    binanceFuturesWs.on('error', () => {});
  } catch {
    setTimeout(connectUpstreamBinanceFutures, 6000);
  }
}

httpServer.listen(PORT, HOST, () => {
  console.log(`[EigenDesk Web Server] Listening on http://${HOST}:${PORT} (Binary WS on /ws, API on /api/*)`);
});

if (!DISABLE_UPSTREAM_WS) {
  connectUpstreamBinance();
  connectUpstreamBinanceFutures();
  connectUpstreamDeribit();
}

const shutdown = () => {
  if (futuresOiTimer) clearInterval(futuresOiTimer);
  try {
    binanceWs?.close();
    binanceFuturesWs?.close();
    deribitWs?.close();
  } catch {
    // ignore
  }
  encoderWorker.terminate();
  wss.close(() => httpServer.close(() => process.exit(0)));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
