/**
 * Frontend Entry Consolidation & Parity Check
 * Verifies:
 *   1. root `index.html` === `public/index.html`
 *   2. `frontend/apps/web/public/deal-workspace.html` === `public/deal-workspace.html`
 *   3. `index.html` links `/workspace`
 *   4. `deal-workspace.html` avoids hardcoded localhost/innerHTML
 *   5. `vercel.json` excludes /api/, /livez, /readyz, /health, /deal-workspace.html from SPA catch-all
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../../..');
const read = (rel) => fs.readFileSync(path.join(root, rel));
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const errors = [];

const rootIndex = read('index.html');
const publicIndex = read('public/index.html');
if (sha(rootIndex) !== sha(publicIndex)) {
  errors.push('index.html and public/index.html have drifted apart.');
}
if (!rootIndex.toString('utf8').includes('href="/workspace"')) {
  errors.push('index.html main nav must link to /workspace.');
}

const srcWorkspace = read('frontend/apps/web/public/deal-workspace.html');
const distWorkspacePath = path.join(root, 'public/deal-workspace.html');
if (!fs.existsSync(distWorkspacePath)) {
  errors.push('public/deal-workspace.html is missing (run pnpm --filter @shivi/app-web run build).');
} else if (sha(srcWorkspace) !== sha(fs.readFileSync(distWorkspacePath))) {
  errors.push('public/deal-workspace.html drifted from frontend/apps/web/public/deal-workspace.html.');
}

const workspaceHtml = srcWorkspace.toString('utf8');
if (/localhost:\d+/i.test(workspaceHtml) || /127\.0\.0\.1:\d+/i.test(workspaceHtml)) {
  errors.push('deal-workspace.html must not hardcode localhost URLs.');
}
if (/\.innerHTML\s*=/.test(workspaceHtml)) {
  errors.push('deal-workspace.html must not assign innerHTML.');
}

const vercel = JSON.parse(read('vercel.json').toString('utf8'));
const catchAll = vercel.rewrites?.find((r) => r.destination === '/index.html');
if (
  !catchAll ||
  !catchAll.source.includes('api/') ||
  !catchAll.source.includes('livez') ||
  !catchAll.source.includes('readyz') ||
  !catchAll.source.includes('deal-workspace')
) {
  errors.push('vercel.json SPA rewrite must exclude /api/, /livez, /readyz, and /deal-workspace.html.');
}
if (vercel.cleanUrls === true && vercel.rewrites?.some((r) => String(r.destination).endsWith('.html'))) {
  errors.push('vercel.json cleanUrls:true conflicts with .html rewrite destinations (causes 404 on Vercel).');
}
if (!fs.existsSync(path.join(root, 'public/favicon.svg')) || !fs.existsSync(path.join(root, 'public/favicon.ico'))) {
  errors.push('public/favicon.svg and public/favicon.ico must both exist.');
}

if (errors.length > 0) {
  console.error('ENTRY_PARITY_FAILED:', errors);
  process.exit(1);
}

console.log(
  JSON.stringify({
    status: 'OK',
    indexSha256: sha(rootIndex).slice(0, 16),
    workspaceSha256: sha(srcWorkspace).slice(0, 16),
    workspaceLinkedFromNav: true,
    vercelExcludesApiAndProbes: true,
  })
);
