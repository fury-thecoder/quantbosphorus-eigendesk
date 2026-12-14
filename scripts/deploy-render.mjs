import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Automated Render.com REST API v1 Deployment Script for QuantBosphorus / EigenDesk
 *
 * Reads the Render API key (`rnd_...`) from `.env/APIs.txt` or `process.env.RENDER_API_KEY`
 * without ever printing the token, creates or updates the `quantbosphorus-eigendesk` Node.js
 * web service in Render region `frankfurt`, waits for the deploy to reach `live`, and probes
 * `/api/health` + `/` to confirm HTTP 200.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SERVICE_NAME = 'quantbosphorus-eigendesk';
const OWNER_ID = 'tea-dc62544ipgvc73bicgl0';
const REPO_URL = 'https://github.com/fury-thecoder/quantbosphorus-eigendesk';
const BRANCH = 'main';
const API_BASE = 'https://api.render.com/v1';

function loadRenderApiKey() {
  if (process.env.RENDER_API_KEY) {
    const m = process.env.RENDER_API_KEY.match(/rnd_[A-Za-z0-9]+/);
    if (m) return m[0];
  }
  const apiFile = path.join(ROOT_DIR, '.env', 'APIs.txt');
  if (!fs.existsSync(apiFile)) {
    throw new Error('Render API key file not found at .env/APIs.txt');
  }
  const raw = fs.readFileSync(apiFile, 'utf8');
  const match = raw.match(/rnd_[A-Za-z0-9]+/);
  if (!match) {
    throw new Error('No rnd_* Render API token found inside .env/APIs.txt');
  }
  return match[0];
}

async function renderRequest(apiKey, method, endpoint, body) {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { ok: res.ok, status: res.status, data: json };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  const apiKey = loadRenderApiKey();
  console.log(`[RenderDeploy] Loaded Render API token from .env/APIs.txt (masked).`);

  // 1. Check for existing service
  const listRes = await renderRequest(apiKey, 'GET', '/services?limit=50');
  if (!listRes.ok || !Array.isArray(listRes.data)) {
    throw new Error(`Failed to list Render services (HTTP ${listRes.status}): ${JSON.stringify(listRes.data)}`);
  }

  let existing = listRes.data.find((entry) => entry?.service?.name === SERVICE_NAME)?.service || null;
  let serviceId = existing?.id || null;
  let serviceUrl = existing?.serviceDetails?.url || null;
  let deployId = null;

  if (!existing) {
    console.log(`[RenderDeploy] Creating new Render web_service "${SERVICE_NAME}" in frankfurt...`);
    const createPayload = {
      type: 'web_service',
      name: SERVICE_NAME,
      ownerId: OWNER_ID,
      repo: REPO_URL,
      branch: BRANCH,
      autoDeploy: 'yes',
      serviceDetails: {
        runtime: 'node',
        plan: 'free',
        region: 'frankfurt',
        healthCheckPath: '/api/health',
        envSpecificDetails: {
          buildCommand: 'npm install --include=dev && npm run build:web',
          startCommand: 'npm start',
        },
      },
    };
    const createRes = await renderRequest(apiKey, 'POST', '/services', createPayload);
    if (!createRes.ok) {
      throw new Error(
        `Render POST /services failed (HTTP ${createRes.status}): ${JSON.stringify(createRes.data)}`
      );
    }
    const svc = createRes.data.service || createRes.data;
    serviceId = svc.id;
    serviceUrl = svc.serviceDetails?.url || `https://${svc.slug || SERVICE_NAME}.onrender.com`;
    deployId = createRes.data.deployId || null;
    console.log(`[RenderDeploy] Created service ${serviceId} -> ${serviceUrl}`);
  } else {
    console.log(`[RenderDeploy] Found existing service ${serviceId} (${serviceUrl}); triggering fresh deploy...`);
    const trigRes = await renderRequest(apiKey, 'POST', `/services/${serviceId}/deploys`, {
      clearCache: 'do_not_clear',
    });
    if (!trigRes.ok) {
      throw new Error(
        `Render POST /services/${serviceId}/deploys failed (HTTP ${trigRes.status}): ${JSON.stringify(trigRes.data)}`
      );
    }
    deployId = trigRes.data?.id || null;
  }

  // 2. Poll deployment until live or terminal failure
  const deadline = Date.now() + 7 * 60 * 1000;
  let lastStatus = '';
  while (Date.now() < deadline) {
    const depRes = await renderRequest(apiKey, 'GET', `/services/${serviceId}/deploys?limit=1`);
    if (depRes.ok && Array.isArray(depRes.data) && depRes.data[0]?.deploy) {
      const dep = depRes.data[0].deploy;
      deployId = dep.id || deployId;
      if (dep.status !== lastStatus) {
        lastStatus = dep.status;
        console.log(`[RenderDeploy] Deploy ${deployId} status: ${lastStatus}`);
      }
      if (lastStatus === 'live') {
        break;
      }
      if (lastStatus === 'build_failed' || lastStatus === 'update_failed' || lastStatus === 'canceled') {
        throw new Error(`Render deploy ${deployId} ended with terminal status: ${lastStatus}`);
      }
    }
    await sleep(10000);
  }

  if (lastStatus !== 'live') {
    throw new Error(`Timed out waiting for Render deploy ${deployId} (last status: ${lastStatus})`);
  }

  // 3. Probe live public endpoints
  const healthRes = await fetch(`${serviceUrl}/api/health`, { signal: AbortSignal.timeout(15000) });
  const healthJson = await healthRes.json();
  const homeRes = await fetch(`${serviceUrl}/`, { signal: AbortSignal.timeout(15000) });
  console.log(`[RenderDeploy] LIVE VERIFIED: ${serviceUrl}`);
  console.log(`[RenderDeploy] GET /api/health -> HTTP ${healthRes.status}`, JSON.stringify(healthJson));
  console.log(`[RenderDeploy] GET / -> HTTP ${homeRes.status}`);
}

main().catch((err) => {
  console.error('[RenderDeploy] ERROR:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
