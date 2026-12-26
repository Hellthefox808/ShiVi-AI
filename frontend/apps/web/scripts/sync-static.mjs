/**
 * Deterministic static asset sync for Vercel root deploy.
 * Single maintained sources:
 *   - root `index.html` -> `public/index.html`
 *   - `frontend/apps/web/public/deal-workspace.html` -> `public/deal-workspace.html`
 */

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../../..');
const publicDir = path.join(root, 'public');
fs.mkdirSync(publicDir, { recursive: true });

fs.copyFileSync(path.join(root, 'index.html'), path.join(publicDir, 'index.html'));
fs.copyFileSync(
  path.join(root, 'frontend/apps/web/public/deal-workspace.html'),
  path.join(publicDir, 'deal-workspace.html')
);

console.log('SYNC_STATIC_OK: public/index.html and public/deal-workspace.html synced from canonical sources.');
