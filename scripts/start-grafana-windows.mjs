import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function findAvailablePort(preferred = 3000, fallback = 3005) {
  if (await isPortFree(preferred)) return preferred;
  if (await isPortFree(fallback)) return fallback;
  return 3010;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const localRoot = path.resolve(rootDir, '.grafana-local');

const GRAFANA_VERSION = '11.3.0';
const GRAFANA_ZIP_URL = `https://dl.grafana.com/oss/release/grafana-${GRAFANA_VERSION}.windows-amd64.zip`;
const ZIP_PATH = path.join(localRoot, `grafana-${GRAFANA_VERSION}.windows-amd64.zip`);

const PLUGINS = [
  'utkansalkim-quantbosphorus-datasource',
  'utkansalkim-eigendesk3d-panel',
  'utkansalkim-lobmicrostructure-panel',
  'utkansalkim-markettopology-panel',
  'utkansalkim-quantlabai-panel',
  'utkansalkim-derivativesflow-panel',
];

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function findGrafanaHome() {
  if (!fs.existsSync(localRoot)) return null;
  for (const entry of fs.readdirSync(localRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('grafana')) {
      const candidate = path.join(localRoot, entry.name);
      if (fs.existsSync(path.join(candidate, 'bin', 'grafana-server.exe'))) {
        return candidate;
      }
    }
  }
  return null;
}

async function ensureGrafanaInstalled() {
  let home = findGrafanaHome();
  if (home) {
    console.log(`[OK] Portable Grafana found at ${home}`);
    return home;
  }

  fs.mkdirSync(localRoot, { recursive: true });
  console.log(`[1/3] Downloading official Grafana ${GRAFANA_VERSION} OSS for Windows...`);
  console.log(`      URL: ${GRAFANA_ZIP_URL}`);

  const res = await fetch(GRAFANA_ZIP_URL);
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download Grafana (${res.status} ${res.statusText})`);
  }

  const totalBytes = Number(res.headers.get('content-length') || 0);
  let downloaded = 0;
  let lastLoggedMb = -20;

  const outStream = fs.createWriteStream(ZIP_PATH);
  const nodeReadable = Readable.fromWeb(res.body);
  nodeReadable.on('data', (chunk) => {
    downloaded += chunk.length;
    const mb = Math.floor(downloaded / (1024 * 1024));
    if (mb - lastLoggedMb >= 20) {
      lastLoggedMb = mb;
      const totalMb = totalBytes > 0 ? ` / ${(totalBytes / (1024 * 1024)).toFixed(0)} MB` : '';
      console.log(`      Downloaded ${mb} MB${totalMb}...`);
    }
  });

  await pipeline(nodeReadable, outStream);
  console.log(`[2/3] Extracting portable Grafana archive (fast tar.exe)...`);

  let extractRes = spawnSync('tar.exe', ['-xf', ZIP_PATH, '-C', localRoot], {
    stdio: 'inherit',
  });

  if (extractRes.status !== 0) {
    console.log('      tar.exe fallback -> PowerShell Expand-Archive...');
    extractRes = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${ZIP_PATH}' -DestinationPath '${localRoot}' -Force`,
      ],
      { stdio: 'inherit' }
    );
  }

  if (extractRes.status !== 0) {
    throw new Error('Failed to extract Grafana zip archive.');
  }

  if (fs.existsSync(ZIP_PATH)) {
    fs.unlinkSync(ZIP_PATH);
  }

  home = findGrafanaHome();
  if (!home) {
    throw new Error(`Extracted archive in ${localRoot} did not contain bin/grafana-server.exe`);
  }
  console.log(`[3/3] Extracted Grafana ${GRAFANA_VERSION} to ${home}`);
  return home;
}

function ensurePluginsBuilt() {
  const missing = PLUGINS.some(
    (id) => !fs.existsSync(path.join(rootDir, 'plugins', id, 'dist', 'module.js'))
  );
  if (missing) {
    console.log('[BUILD] Building all 6 QuantBosphorus Grafana plugins...');
    const res = spawnSync(process.execPath, [path.join(rootDir, 'scripts', 'build-all.mjs')], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    if (res.status !== 0) {
      throw new Error('Plugin build failed.');
    }
  }
}

function syncPluginsAndProvisioning(grafanaHome, port = 3000) {
  const pluginsDestRoot = path.join(grafanaHome, 'data', 'plugins');
  const provDestRoot = path.join(grafanaHome, 'data', 'provisioning');
  const dsDestDir = path.join(provDestRoot, 'datasources');
  const dashDestDir = path.join(provDestRoot, 'dashboards');

  fs.mkdirSync(pluginsDestRoot, { recursive: true });
  fs.mkdirSync(dsDestDir, { recursive: true });
  fs.mkdirSync(dashDestDir, { recursive: true });

  for (const id of PLUGINS) {
    const srcDist = path.join(rootDir, 'plugins', id, 'dist');
    const targetDir = path.join(pluginsDestRoot, id);
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    copyRecursive(srcDist, targetDir);
  }

  fs.copyFileSync(
    path.join(rootDir, 'provisioning', 'datasources', 'datasources.yaml'),
    path.join(dsDestDir, 'datasources.yaml')
  );
  fs.copyFileSync(
    path.join(rootDir, 'provisioning', 'dashboards', 'quantbosphorus-eigendesk.json'),
    path.join(dashDestDir, 'quantbosphorus-eigendesk.json')
  );

  // Relative path from grafanaHome avoids spaces/Unicode path parsing quirks
  const localDashboardsYaml = `apiVersion: 1

providers:
  - name: 'QuantBosphorus EigenDesk'
    orgId: 1
    folder: 'QuantBosphorus'
    type: file
    disableDeletion: false
    editable: true
    allowUiUpdates: true
    updateIntervalSeconds: 3
    options:
      path: data/provisioning/dashboards
`;
  fs.writeFileSync(path.join(dashDestDir, 'dashboards.yaml'), localDashboardsYaml, 'utf-8');

  const customIni = `app_mode = development

[paths]
data = data
logs = data/log
plugins = data/plugins
provisioning = data/provisioning

[server]
http_port = ${port}

[security]
admin_user = admin
admin_password = admin

[plugins]
allow_loading_unsigned_plugins = ${PLUGINS.join(',')}

[auth]
disable_login_form = true

[auth.anonymous]
enabled = true
org_name = Main Org.
org_role = Admin

[users]
default_theme = dark

[log]
filters = authn.service:error

[dashboards]
default_home_dashboard_path = data/provisioning/dashboards/quantbosphorus-eigendesk.json
`;
  fs.writeFileSync(path.join(grafanaHome, 'conf', 'custom.ini'), customIni, 'utf-8');
  console.log(`[OK] Synced all 6 plugins + provisioning into ${grafanaHome} (port ${port})`);
}

async function main() {
  const setupOnly = process.argv.includes('--setup-only');
  ensurePluginsBuilt();
  const grafanaHome = await ensureGrafanaInstalled();
  const port = setupOnly ? 3000 : await findAvailablePort(3000, 3005);
  syncPluginsAndProvisioning(grafanaHome, port);

  if (setupOnly) {
    console.log(`[OK] Portable Grafana ${GRAFANA_VERSION} configured at ${grafanaHome}`);
    return;
  }

  console.log('\n======================================================================');
  console.log('  QuantBosphorus / EigenDesk (Utkan Salkım • 2024502090) Starting...');
  console.log(`  Open in your browser:  http://localhost:${port}`);
  console.log(`  Direct Dashboard URL:  http://localhost:${port}/d/quantbosphorus-eigendesk-v1/24cc993`);
  console.log('  Binary SBE+MsgPack Relay: ws://127.0.0.1:3099');
  console.log('  Optional COOP/COEP SharedArrayBuffer Proxy: npm run start:isolated (http://localhost:3080)');
  console.log('  (Zero-login Anonymous Admin enabled; fallback login: admin / admin)');
  console.log('======================================================================\n');

  let relayChild = null;
  if (await isPortFree(3099)) {
    relayChild = spawn(process.execPath, [path.join(rootDir, 'scripts', 'quant-binary-relay.mjs')], {
      cwd: rootDir,
      stdio: 'inherit',
    });
  }

  const binPath = path.join(grafanaHome, 'bin', 'grafana-server.exe');
  const configPath = path.join(grafanaHome, 'conf', 'custom.ini');

  const child = spawn(binPath, ['--homepath', grafanaHome, '--config', configPath], {
    cwd: grafanaHome,
    stdio: 'inherit',
  });

  const forwardSignal = (sig) => {
    if (relayChild && !relayChild.killed) relayChild.kill(sig);
    if (!child.killed) child.kill(sig);
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));

  child.on('exit', (code) => {
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[ERROR]', err.message || err);
  process.exit(1);
});

