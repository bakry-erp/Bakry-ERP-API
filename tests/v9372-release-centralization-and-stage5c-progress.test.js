import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('V9.3.88 is owned by one central frontend release source', () => {
  const release = read('js/core/app-release.js');
  assert.match(release, /const RELEASE_VERSION = 'V9\.3\.93'/);
  assert.match(release, /document\.querySelectorAll\('\.sidebar-build-version \[data-app-release\]'\)/);
  assert.match(release, /meta\.content = RELEASE_VERSION\.slice\(1\)/);
  for (const page of ['index.html', 'owner-app/index.html', 'sqlite-test.html']) {
    const html = read(page);
    assert.match(html, page === 'owner-app/index.html' ? /meta name="bakry-owner-app-version" content="pending"/ : /meta name="bakry-app-version" content="pending"/);
    if (page === 'index.html') {
      assert.equal((html.match(/data-app-release/g) || []).length, 1);
      assert.ok(html.indexOf('sidebar-build-version') < html.indexOf('data-app-release'));
      assert.doesNotMatch(html, /app-release-badge|app-release-footer/);
    } else {
      assert.doesNotMatch(html, /data-app-release|app-release-badge|إصدار البرنامج/);
    }
    assert.match(html, page === 'owner-app/index.html' ? /assets\/js\/owner\/owner-release\.js\?v=1\.2\.0-r3/ : /js\/core\/app-release\.js\?v=9\.3\.93/);
    assert.doesNotMatch(html, /APP\s+V9\.3\.(?:6[0-9]|7[0-1])/);
  }
  const main = read('index.html');
  assert.doesNotMatch(main, /id=\"settings-page\"[\s\S]*?data-app-release/);
  assert.doesNotMatch(main, /app-release-footer/);
});

test('app release script updates only the sidebar marker and metadata from the same value', () => {
  const release = read('js/core/app-release.js');
  assert.match(release, /RELEASE_VERSION/);
  assert.match(release, /window\.BakryAppRelease = Object\.freeze\(\{ version: RELEASE_VERSION \}\)/);
  assert.match(release, /root\.dataset\.releaseVersion = RELEASE_VERSION/);
  assert.doesNotMatch(release, /document\.documentElement\.dataset\.appRelease/);
  assert.doesNotMatch(release, /content\s*\|\|\s*'V9\.3\./);
});

test('service worker cache is advanced and preloads the current shared release assets', () => {
  const sw = read('sw.js');
  assert.match(sw, /bakry-erp-local-v9393-r31/);
  assert.match(sw, /sqlite-test\.html/);
  assert.match(sw, /sqlite-stage5c-legacy-audit\.js\?v=9\.3\.78/);
  assert.match(sw, /app-release\.js\?v=9\.3\.93/);
  assert.match(sw, /sqlite-diagnostics\.css\?v=9\.3\.88/);
});

test('Stage 5C renders an actual determinate progress bar and elapsed/no-progress status', () => {
  const html = read('sqlite-test.html');
  const css = read('css/sqlite-diagnostics.css');
  const stage5c = read('js/data/sqlite-stage5c-legacy-audit.js');
  assert.match(html, /<progress id="stage5c-progress-bar" max="100" value="0"/);
  assert.match(html, /stage5c-progress-percent/);
  assert.match(html, /stage5c-progress-elapsed/);
  assert.match(stage5c, /function updateProgress\(/);
  assert.match(stage5c, /setInterval\(/);
  assert.match(stage5c, /لم يصل تحديث تقدم منذ/);
  assert.match(stage5c, /تم فحص \$\{scanProcessed/);
  assert.match(css, /#stage5c-progress-bar/);
});

test('Stage 5C exposes specific phases and preserves readonly-only source access', () => {
  const stage5c = read('js/data/sqlite-stage5c-legacy-audit.js');
  assert.match(stage5c, /التحقق من تقرير Stage 4/);
  assert.match(stage5c, /التحقق من نقطة استكمال Stage 5B/);
  assert.match(stage5c, /فتح قاعدة Brave للقراءة فقط/);
  assert.match(stage5c, /جرد السجلات والعلاقات التشغيلية/);
  assert.match(stage5c, /إنشاء تقرير Stage 5C/);
  assert.match(stage5c, /businessDataMutated: false/);
  assert.match(stage5c, /sourceDatabaseMutated: false/);
  assert.doesNotMatch(stage5c, /objectStore\.(put|add|delete|clear)\(/);
});


test('central release script updates the metadata and the single sidebar release label at runtime', () => {
  const meta = { content: 'pending' };
  const labels = Array.from({ length: 1 }, () => ({ textContent: 'جارٍ التحميل', attributes: {}, setAttribute(key, value) { this.attributes[key] = value; } }));
  const rootElement = { textContent: '<body><main id="app-wrapper">APP CONTENT</main></body>', dataset: {} };
  const bodyElement = { textContent: 'BODY CONTENT' };
  const windowObject = {};
  const documentObject = {
    querySelector(selector) { assert.equal(selector, 'meta[name="bakry-app-version"]'); return meta; },
    querySelectorAll(selector) {
      assert.equal(selector, '.sidebar-build-version [data-app-release]');
      // Simulate native querySelectorAll: <html> would match if code assigned
      // data-app-release to documentElement.
      return rootElement.dataset.appRelease ? [rootElement, ...labels] : labels;
    },
    documentElement: rootElement,
    body: bodyElement
  };
  vm.runInNewContext(read('js/core/app-release.js'), { document: documentObject, window: windowObject });
  assert.equal(meta.content, '9.3.93');
  assert.equal(rootElement.dataset.releaseVersion, 'V9.3.93');
  assert.equal(rootElement.dataset.appRelease, undefined);
  assert.match(rootElement.textContent, /APP CONTENT/);
  assert.equal(bodyElement.textContent, 'BODY CONTENT');
  assert.equal(windowObject.BakryAppRelease.version, 'V9.3.93');
  assert.ok(labels.every(label => label.textContent === 'V9.3.93'));
});

test('Stage 5C shows the exact safe preflight failure instead of remaining indefinitely on a generic spinner', async () => {
  const elements = new Map();
  const makeElement = id => {
    const element = {
      id, textContent: '', disabled: false, value: 0, className: '',
      listeners: {}, attributes: {},
      addEventListener(name, callback) { this.listeners[name] = callback; },
      setAttribute(name, value) { this.attributes[name] = value; },
      classList: { add() {}, remove() {}, toggle() {} }
    };
    elements.set(id, element);
    return element;
  };
  for (const id of ['stage5c-run','stage5c-export','stage5c-status','stage5c-output','stage5c-progress-bar','stage5c-progress-label','stage5c-progress-percent','stage5c-progress-detail','stage5c-progress-elapsed']) makeElement(id);
  const progressPanel = { classList: { add() {}, remove() {}, toggle() {} } };
  const windowObject = { BakryAppRelease: { version: 'V9.3.91' } };
  const documentObject = {
    getElementById(id) { return elements.get(id) || null; },
    querySelector(selector) { return selector === '.stage5c-progress' ? progressPanel : null; }
  };
  const localStorage = { getItem() { return null; }, setItem() {} };
  const context = { window: windowObject, document: documentObject, localStorage, setInterval, clearInterval, Date, Math, Number, String, Array, Map, Set, Promise, JSON, Error, Blob, URL, navigator: {} };
  vm.runInNewContext(read('js/data/sqlite-stage5c-legacy-audit.js'), context);
  const report = await windowObject.BakrySQLiteStage5CLegacyAudit.run();
  assert.equal(report.reportStatus, 'blocked');
  assert.match(report.error, /ملفات الفحص السابقة غير محملة/);
  assert.equal(report.businessDataMutated, false);
  assert.equal(elements.get('stage5c-progress-bar').value, 1);
  assert.match(elements.get('stage5c-progress-label').textContent, /التحقق من ملفات الفحص/);
  assert.match(elements.get('stage5c-status').textContent, /توقف Stage 5C بأمان/);
  assert.equal(elements.get('stage5c-export').disabled, false);
});
