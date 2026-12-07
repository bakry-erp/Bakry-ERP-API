import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('Cloud sync diagnoses transport failure using a read-only unauthenticated health probe', () => {
  const source = read('js/cloud-sync.js');
  const probe = source.slice(source.indexOf('async diagnoseTransportFailure'), source.indexOf('async request(path,options={})'));
  assert.match(probe, /\/api\/health/);
  assert.match(probe, /credentials:'omit'/);
  assert.doesNotMatch(probe, /Authorization|this\.token|refreshSession/);
  assert.match(source, /await this\.diagnoseTransportFailure\(path\)/);
  assert.doesNotMatch(source, /Render/);
});

test('No stale Render text remains in user-facing backup and sync messages', () => {
  assert.doesNotMatch(read('js/modules/settings.js'), /خادم Render/);
  assert.doesNotMatch(read('js/cloud-sync.js'), /Render/);
});

test('Login implementation and JSON import implementation remain outside this fix', () => {
  const auth = read('js/modules/auth-login-controller.js');
  const authModule = read('js/modules/auth.js');
  assert.match(auth, /tenant-login/);
  assert.match(authModule, /CloudSync/);
  const settings = read('js/modules/settings.js');
  assert.match(settings, /_jsonImportProgressUpdate/);
  assert.match(settings, /async _importJson|_importJson:|_jsonImportProgressUpdate/);
});

test('Frontend cache references are bumped for the connection fix', () => {
  assert.match(read('index.html'), /js\/core\/api-config\.js\?v=9\.3\.35/);
  assert.match(read('index.html'), /js\/cloud-sync\.js\?v=9\.3\.55/);
  assert.match(read('index.html'), /js\/modules\/settings\.js\?v=9\.3\.88/);
  assert.match(read('owner-app/index.html'), /assets\/js\/core\/api-config\.js\?v=1\.2\.0-r3/);
  assert.match(read('sw.js'), /bakry-erp-local-v93/);
});
