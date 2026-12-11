import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

const EXPECTED = {
  'independent-api-repository/auth-token.js': '27dc47ab22bdc8804a715296d66861a05c2d62fe05cd5a9ee230f5e2ad34aca7',
  'independent-api-repository/tenant-auth-schema.js': '07e39d1190055d0ea52f35f210fef2ae18f12807ab7344da6d6fb2747ed6bfa6',
  'independent-api-repository/cloudflare-worker.js': '8278cc0d93925bcdb573b2de5ec21a644003a1226e04ce9679b4f80a86235d74'
};

const root = new URL('../../', import.meta.url);
for (const file of Object.keys(EXPECTED)) {
  test(`cloud authentication backend file ${file} remains unchanged`, () => {
    const bytes = fs.readFileSync(new URL(file, root));
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(hash, EXPECTED[file]);
  });
}

test('local session sharing is isolated to local mode and does not expose cloud credentials', () => {
  const auth = fs.readFileSync(new URL('js/modules/auth.js', root), 'utf8');
  const controller = fs.readFileSync(new URL('js/modules/auth-login-controller.js', root), 'utf8');
  const bootstrap = fs.readFileSync(new URL('js/platform/auth-state-bootstrap.js', root), 'utf8');
  const localSession = fs.readFileSync(new URL('js/platform/local-session-coordinator.js', root), 'utf8');
  const sessionCoordinator = fs.readFileSync(new URL('js/platform/auth-session-coordinator.js', root), 'utf8');
  assert.match(auth, /BakryLocalSession\?\.read/);
  assert.match(auth, /BakryLocalSession\?\.write/);
  assert.match(auth, /BakryLocalSession\?\.clear/);
  assert.match(controller, /BakryLocalSession\?\.begin\?\.\(role\)/);
  assert.match(bootstrap, /bakry_local_shared_session_v1/);
  assert.match(localSession, /localStorage\.setItem\(KEY/);
  assert.match(localSession, /mode !== 'cloud'/);
  assert.doesNotMatch(localSession, /bakry_tenant_token|refresh_token|Authorization/);
  assert.match(sessionCoordinator, /localStorage\.removeItem\('bakry_local_shared_session_v1'\)/);
});


test('V9.3.43 leaves tenant login, refresh, and authorization middleware byte-identical to V9.3.42', () => {
  const server = fs.readFileSync(new URL('independent-api-repository/server.js', root), 'utf8');
  const slices = [
    ["  app.post('/api/auth/tenant-login'", "  app.post('/api/auth/tenant-refresh'", '5cb80777e6d273c7c4502f4d3c6861be1085669a2c19bb17be4dc0740ed12c99'],
    ["  app.post('/api/auth/tenant-refresh'", "  app.post('/api/auth/tenant-activity'", '5975681024d0ce69baa7038ae095779e677197d35d00c025a5a7d5e3b1efe778'],
    ['  async function requireTenant(req, res, next) {', '  function requireRoles(', '62ce02f7c58868d055be0dd677f407c7a721634e593aa8e35d115c8178df8920']
  ];
  for (const [startMarker, endMarker, expected] of slices) {
    const start = server.indexOf(startMarker);
    assert.notEqual(start, -1, `Missing authentication section: ${startMarker}`);
    const end = server.indexOf(endMarker, start);
    assert.ok(end > start, `Missing authentication boundary: ${endMarker}`);
    const hash = crypto.createHash('sha256').update(server.slice(start, end)).digest('hex');
    assert.equal(hash, expected);
  }
});
