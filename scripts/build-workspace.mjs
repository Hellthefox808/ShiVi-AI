/**
 * Deterministic Topological Workspace Builder (Zero-Cycle 6-Wave DAG)
 *
 * Solves TS6059 ("not under 'rootDir'") on fresh clones (GitHub Actions / Vercel) where
 * workspace packages import `@shivi/*` without declaring every internal edge in package.json.
 * Computes the exact dependency order from actual `src/` imports and builds wave-by-wave so
 * every dependency's `dist/index.d.ts` exists before any consumer compiles.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const roots = ['packages', 'services', 'workers', 'domains', 'apps', 'frontend/apps', 'frontend/packages'];
const pkgs = new Map();

for (const r of roots) {
  if (!fs.existsSync(r)) continue;
  for (const e of fs.readdirSync(r, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = path.join(r, e.name).replace(/\\/g, '/');
    const pj = path.join(dir, 'package.json');
    if (!fs.existsSync(pj)) continue;
    const manifest = JSON.parse(fs.readFileSync(pj, 'utf8'));
    if (manifest.scripts?.build) {
      pkgs.set(manifest.name, { dir, name: manifest.name, deps: new Set() });
    }
  }
}

function walkTs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkTs(p, out);
    else if (e.name.endsWith('.ts') || e.name.endsWith('.tsx')) out.push(p);
  }
  return out;
}

for (const [name, info] of pkgs) {
  for (const f of walkTs(path.join(info.dir, 'src'))) {
    const txt = fs.readFileSync(f, 'utf8');
    for (const m of txt.matchAll(/(?:from\s+|import\s*\(\s*)['"](@shivi\/[^'"/]+)/g)) {
      const dep = m[1];
      if (dep !== name && pkgs.has(dep)) info.deps.add(dep);
    }
  }
}

const indeg = new Map();
const rdeps = new Map();
for (const name of pkgs.keys()) {
  indeg.set(name, 0);
  rdeps.set(name, []);
}
for (const [name, info] of pkgs) {
  for (const dep of info.deps) {
    indeg.set(name, indeg.get(name) + 1);
    rdeps.get(dep).push(name);
  }
}

const remaining = new Set(pkgs.keys());
const waves = [];
while (remaining.size > 0) {
  const wave = [...remaining].filter((n) => indeg.get(n) === 0).sort();
  if (wave.length === 0) {
    console.error('BUILD_DAG_CYCLE:', [...remaining]);
    process.exit(1);
  }
  waves.push(wave);
  for (const n of wave) {
    remaining.delete(n);
    for (const dependent of rdeps.get(n)) {
      indeg.set(dependent, indeg.get(dependent) - 1);
    }
  }
}

const concurrency = process.env.BUILD_CONCURRENCY || '4';
console.log(`Building ${pkgs.size} workspace packages across ${waves.length} topological waves (concurrency=${concurrency})...`);

for (let i = 0; i < waves.length; i++) {
  const waveDirs = waves[i].map((n) => `./${pkgs.get(n).dir}`);
  console.log(`\n[Wave ${i + 1}/${waves.length}] ${waveDirs.length} package(s)`);
  // Chunk filter args (max 25 per spawn) to stay well under Windows cmd.exe 8191-char limit
  for (let offset = 0; offset < waveDirs.length; offset += 25) {
    const chunk = waveDirs.slice(offset, offset + 25);
    const filterArgs = chunk.flatMap((d) => ['--filter', d]);
    const res = spawnSync(
      'pnpm',
      [...filterArgs, `--workspace-concurrency=${concurrency}`, 'run', 'build'],
      { stdio: 'inherit', shell: process.platform === 'win32' }
    );
    if (res.status !== 0) {
      console.error(`Build failed in wave ${i + 1} (offset ${offset}, exit ${res.status}).`);
      process.exit(res.status ?? 1);
    }
  }
}

console.log(`\nBUILD_WORKSPACE_OK: ${pkgs.size} packages compiled across ${waves.length} waves.`);
