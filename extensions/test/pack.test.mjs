import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MAX_PACKAGE_BYTES, canonicalJson, canonicalPackageText, listPackagePaths } from '../pack.mjs';

const examplesDir = fileURLToPath(new URL('../examples/', import.meta.url));
const packageDirs = readdirSync(examplesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(examplesDir, entry.name))
  .filter((dir) => readdirSync(dir).includes('manifest.json'));

test('the packaged examples are the ones the design names', () => {
  assert.deepEqual(packageDirs.map((dir) => dir.split('/').at(-1)), ['replace-terms', 'section-tools']);
});

for (const packageDir of packageDirs) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'manifest.json'), 'utf8'));
  const packageFileBytes = readFileSync(join(packageDir, `${manifest.id}.mnext`));
  const packageText = packageFileBytes.toString('utf8');

  test(`${manifest.id}.mnext parses and holds exactly the manifest's scripts and data files, as on disk`, () => {
    const document = JSON.parse(packageText);
    assert.equal(document.format, 1);
    assert.deepEqual(Object.keys(document).sort(), ['files', 'format', 'manifest']);
    const expectedPaths = [
      ...manifest.contributes.commands.map((command) => command.script),
      ...(readdirSync(packageDir).includes('data') ? readdirSync(join(packageDir, 'data')) : []).filter((name) => /^[^/]+\.(md|json|txt)$/.test(name)).map((name) => `data/${name}`),
    ].sort();
    assert.deepEqual(Object.keys(document.files).sort(), expectedPaths);
    assert.deepEqual(listPackagePaths(packageDir, manifest).sort(), expectedPaths);
    for (const path of expectedPaths) {
      assert.equal(document.files[path], readFileSync(join(packageDir, path), 'utf8'), path);
    }
  });

  test(`${manifest.id}.mnext is canonical: re-canonicalising gives identical bytes`, () => {
    const document = JSON.parse(packageText);
    assert.equal(canonicalJson(document), packageText);
    assert.equal(canonicalPackageText(manifest, document.files), packageText);
    assert.ok(!packageText.endsWith('\n'));
    assert.ok(!/[\n\r]\s|":\s|,\s"/.test(packageText.replace(/"(?:[^"\\]|\\.)*"/g, '""')), 'whitespace outside strings');
  });

  test(`${manifest.id}.mnext omits the default products and empty contributions`, () => {
    assert.deepEqual(manifest.products, ['marknode']);
    const packed = JSON.parse(packageText).manifest;
    assert.equal('products' in packed, false);
    assert.deepEqual(Object.keys(packed.contributes).sort(), ['commands', 'menus']);
  });

  test(`${manifest.id}.mnext is under 256 KiB and its SHA-256 is the package hash of the canonical bytes`, () => {
    assert.ok(packageFileBytes.length < MAX_PACKAGE_BYTES);
    const canonicalBytes = Buffer.from(canonicalPackageText(manifest, JSON.parse(packageText).files), 'utf8');
    assert.equal(createHash('sha256').update(packageFileBytes).digest('hex'), createHash('sha256').update(canonicalBytes).digest('hex'));
  });
}

test('canonicalJson sorts keys by UTF-8 byte order, not locale or UTF-16 order', () => {
  // UTF-16 order puts U+1F600 (D83D...) before U+FF5E; UTF-8 byte order puts U+FF5E (EF...) before U+1F600 (F0...).
  assert.equal(canonicalJson({ b: 1, B: 2, a: [{ z: 1, y: '\n' }], '\u{1F600}': 0, '～': 0 }), '{"B":2,"a":[{"y":"\\n","z":1}],"b":1,"～":0,"😀":0}');
});

test('the manifest is normalised like the app: default products and empty contributions omitted', () => {
  const text = canonicalPackageText({
    id: 'a.b', name: 'N', version: '1.0.0', minAppVersion: '2.3.0', products: ['marknode'], permissions: [],
    contributes: { commands: [], menus: {}, templates: [], mindThemes: [], previewStyles: [] },
  }, {});
  assert.equal(text, '{"files":{},"format":1,"manifest":{"contributes":{},"id":"a.b","minAppVersion":"2.3.0","name":"N","permissions":[],"version":"1.0.0"}}');
  const other = canonicalPackageText({ id: 'a.b', name: 'N', version: '1.0.0', minAppVersion: '2.3.0', products: ['marknode', 'docstr'], permissions: [], contributes: {} }, {});
  assert.ok(other.includes('"products":["marknode","docstr"]'));
});

test('an unknown manifest key is refused', () => {
  assert.throws(() => canonicalPackageText({ id: 'a.b', name: 'N', version: '1.0.0', minAppVersion: '1.0.0', permissions: [], homepage: 'x' }, {}), /unknown key/);
});
