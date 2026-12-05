import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { encode as msgpackEncode } from '@msgpack/msgpack';
import { Worker } from 'node:worker_threads';

/**
 * QuantBosphorus Binary SBE + MessagePack WebSocket Relay Server (ws://127.0.0.1:3099)
 *
 * Replaces text JSON on backend-to-frontend WebSocket transport with:
 *   1. Official Binance SBE v1.0 Little-Endian binary ArrayBuffer frames (Templates 10000, 10002)
 *   2. @msgpack/msgpack compact binary frames for Deribit Options IV & multi-asset tickers
 *   3. Node.js worker_threads + SharedArrayBuffer & Atomics for off-main-thread SBE encoding
 */

const PORT = Number(process.env.QUANT_RELAY_PORT || 3099);
const PAIR = (process.env.QUANT_SYMBOL || 'btcusdt').toLowerCase();
const BINANCE_API_KEY = process.env.BINANCE_API_KEY || '';

// SharedArrayBuffer + Atomics worker_thread for zero-jank SBE binary encoding on backend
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
    outDv.setUint16(2, 10002, true); // DepthSnapshotStreamEvent
    outDv.setUint16(4, 1, true);     // schemaId = 1
    outDv.setUint16(6, 0, true);     // version = 0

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

async function fetchJsonTimed(url, timeoutMs = 2400) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchWebNewsHeadlines(symbol) {
  const base = symbol.replace(/USDT$/i, '');
  const topic =
    base === 'BTC' ? 'Bitcoin BTC' : base === 'ETH' ? 'Ethereum ETH' : base === 'SOL' ? 'Solana SOL' : base;
  // Primary: Google News RSS (fresh web market catalysts, zero API key)
  try {
    const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(
      `${topic} crypto market when:1d`
    )}&hl=en-US&gl=US&ceid=US:en`;
    const res = await fetch(rssUrl, { signal: AbortSignal.timeout(2400) });
    if (res.ok) {
      const xml = await res.text();
      const items = [];
      const itemRe = /<item>[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>[\s\S]*?(?:<source[^>]*>([\s\S]*?)<\/source>)?[\s\S]*?<\/item>/g;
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
    // fall through to CryptoCompare public news API
  }
  try {
    const cc = await fetchJsonTimed('https://min-api.cryptocompare.com/data/v2/news/?lang=EN', 2400);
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

const httpServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (parsedUrl.pathname === '/api/market-intel') {
    const t0 = performance.now();
    const rawSym = (parsedUrl.searchParams.get('symbol') || PAIR).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const sym = rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`;
    const [tickerRes, klinesRes, depthRes, premRes, newsRes] = await Promise.allSettled([
      fetchJsonTimed(`https://api.binance.com/api/v3/ticker/24hr?symbol=${sym}`),
      fetchJsonTimed(`https://api.binance.com/api/v3/klines?symbol=${sym}&interval=1m&limit=60`),
      fetchJsonTimed(`https://api.binance.com/api/v3/depth?symbol=${sym}&limit=20`),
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

  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('QuantBosphorus Binary Relay & Market/Web Intel API active.');
});

const wss = new WebSocketServer({ server: httpServer });
httpServer.listen(PORT, '127.0.0.1');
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

let binanceWs = null;
let binanceFuturesWs = null;
let deribitWs = null;
let futuresOiTimer = null;
let latestFuturesOi = 0;

function connectUpstreamBinance() {
  const url = BINANCE_API_KEY
    ? `wss://stream-sbe.binance.com:9443/stream?streams=${PAIR}@depth20/${PAIR}@trade`
    : `wss://data-stream.binance.vision/stream?streams=${PAIR}@depth20@100ms/${PAIR}@aggTrade/!miniTicker@arr`;
  const headers = BINANCE_API_KEY ? { 'X-MBX-APIKEY': BINANCE_API_KEY } : undefined;

  try {
    binanceWs = new WebSocket(url, { headers });
    binanceWs.binaryType = 'arraybuffer';

    binanceWs.on('message', (data, isBinary) => {
      if (isBinary && data instanceof ArrayBuffer) {
        // Direct pass-through of native Binance SBE binary frames (zero JSON!)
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
          const eventE = Number(payload.E || Date.now());
          const updateId = Number(payload.lastUpdateId || 0);

          // Push directly into SharedArrayBuffer for worker_thread SBE binary encoding
          slabF64[0] = eventTimeSafe(eventE);
          slabF64[1] = updateId;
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
          const packed = msgpackEncode({
            t: 'TR',
            E: Number(payload.E || payload.T || Date.now()),
            s: PAIR.toUpperCase(),
            p: parseFloat(payload.p),
            q: parseFloat(payload.q),
            m: Boolean(payload.m),
          });
          broadcastBinary(packed);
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
        // ignore malformed upstream tick
      }
    });

    binanceWs.on('close', () => setTimeout(connectUpstreamBinance, 3500));
    binanceWs.on('error', () => {});
  } catch {
    setTimeout(connectUpstreamBinance, 5000);
  }
}

function eventTimeSafe(val) {
  return Number.isFinite(val) && val > 0 ? val : Date.now();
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
      req();
      pollTimer = setInterval(req, 10000);
    });

    deribitWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (!Array.isArray(msg.result) || msg.result.length === 0) return;
        const exchangeE = msg.usOut ? Math.round(msg.usOut / 1000) : Date.now();
        // Pack compact tuple array via MessagePack (65%+ smaller than verbose JSON)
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
      if (pollTimer) clearInterval(pollTimer);
      setTimeout(connectUpstreamDeribit, 5000);
    });
    deribitWs.on('error', () => {});
  } catch {
    setTimeout(connectUpstreamDeribit, 6000);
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
      pollBinanceFuturesOi();
      if (futuresOiTimer) clearInterval(futuresOiTimer);
      futuresOiTimer = setInterval(pollBinanceFuturesOi, 10000);
    });

    binanceFuturesWs.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        const stream = msg.stream || '';
        const payload = msg.data;
        if (!payload) return;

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
        // ignore malformed upstream futures tick
      }
    });

    binanceFuturesWs.on('close', () => {
      if (futuresOiTimer) {
        clearInterval(futuresOiTimer);
        futuresOiTimer = null;
      }
      setTimeout(connectUpstreamBinanceFutures, 4000);
    });
    binanceFuturesWs.on('error', () => {});
  } catch {
    setTimeout(connectUpstreamBinanceFutures, 5000);
  }
}

connectUpstreamBinance();
connectUpstreamBinanceFutures();
connectUpstreamDeribit();

console.log(`[QuantRelay] Binary SBE + MessagePack WebSocket Relay listening on ws://127.0.0.1:${PORT}`);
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

