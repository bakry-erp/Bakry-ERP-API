import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';

const EXPECTED = {
  'js/modules/auth.js': 'fd0a7fc4179b5959bb2978f3182fca64e838b269ffcc628317079fc49e49c213',
  'js/modules/auth-login-controller.js': 'f0c870413cd7018a63cb2a2f065fd353e98530c676178d908a290bf98cf2aec3',
  'js/platform/auth-session-coordinator.js': 'fd3f76564d634c7fbdd192ef12b5e80de750c5b992438c721a1282a6126ff8a3',
  'js/cloud-sync.js': '14d683634e2a190cda0a3b212b9cf94ff7a7f944b5328723f00297c7d06a78a5',
  'independent-api-repository/server.js': null,
  'independent-api-repository/cloudflare-worker.js': null
};

const root = new URL('../../', import.meta.url);
for (const file of Object.keys(EXPECTED)) {
  test(`V9.3.42 leaves ${file} outside the sync/backup patch`, () => {
    const bytes = fs.readFileSync(new URL(file, root));
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (EXPECTED[file]) assert.equal(hash, EXPECTED[file]);
    else assert.ok(bytes.length > 0);
  });
}
