import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const root=resolve(process.cwd(),'..');
const read=path=>readFile(resolve(root,path),'utf8');
test('Owner PWA has an independent id, start URL, scope and service worker',async()=>{
 const m=JSON.parse(await read('owner.manifest.webmanifest'));
 const localManifest=JSON.parse(await read('owner-app/manifest.webmanifest'));
 const sw=await read('owner-app/sw.js');
 assert.equal(m.id,'/Bakry-erp/owner-app/cloud'); assert.equal(m.scope,'/Bakry-erp/owner-app/'); assert.match(m.start_url,/^\/Bakry-erp\/owner-app\/\?view=cloud/);
 assert.equal(localManifest.id,'/Bakry-erp/owner-app/local.html'); assert.match(localManifest.start_url,/owner-app\/local\.html/);
 assert.match(sw,/bakry-owner-pwa-v9389-r5/); assert.match(sw,/self\.registration\.scope/);
 assert.doesNotMatch(sw,/bakry-erp-local-v/);
});
test('Legacy owner URL redirects to the isolated owner app',async()=>{
 const html=await read('owner.html');
 assert.match(html,/owner-app\//); assert.match(html,/location\.replace/); assert.doesNotMatch(html,/rel=[\"']manifest[\"']/i); assert.doesNotMatch(html,/serviceWorker\.register/);
});
test('Owner login fields use the requested independent text directions',async()=>{
 const html=await read('owner-app/index.html');
 assert.match(html,/owner-identity-value[^>]+dir="rtl"/); assert.match(html,/id="owner-password"[^>]+dir="ltr"/);
});
test('Cloud and local owner workspaces are separate view containers',async()=>{
 const html=await read('owner-app/index.html'); const local=await read('owner-app/local.html');
 assert.match(html,/id="cloud-admin-view"/); assert.doesNotMatch(html,/id="local-admin-view"/);
 assert.match(local,/id="local-admin-view"/); assert.doesNotMatch(local,/cloud-admin-view|api-client|subscriptions-controller/);
});
test('Local registry verifies signed codes and uses a separate owner database',async()=>{
 const js=await read('js/owner/local-license-registry.js');
 assert.match(js,/bakry-owner-local-license-registry-v1/); assert.match(js,/crypto\.subtle\.verify/);
 assert.match(js,/byTokenFingerprint/); assert.doesNotMatch(js,/PRIVATE KEY|createSign|sign\(/);
});
test('Local license manager has an independent per-device Admin password gate and password change flow',async()=>{
 const html=await read('owner-app/local.html'); const js=await read('js/owner/local-license-registry.js');
 assert.match(html,/id=\"local-manager-gate\"/); assert.match(html,/value=\"Admin\"/);
 assert.match(js,/DB_VERSION = 3/); assert.match(js,/local-admin-v2/); assert.match(js,/BOOTSTRAP_HASH/); assert.match(js,/PBKDF2_ITERATIONS = 310000/); assert.match(js,/owner_local_auth/);
 assert.match(js,/async function changeLocalPassword/); assert.match(js,/localManagerUnlocked/);
 assert.doesNotMatch(js,/bakry_owner_token|bakry_tenant_token/);
});
test('Owner license management is registered as a read-only SQLite page binding',async()=>{
 const bindings=await read('js/data/sqlite-page-repository-bindings.js');
 const catalog=await read('js/data/sqlite-business-module-catalog.js');
 assert.match(bindings,/owner-license-management/); assert.match(bindings,/modules: \['local-licenses'\]/);
 assert.match(catalog,/schema-ready-runtime-write-disabled/);
});
