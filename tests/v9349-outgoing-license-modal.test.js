import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const html = read('index.html');
const moduleSource = read('js/modules/outgoing-register.js');
const css = read('css/outgoing-register.css');
const sw = read('sw.js');

function outgoingModalMarkup() {
  const start = html.indexOf('<div id="outgoing-modal"');
  const end = html.indexOf('    <!-- ================= MODALS & POPUPS ================= -->', start);
  assert.ok(start >= 0 && end > start, 'outgoing modal markup must exist');
  return html.slice(start, end);
}

test('outgoing record form fields follow the approved order and require a license number', () => {
  const modal = outgoingModalMarkup();
  const ids = [...modal.matchAll(/id="(outgoing-[a-z]+)"/g)].map(match => match[1]);
  const expected = [
    'outgoing-name', 'outgoing-nid', 'outgoing-trader', 'outgoing-license',
    'outgoing-chassis', 'outgoing-motor', 'outgoing-number', 'outgoing-date', 'outgoing-authority'
  ];
  const actual = expected.filter(id => ids.includes(id));
  assert.deepEqual(actual, expected);
  assert.match(modal, /id="outgoing-license"[^>]*maxlength="80"/);
  assert.match(modal.match(/<input id="outgoing-license"[^>]*>/)?.[0] || '', /\brequired\b/);
});

test('outgoing table and immediate search include the license number', () => {
  assert.match(html, /بحث فوري بالاسم أو الرقم القومي أو رقم الرخصة أو الشاسيه أو الموتور/);
  assert.match(html, /<th>رقم الرخصة<\/th>/);
  assert.match(moduleSource, /'licenseNumber'/);
  assert.match(moduleSource, /fields\.some\(\(\[key\]\) => !record\[key\]\)/);
  assert.match(moduleSource, /searchableFields\s*=\s*\[[^\]]*'licenseNumber'/);
  assert.match(moduleSource, /record\.licenseNumber/);
});

test('outgoing modal uses a centered SVG close control and accessible dialog semantics', () => {
  const modal = outgoingModalMarkup();
  assert.match(modal, /role="dialog" aria-modal="true" aria-labelledby="outgoing-modal-title"/);
  assert.match(modal, /class="outgoing-close-btn"/);
  assert.match(modal, /<svg viewBox="0 0 40 40"/);
  assert.match(modal, /<circle cx="20" cy="20" r="17"><\/circle>/);
  assert.match(modal, /<path d="M14 14L26 26M26 14L14 26"><\/path>/);
});

test('outgoing modal has bounded viewport sizing, centered close icon and responsive form columns', () => {
  assert.match(css, /#outgoing-modal\.modal-overlay[\s\S]*?align-items:\s*center/);
  assert.doesNotMatch(css.match(/#outgoing-modal\.modal-overlay\s*\{([^}]*)\}/)?.[1] || '', /display\s*:/, 'the hidden class must remain able to hide the modal');
  assert.match(css, /#outgoing-modal \.outgoing-modal-content[\s\S]*?margin:\s*0 auto/);
  assert.match(css, /#outgoing-modal \.outgoing-close-btn[\s\S]*?align-items:\s*center[\s\S]*?justify-content:\s*center/);
  assert.match(css, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(css, /@media \(max-width:\s*640px\)[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)/);
});

test('outgoing register keeps 40-row pagination and updates its cached module and stylesheet', () => {
  assert.match(moduleSource, /pageSize:\s*40/);
  assert.match(html, /js\/modules\/outgoing-register\.js\?v=9\.3\.49/);
  assert.match(html, /css\/outgoing-register\.css\?v=9\.3\.49/);
  assert.match(sw, /bakry-erp-local-v81/);
  assert.match(sw, /outgoing-register\.js\?v=9\.3\.49/);
  assert.match(sw, /outgoing-register\.css\?v=9\.3\.49/);
});
