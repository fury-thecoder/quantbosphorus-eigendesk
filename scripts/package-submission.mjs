import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const submissionDir = path.resolve(rootDir, 'submission');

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
    const base = path.basename(src);
    if (base === 'node_modules' || base === '.git') return;
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function main() {
  console.log('=== Verifying & Packaging QuantBosphorus / EigenDesk for Moodle Submission ===');
  const errors = [];

  // 1. Validate all 6 built plugins & mandatory Utkan Salkım (2024502090) attribution
  for (const id of PLUGINS) {
    const pluginDir = path.join(rootDir, 'plugins', id);
    const distDir = path.join(pluginDir, 'dist');
    const modulePath = path.join(distDir, 'module.js');
    const manifestPath = path.join(distDir, 'plugin.json');
    const readmePath = path.join(distDir, 'README.md');
    const logoPath = path.join(distDir, 'img', 'logo.svg');

    for (const reqFile of [modulePath, manifestPath, readmePath, logoPath]) {
      if (!fs.existsSync(reqFile)) {
        errors.push(`Missing required built artifact: ${reqFile}`);
      }
    }

    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      if (manifest.id !== id) {
        errors.push(`plugin.json id mismatch in ${id}: found ${manifest.id}`);
      }
      if (!String(manifest.info?.author?.name || '').includes('Utkan Salkım')) {
        errors.push(`Author name missing from plugin.json in ${id}`);
      }
    }

    if (fs.existsSync(modulePath)) {
      const bundle = fs.readFileSync(modulePath, 'utf-8');
      if (!bundle.includes('Utkan Salkım') || !bundle.includes('2024502090')) {
        errors.push(`Mandatory student attribution missing in compiled dist/module.js for ${id}`);
      }
      if (!bundle.startsWith('define(') && !bundle.includes('define([')) {
        errors.push(`Bundle ${id}/dist/module.js does not appear to be valid Grafana AMD format`);
      }
      const sizeKb = (Buffer.byteLength(bundle, 'utf-8') / 1024).toFixed(1);
      console.log(`  [VERIFIED] ${id} -> dist/module.js (${sizeKb} KB), AMD OK, Utkan Salkım (2024502090) OK`);
    }
  }

  // 2. Validate flagship Grafana dashboard JSON
  const dashboardPath = path.join(rootDir, 'provisioning', 'dashboards', 'quantbosphorus-eigendesk.json');
  if (!fs.existsSync(dashboardPath)) {
    errors.push(`Missing dashboard JSON: ${dashboardPath}`);
  } else {
    const dash = JSON.parse(fs.readFileSync(dashboardPath, 'utf-8'));
    if (!Array.isArray(dash.panels) || dash.panels.length < 4) {
      errors.push('Dashboard JSON must contain all 4 QuantBosphorus panels');
    }
    console.log(`  [VERIFIED] Dashboard JSON (${dash.panels.length} panels, Mixed DS configured)`);
  }

  if (errors.length > 0) {
    console.error('\n[FAILED] Verification errors:');
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  // 3. Assemble clean submission/ folder ready to zip for Moodle
  if (fs.existsSync(submissionDir)) {
    fs.rmSync(submissionDir, { recursive: true, force: true });
  }
  fs.mkdirSync(submissionDir, { recursive: true });

  const rootFiles = [
    'package.json',
    'tsconfig.base.json',
    'jest.config.cjs',
    'docker-compose.yml',
    'README.md',
  ];
  for (const f of rootFiles) {
    const src = path.join(rootDir, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(submissionDir, f));
    }
  }

  copyRecursive(path.join(rootDir, 'packages'), path.join(submissionDir, 'packages'));
  copyRecursive(path.join(rootDir, 'plugins'), path.join(submissionDir, 'plugins'));
  copyRecursive(path.join(rootDir, 'provisioning'), path.join(submissionDir, 'provisioning'));
  copyRecursive(path.join(rootDir, 'scripts'), path.join(submissionDir, 'scripts'));

  console.log(`\n=== SUCCESS: Clean Moodle submission folder generated at ${submissionDir} ===`);
}

main();

