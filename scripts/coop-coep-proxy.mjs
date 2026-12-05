import http from 'node:http';
import net from 'node:net';

/**
 * EigenDesk / QuantBosphorus — Zero-Dependency COOP / COEP Reverse Proxy
 *
 * Browsers require Cross-Origin Isolation (`window.crossOriginIsolated === true`) to unlock
 * `SharedArrayBuffer` and `Atomics` zero-copy memory sharing between Web Workers and the main UI:
 *   - Cross-Origin-Opener-Policy: same-origin
 *   - Cross-Origin-Embedder-Policy: require-corp
 *   - Cross-Origin-Resource-Policy: same-origin
 *
 * Usage:
 *   1. Start Grafana (`npm run start:local`)
 *   2. Run `npm run start:isolated` (defaults to proxying http://127.0.0.1:3005 -> http://localhost:3080)
 *      Override upstream port via: $env:GRAFANA_TARGET_PORT="3000"; npm run start:isolated
 */

const LISTEN_PORT = Number(process.env.ISOLATED_PORT || 3080);
const TARGET_HOST = process.env.GRAFANA_TARGET_HOST || '127.0.0.1';
const TARGET_PORT = Number(process.env.GRAFANA_TARGET_PORT || 3005);

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const server = http.createServer((req, res) => {
  const upstream = http.request(
    {
      hostname: TARGET_HOST,
      port: TARGET_PORT,
      path: req.url,
      method: req.method,
      headers: {
        ...req.headers,
        host: `${TARGET_HOST}:${TARGET_PORT}`,
      },
    },
    (upRes) => {
      const headers = { ...upRes.headers, ...ISOLATION_HEADERS };
      res.writeHead(upRes.statusCode || 200, headers);
      upRes.pipe(res, { end: true });
    }
  );

  upstream.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'text/plain', ...ISOLATION_HEADERS });
    res.end(
      `[EigenDesk COOP/COEP Proxy] Upstream Grafana (${TARGET_HOST}:${TARGET_PORT}) unreachable: ${err.message}\n` +
        'Start Grafana first via `npm run start:local` (or set GRAFANA_TARGET_PORT=3000).'
    );
  });

  req.pipe(upstream, { end: true });
});

// Transparent WebSocket upgrade tunneling for Grafana Live & streaming panels
server.on('upgrade', (req, socket, head) => {
  const upstreamSocket = net.connect(TARGET_PORT, TARGET_HOST, () => {
    const rawHeaders = Object.entries(req.headers)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
      .join('\r\n');
    upstreamSocket.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${rawHeaders}\r\n\r\n`);
    if (head && head.length > 0) upstreamSocket.write(head);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
  });
  upstreamSocket.on('error', () => socket.destroy());
  socket.on('error', () => upstreamSocket.destroy());
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  console.log('======================================================================');
  console.log('  EigenDesk Cross-Origin Isolated Proxy (COOP + COEP Enabled)');
  console.log(`  Open in browser:   http://localhost:${LISTEN_PORT}/d/quantbosphorus-eigendesk-v1/24cc993`);
  console.log(`  Upstream Grafana:  http://${TARGET_HOST}:${TARGET_PORT}`);
  console.log('  Headers injected:  Cross-Origin-Opener-Policy: same-origin');
  console.log('                     Cross-Origin-Embedder-Policy: require-corp');
  console.log('  Verify in DevTools Console: window.crossOriginIsolated === true');
  console.log('======================================================================');
});

