import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const TARGETS = [
  'packages/quant-core/tsconfig.json',
  'plugins/utkansalkim-quantbosphorus-datasource/tsconfig.json',
  'plugins/utkansalkim-eigendesk3d-panel/tsconfig.json',
  'plugins/utkansalkim-lobmicrostructure-panel/tsconfig.json',
  'plugins/utkansalkim-markettopology-panel/tsconfig.json',
  'plugins/utkansalkim-quantlabai-panel/tsconfig.json',
  'plugins/utkansalkim-derivativesflow-panel/tsconfig.json',
];

const tscJs = path.resolve(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');

for (const rel of TARGETS) {
  const full = path.resolve(rootDir, rel);
  process.stdout.write(`Typechecking ${rel} ... `);
  const res = spawnSync(process.execPath, [tscJs, '-p', full, '--noEmit'], {
    cwd: rootDir,
    stdio: 'pipe',
    encoding: 'utf-8',
  });
  if (res.status !== 0) {
    console.log('FAILED');
    if (res.stdout) console.error(res.stdout);
    if (res.stderr) console.error(res.stderr);
    process.exit(res.status || 1);
  }
  console.log('OK');
}

console.log('=== All TypeScript projects passed strict typechecking! ===');
