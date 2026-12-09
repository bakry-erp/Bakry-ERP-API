import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = name => fs.readFileSync(path.join(project, name), 'utf8');

test('V9.4.4 local-only runtime blocks every CloudSync network entry point', () => {
  const policy=read('js/platform/local-runtime-policy.js');
  const cloud=read('js/cloud-sync.js');
  const auth=read('js/modules/auth.js');
  const login=read('js/modules/auth-login-controller.js');
  assert.match(policy,/MODE = 'local-only'/);
  for (const method of ['prewarm','configure','restoreSharedSession','refreshSession','restorePairedSession','enablePairedRetry','diagnoseTransportFailure','request','sync','bootstrap','startPolling']) {
    const re=new RegExp(`${method}\\([^]*?localOnlyRuntime\\(\\)`);
    assert.match(cloud,re,`missing local-only guard in ${method}`);
  }
  assert.match(auth,/if \(window\.BakryRuntimePolicy\?\.isLocalOnly\?\.\(\)\) \{/);
  assert.match(login,/const mode=localOnly\?'local':requestedMode/);
});

test('V9.4.4 service worker uses per-resource pre-cache diagnostics and cache-first static files', () => {
  const sw=read('sw.js');
  const registration=read('js/platform/service-worker-registration.js');
  const pwa=read('js/platform/pwa-install.js');
  assert.doesNotMatch(sw,/cache\.addAll\(CORE\)/);
  assert.match(sw,/readyForOffline/);
  assert.match(sw,/REPORT_PATH/);
  assert.match(sw,/requiredFailures/);
  assert.match(sw,/cache\.match\(request/);
  assert.match(sw,/const isNavigation =/);
  assert.match(registration,/active-offline-reused/);
  assert.match(registration,/نوع محتوى sw\.js مفقود أو غير صالح/);
  assert.equal((pwa.match(/async function readPrecacheReport/g)||[]).length,1);
  assert.match(pwa,/BAKRY_GET_PRECACHE_REPORT/);
});

test('V9.4.4 does not fetch SQLite binaries from a remote origin', () => {
  const worker=read('js/data/sqlite-db.dedicated-worker.js');
  const readme=read('vendor/sqlite-wasm/3.55.0/README_REQUIRED_ASSETS_AR.md');
  assert.doesNotMatch(worker,/raw\.githubusercontent\.com|const PACKAGE_BASE\s*=/);
  assert.match(worker,/bundled-local/);
  assert.match(worker,/gitBlobSha1/);
  assert.match(readme,/ملفات SQLite WASM الرسمية المضمنة/);
  assert.match(readme,/3\.55\.0/);
});

test('V9.4.4 central, invoice, bridge and index cache references are aligned', () => {
  assert.match(read('js/core/app-release.js'),/V9\.4\.4/);
  assert.match(read('js/modules/sales.js'),/V9\.4\.4/);
  assert.match(read('js/data/sqlite-runtime-bridge.js'),/9\.4\.4-r48/);
  const html=read('index.html');
  assert.match(html,/bakry-app-version" content="9\.4\.4/);
  assert.match(html,/js\/modules\/sales\.js\?v=9\.4\.4-r48/);
  assert.equal((html.match(/bakry-install-precache-status/g)||[]).length,1);
});


test('V9.4.4 local runtime blocks external and API fetches but allows same-origin app assets', async () => {
  const policySource=read('js/platform/local-runtime-policy.js');
  const calls=[];
  const storage=()=>({setItem(){},removeItem(){},getItem(){return null;}});
  const window={location:{href:'https://erp.example/index.html',origin:'https://erp.example'},fetch:async url=>{calls.push(String(url));return {ok:true};}};
  const document={documentElement:{dataset:{}},addEventListener(){}};
  const sandbox={window,document,location:{hostname:'erp.example',protocol:'https:'},localStorage:storage(),sessionStorage:storage(),URL,Promise,TypeError};
  vm.runInNewContext(policySource,sandbox);
  await assert.rejects(window.fetch('https://api.example.test/api/auth/login'),/local-only mode blocked/);
  await assert.rejects(window.fetch('/api/license/status'),/local-only mode blocked/);
  await window.fetch('/manifest.webmanifest');
  assert.deepEqual(calls,['/manifest.webmanifest']);
});

test('V9.4.4 local CSS font URLs resolve to bundled font files', () => {
  const cairo=read('css/cairo.css');
  const awesome=read('css/all.min.css');
  assert.doesNotMatch(cairo,/cairo_0\.woff2/);
  assert.doesNotMatch(awesome,/fa-brands-400\.(?:woff2|ttf)|fa-v4compatibility\.(?:woff2|ttf)|fa-(?:regular|solid)-400?\.ttf/);
  for (const [file,source] of [['css/cairo.css',cairo],['css/all.min.css',awesome]]) {
    for (const match of source.matchAll(/url\((?:['"]?)([^)'"\s]+)(?:['"]?)\)/g)) {
      const target=match[1];
      if (/^(?:data:|https?:|#)/i.test(target)) continue;
      assert.ok(fs.existsSync(path.resolve(project,path.dirname(file),target)),`${file} references missing asset ${target}`);
    }
  }
});


test('V9.4.4 future-page registration API remains additive and version-aligned', () => {
  const sdk=read('js/data/sqlite-extension-registration.js');
  const html=read('index.html');
  assert.match(sdk,/version: '9\.4\.4'/);
  assert.match(sdk,/registerFeature,/);
  assert.match(sdk,/registerPage,/);
  assert.match(sdk,/status: 'pending-migration'/);
  assert.match(html,/sqlite-extension-registration\.js\?v=9\.4\.4-r48/);
});
