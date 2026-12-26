/**
 * Frontend Entry Consolidation & Parity Check
 * Verifies root index.html === public/index.html (zero drift while preserving legacy files),
 * confirms deal-workspace.html avoids hardcoded localhost/innerHTML, and ensures vercel.json
 * preserves API/health/readiness routes instead of swallowing errors into SPA HTML.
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

const workspaceHtml = read('frontend/apps/web/public/deal-workspace.html').toString('utf8');
if (/localhost:\d+/i.test(workspaceHtml) || /127\.0\.0\.1:\d+/i.test(workspaceHtml)) {
  errors.push('deal-workspace.html must not hardcode localhost URLs.');
}
if (/\.innerHTML\s*=/.test(workspaceHtml)) {
  errors.push('deal-workspace.html must not assign innerHTML.');
}

const vercel = JSON.parse(read('vercel.json').toString('utf8'));
const catchAll = vercel.rewrites?.find((r) => r.destination === '/index.html');
if (!catchAll || !catchAll.source.includes('api/') || !catchAll.source.includes('livez') || !catchAll.source.includes('readyz')) {
  errors.push('vercel.json SPA rewrite must exclude /api/, /livez, and /readyz.');
}

if (errors.length > 0) {
  console.error('ENTRY_PARITY_FAILED:', errors);
  process.exit(1);
}

console.log(
  JSON.stringify({
    status: 'OK',
    indexSha256: sha(rootIndex).slice(0, 16),
    dealWorkspaceChecked: true,
    vercelExcludesApiAndProbes: true,
  })
);
