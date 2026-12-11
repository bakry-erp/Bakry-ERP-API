import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
function release() { return JSON.parse(read('release.json')); }

test('V9.4.13 R5.7 manifest has unique cache URLs and the exact declared resource count', () => {
  const manifest = release();
  const urls = manifest.assets.resources.map(item => item.url);
  assert.equal(manifest.version, '9.4.13');
  assert.equal(manifest.displayVersion, 'V9.4.13');
  assert.equal(manifest.release, 'R5.7');
  assert.equal(manifest.hotfix, 'HF1');
  assert.equal(manifest.workerBuild, '9.4.13-r57-hf1');
  assert.equal(manifest.workerProtocol, 13);
  assert.equal(manifest.cacheName, 'bakry-erp-local-v9413-r57-hf1');
  assert.equal(manifest.sqliteRuntimeCache, 'bakry-sqlite-runtime-3.55.0-r57-hf1');
  assert.equal(manifest.invoiceVersion, 'V9.4.13');
  assert.equal(manifest.schemaVersion, 8);
  assert.equal(manifest.assets.resourceCount, urls.length);
  assert.equal(new Set(urls).size, urls.length, 'exact duplicate URLs must never ship');
  for (const required of [
    './database/sqlite/schema-v8.sql?v=9.4.13-r57-hf1',
    './js/data/sqlite-json-merge-import.js?v=9.4.13-r57-hf1',
    './js/backup-import-compat.js?v=9.4.13-r57-hf1'
  ]) assert.equal(urls.filter(url => url === required).length, 1, `${required} must occur exactly once`);
  for (const forbidden of ['./js/platform/apply-initial-route.js','./js/platform/error-capture.js','./css/cairo.css','./css/all.min.css']) {
    assert.equal(urls.filter(url => url === forbidden).length, 1, `${forbidden} must occur exactly once`);
  }
});

test('V9.4.13 R5.7 release manifest CI validator verifies every local resource and SHA-256', () => {
  const output = execFileSync(process.execPath, [path.join(root, 'scripts/release/prepare-release-manifest.mjs'), '--check'],
    { cwd: root, encoding: 'utf8' });
  assert.match(output, /Validated V9\.4\.13 \(R5\.7\)/);
  assert.match(output, /duplicateUrlsRemoved=0/);
  assert.match(output, /all resource paths exist and SHA-256 values match/);
});

test('R4.9 manual updater keeps Reload offline and activates only after explicit approval', () => {
  const updater = read('js/platform/release-updater.js');
  assert.match(updater, /function validateManifestForUpdate\(manifest\)/);
  assert.match(updater, /Number\(manifest\.assets\.resourceCount\) !== resources\.length/);
  assert.match(updater, /seen\.has\(url\)/);
  assert.match(updater, /setProgress\(Math\.min\(99, Number\(progress\.percent\)/);
  assert.ok(updater.indexOf("if (ready.type !== 'ready'") < updater.indexOf("setProgress(100, 'اكتمل تنزيل والتحقق من جميع الملفات.')"));
  assert.match(updater, /await registration\.update\(\)/);
  assert.doesNotMatch(updater.slice(updater.indexOf('function init()')), /registration\.update/);
});

test('R4.9 preserves the explicit migration bridge required by installed R4.6 clients', () => {
  const worker = read('sw.js');
  const branch = worker.indexOf("if (message.type === 'BAKRY_ACTIVATE_UPDATE')");
  assert.ok(branch >= 0, 'legacy explicit update message must remain supported');
  const slice = worker.slice(branch, worker.indexOf("\n  }\n});", branch) + 6);
  assert.match(slice, /pendingReport\?\.migrationPending/);
  assert.match(slice, /X-Bakry-Manual-Release-Check/);
  assert.match(slice, /precacheManifest\(manifest/);
  assert.match(slice, /activateCache\(manifest\.cacheName, manifest\)/);
  assert.match(slice, /await self\.skipWaiting\(\)/);
  assert.match(slice, /BAKRY_UPDATE_FAILED/);
  assert.match(worker, /const MIGRATION_RELEASE = 'V9\.4\.13'/, 'the legacy waiting-worker report matches the current target release');
  assert.match(worker, /const DEFAULT_CACHE_NAME = 'bakry-erp-migration-staging-r1'/);
  assert.doesNotMatch(worker, /const DEFAULT_CACHE_NAME = 'bakry-erp-local-v/);
});
