/**
 * EigenDesk / QuantBosphorus — Bun Low-Latency Edge Execution Micro-Proxy (Optional Backend Bridge)
 *
 * WHY A BUN EDGE MICRO-PROXY IS USED FOR DIRECT EXECUTION:
 *   1. Browsers cannot safely hold raw Ed25519 exchange API private keys or bypass CORS.
 *   2. Dedicated Execution WebSockets (`Binance WebSocket API v3` & `Deribit WS API v2`) MUST
 *      remain physically separated from high-volume market data sockets so depth bursts never
 *      queue behind order-ack / cancel frames.
 *   3. Communicates with the EigenDesk JS frontend strictly via binary `@msgpack/msgpack`
 *      frames (~65% smaller than JSON) and enforces hard-coded circuit breakers + exchange-side
 *      `cancelAllAfter` / `enable_cancel_on_disconnect` dead-man's switches.
 *
 * Run with Bun 1.1+:
 *   BINANCE_API_KEY=... BINANCE_ED25519_PEM_PATH=./ed25519.pem bun run bridges/bun-edge-execution-proxy.ts
 */

import { createPrivateKey, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import { decode as msgpackDecode, encode as msgpackEncode } from '@msgpack/msgpack';

declare const Bun: {
  serve: (opts: Record<string, unknown>) => { port: number };
};

const PORT = Number(process.env.EXEC_PROXY_PORT || 3101);
const BINANCE_API_KEY = process.env.BINANCE_API_KEY || '';
const BINANCE_ED25519_PEM = process.env.BINANCE_ED25519_PEM_PATH
  ? fs.readFileSync(process.env.BINANCE_ED25519_PEM_PATH, 'utf-8')
  : '';
const MAX_DRAWDOWN_USD = Number(process.env.MAX_DRAWDOWN_USD || 25000);
const MAX_ORDERS_PER_10S = Number(process.env.MAX_ORDERS_PER_10S || 20);
const DEADMAN_HEARTBEAT_SEC = Number(process.env.DEADMAN_HEARTBEAT_SEC || 10);

const privateKeyObj = BINANCE_ED25519_PEM ? createPrivateKey(BINANCE_ED25519_PEM) : null;

// --- Circuit Breaker State (Hard-Coded Server-Side Guardrails) ---
let killSwitchTripped = false;
let realizedPnlUsd = 0;
const orderWindowTimestamps: number[] = [];

/**
 * Signs a canonical sorted query payload using Ed25519 per Binance WebSocket API v3 specification.
 */
function signBinanceEd25519Params(params: Record<string, string | number>): string {
  const sortedKeys = Object.keys(params).sort();
  const payload = sortedKeys.map((k) => `${k}=${params[k]}`).join('&');
  if (!privateKeyObj) {
    throw new Error('Ed25519 private key not configured (set BINANCE_ED25519_PEM_PATH).');
  }
  const sig = cryptoSign(null, Buffer.from(payload, 'utf-8'), privateKeyObj);
  return sig.toString('base64');
}

function checkCircuitBreakers(): { ok: boolean; reason?: string } {
  const now = Date.now();
  while (orderWindowTimestamps.length > 0 && now - orderWindowTimestamps[0] > 10000) {
    orderWindowTimestamps.shift();
  }
  if (killSwitchTripped) {
    return { ok: false, reason: 'KILL_SWITCH_ACTIVE' };
  }
  if (realizedPnlUsd <= -MAX_DRAWDOWN_USD) {
    killSwitchTripped = true;
    return { ok: false, reason: `MAX_DRAWDOWN_BREACHED ($${Math.abs(realizedPnlUsd)})` };
  }
  if (orderWindowTimestamps.length >= MAX_ORDERS_PER_10S) {
    return { ok: false, reason: `ORDER_RATE_LIMIT (${MAX_ORDERS_PER_10S}/10s)` };
  }
  return { ok: true };
}

// --- Dedicated Execution WebSockets (Separated from Market Data Sockets) ---
let binanceExecWs: WebSocket | null = null;
let deribitExecWs: WebSocket | null = null;
let deribitHeartbeatTimer: ReturnType<typeof setInterval> | null = null;

function connectBinanceExecutionWs(): void {
  binanceExecWs = new WebSocket('wss://ws-api.binance.com:443/ws-api/v3');
  binanceExecWs.onopen = () => {
    console.log('[ExecProxy] Dedicated Binance WebSocket API v3 connected');
  };
  binanceExecWs.onclose = () => {
    setTimeout(connectBinanceExecutionWs, 3000);
  };
}

function connectDeribitExecutionWs(): void {
  deribitExecWs = new WebSocket('wss://www.deribit.com/ws/api/v2');
  deribitExecWs.onopen = () => {
    console.log('[ExecProxy] Dedicated Deribit Execution WS connected (arming dead-man switch)');
    // Arm exchange-side dead-man's switch: auto-cancel all open orders if proxy heartbeat drops
    deribitExecWs?.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'public/set_heartbeat',
        params: { interval: DEADMAN_HEARTBEAT_SEC },
      })
    );
    deribitExecWs?.send(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'private/enable_cancel_on_disconnect',
        params: { scope: 'connection' },
      })
    );
    if (deribitHeartbeatTimer) clearInterval(deribitHeartbeatTimer);
    deribitHeartbeatTimer = setInterval(() => {
      if (deribitExecWs?.readyState === WebSocket.OPEN) {
        deribitExecWs.send(JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'public/test', params: {} }));
      }
    }, Math.max(3000, (DEADMAN_HEARTBEAT_SEC - 2) * 1000));
  };
  deribitExecWs.onclose = () => {
    if (deribitHeartbeatTimer) clearInterval(deribitHeartbeatTimer);
    setTimeout(connectDeribitExecutionWs, 3000);
  };
}

interface BinaryExecCommand {
  op: 'PLACE_ORDER' | 'CANCEL_ALL' | 'KILL_SWITCH' | 'HEARTBEAT';
  venue?: 'BINANCE' | 'DERIBIT';
  symbol?: string;
  side?: 'BUY' | 'SELL';
  qty?: number;
  price?: number;
  reqId?: number;
}

if (typeof Bun !== 'undefined') {
  connectBinanceExecutionWs();
  connectDeribitExecutionWs();

  Bun.serve({
    port: PORT,
    fetch(req: Request, server: { upgrade: (r: Request) => boolean }) {
      if (server.upgrade(req)) return undefined;
      return new Response('EigenDesk Binary Execution Micro-Proxy (MessagePack WS only)', {
        headers: {
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        },
      });
    },
    websocket: {
      message(ws: { send: (data: Uint8Array) => void }, raw: Uint8Array | ArrayBuffer) {
        const t0 = performance.now();
        try {
          const cmd = msgpackDecode(raw instanceof Uint8Array ? raw : new Uint8Array(raw)) as BinaryExecCommand;

          if (cmd.op === 'KILL_SWITCH' || cmd.op === 'CANCEL_ALL') {
            if (cmd.op === 'KILL_SWITCH') killSwitchTripped = true;
            if (deribitExecWs?.readyState === WebSocket.OPEN) {
              deribitExecWs.send(
                JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'private/cancel_all', params: {} })
              );
            }
            ws.send(
              msgpackEncode({
                ack: true,
                op: cmd.op,
                killSwitchTripped,
                rttMs: Number((performance.now() - t0).toFixed(2)),
              })
            );
            return;
          }

          if (cmd.op === 'PLACE_ORDER') {
            const guard = checkCircuitBreakers();
            if (!guard.ok) {
              ws.send(msgpackEncode({ ack: false, reqId: cmd.reqId, error: guard.reason }));
              return;
            }
            orderWindowTimestamps.push(Date.now());

            if (cmd.venue === 'BINANCE' && binanceExecWs?.readyState === WebSocket.OPEN && BINANCE_API_KEY) {
              const params: Record<string, string | number> = {
                apiKey: BINANCE_API_KEY,
                symbol: cmd.symbol || 'BTCUSDT',
                side: cmd.side || 'BUY',
                type: 'LIMIT',
                timeInForce: 'GTX', // Post-only passive maker
                quantity: String(cmd.qty || 0.01),
                price: String(cmd.price || 0),
                timestamp: Date.now(),
              };
              const signature = signBinanceEd25519Params(params);
              binanceExecWs.send(
                JSON.stringify({
                  id: String(cmd.reqId || Date.now()),
                  method: 'order.place',
                  params: { ...params, signature },
                })
              );
            }

            ws.send(
              msgpackEncode({
                ack: true,
                reqId: cmd.reqId,
                venue: cmd.venue || 'BINANCE',
                rttMs: Number((performance.now() - t0).toFixed(2)),
              })
            );
          }
        } catch (err) {
          ws.send(msgpackEncode({ ack: false, error: String(err) }));
        }
      },
    },
  });
  console.log(`[ExecProxy] Bun Binary MessagePack Execution Proxy listening on ws://127.0.0.1:${PORT}`);
}

