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

test('R4.8 release manifest has unique cache URLs and the exact declared resource count', () => {
  const manifest = release();
  const urls = manifest.assets.resources.map(item => item.url);
  assert.equal(manifest.version, '9.4.4');
  assert.equal(manifest.displayVersion, 'V9.4.4');
  assert.equal(manifest.release, 'R4.8');
  assert.equal(manifest.workerBuild, '9.4.4-r48');
  assert.equal(manifest.workerProtocol, 12, 'the established Worker protocol remains compatible');
  assert.equal(manifest.cacheName, 'bakry-erp-local-v944-r48');
  assert.equal(manifest.sqliteRuntimeCache, 'bakry-sqlite-runtime-3.55.0-r48');
  assert.equal(manifest.invoiceVersion, 'V9.4.4');
  assert.equal(manifest.assets.resourceCount, 316);
  assert.equal(urls.length, 316);
  assert.equal(new Set(urls).size, urls.length, 'exact duplicate URLs must never ship');
  for (const forbidden of [
    './js/platform/apply-initial-route.js',
    './js/platform/error-capture.js',
    './js/platform/initial-route-bootstrap.js',
    './css/cairo.css',
    './css/all.min.css',
    './js/xlsx.full.min.js'
  ]) {
    assert.equal(urls.filter(url => url === forbidden).length, 1, `${forbidden} must occur exactly once`);
  }
});

test('R4.8 release manifest CI validator verifies every local resource and SHA-256', () => {
  const output = execFileSync(process.execPath, [
    path.join(root, 'scripts/release/prepare-release-manifest.mjs'), '--check'
  ], { cwd: root, encoding: 'utf8' });
  assert.match(output, /Validated V9\.4\.4 \(R4\.8\)/);
  assert.match(output, /duplicateUrlsRemoved=0/);
  assert.match(output, /all resource paths exist and SHA-256 values match/);
});

test('R4.8 checks manifest structure before enabling update and reserves 100% for a ready cache', () => {
  const updater = read('js/platform/release-updater.js');
  assert.match(updater, /function validateManifestForUpdate\(manifest\)/);
  assert.match(updater, /Number\(manifest\.assets\.resourceCount\) !== resources\.length/);
  assert.match(updater, /seen\.has\(url\)/);
  assert.match(updater, /setProgress\(Math\.min\(99, Number\(progress\.percent\)/);
  assert.ok(updater.indexOf("if (ready.type !== 'ready'") < updater.indexOf("setProgress(100, 'اكتمل تنزيل والتحقق من جميع الملفات.')"));
  assert.doesNotMatch(updater, /registration\.update\s*\(/, 'automatic update checks remain outside app startup and Reload');
});

test('R4.8 preserves the explicit migration bridge required by installed R4.6 clients', () => {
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
  assert.match(worker, /const MIGRATION_RELEASE = 'V9\.4\.4'/);
  assert.match(worker, /const DEFAULT_CACHE_NAME = 'bakry-erp-migration-staging-r1'/);
  assert.doesNotMatch(worker, /const DEFAULT_CACHE_NAME = 'bakry-erp-local-v/);
});
