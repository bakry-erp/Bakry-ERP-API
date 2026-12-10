import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('sales invoice footers use the central application release version', () => {
  const sales = read('js/modules/sales.js');
  const index = read('index.html');
  const sw = read('sw.js');
  assert.equal((sales.match(/window\.BakryAppRelease\?\.version/g) || []).length, 2);
  assert.doesNotMatch(sales, /Hossam Hamaki\s*\|\s*v3\.2\.0/i);
  assert.match(index, /js\/modules\/sales\.js\?v=9\.3\.97-r41/);
  assert.match(sw, /\.\/js\/modules\/sales\.js\?v=9\.3\.97-r41/);
  assert.match(index, /js\/core\/app-release\.js\?v=9\.3\.97-r41/);
});
