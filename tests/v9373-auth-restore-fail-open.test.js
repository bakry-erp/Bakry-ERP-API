import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('session restoration keeps login visible and has a finite fail-open timeout', () => {
  const bootstrap = fs.readFileSync(path.join(root, 'js/platform/auth-state-bootstrap.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'css/bakry-stability.css'), 'utf8');
  assert.match(bootstrap, /setTimeout\([\s\S]*?80000\)/);
  assert.match(bootstrap, /remove\('bakry-auth-pending'\)/);
  assert.match(bootstrap, /تعذرت استعادة الجلسة تلقائيًا/);
  assert.match(css, /bakry-auth-pending:not\(\.bakry-authenticated\) #login-overlay\s*\{\s*display:none !important/);
  assert.match(css, /body::after[\s\S]*?bakry-auth-restore-spin/);
  assert.doesNotMatch(css, /جارٍ استعادة الجلسة/);
  assert.match(css, /#app-wrapper \{ display:none !important; \}/);
});

test('release and service-worker cache are advanced together', () => {
  const release = fs.readFileSync(path.join(root, 'js/core/app-release.js'), 'utf8');
  const index = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  assert.match(release, /V9\.3\.93/);
  assert.match(index, /auth-state-bootstrap\.js\?v=9\.3\.73/);
  assert.match(index, /bakry-stability\.css\?v=9\.3\.78/);
  assert.match(sw, /bakry-erp-local-v9393-r31/);
});
