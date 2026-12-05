import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const webpack = require('webpack');
const { createPluginWebpackConfig } = require('./webpack.plugin.base.cjs');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const PLUGINS = [
  'utkansalkim-quantbosphorus-datasource',
  'utkansalkim-eigendesk3d-panel',
  'utkansalkim-lobmicrostructure-panel',
  'utkansalkim-markettopology-panel',
  'utkansalkim-quantlabai-panel',
  'utkansalkim-derivativesflow-panel',
];

async function buildPlugin(pluginId) {
  const pluginDir = path.resolve(rootDir, 'plugins', pluginId);
  const config = createPluginWebpackConfig(pluginDir);

  return new Promise((resolve, reject) => {
    webpack(config, (err, stats) => {
      if (err) {
        return reject(err);
      }
      if (stats.hasErrors()) {
        const info = stats.toJson({ errors: true, warnings: false });
        console.error(`\n[ERROR] Failed to build ${pluginId}:`);
        for (const e of info.errors || []) {
          console.error(e.message || e);
        }
        return reject(new Error(`Build failed for ${pluginId}`));
      }
      const info = stats.toJson({ assets: true, timings: true });
      const moduleAsset = (info.assets || []).find((a) => a.name === 'module.js');
      const kb = moduleAsset ? (moduleAsset.size / 1024).toFixed(1) : '?';
      console.log(`[OK] Built ${pluginId} -> dist/module.js (${kb} KB) in ${info.time} ms`);
      resolve();
    });
  });
}

async function main() {
  console.log('=== Building QuantBosphorus / EigenDesk 6-Plugin Grafana Suite ===');
  for (const pluginId of PLUGINS) {
    await buildPlugin(pluginId);
  }
  console.log('=== All 6 Grafana plugins built successfully! ===');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

