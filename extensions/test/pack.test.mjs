import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { MAX_PACKAGE_BYTES, canonicalJson, canonicalPackageText, isAllowedPackagePath, listPackagePaths, packPackageFolder, validateManifest } from '../pack.mjs';

const examplesDir = fileURLToPath(new URL('../examples/', import.meta.url));
const packageDirs = readdirSync(examplesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(examplesDir, entry.name))
  .filter((dir) => readdirSync(dir).includes('manifest.json'));

test('the packaged examples are the ones the design names', () => {
  assert.deepEqual(packageDirs.map((dir) => basename(dir)), ['replace-terms', 'section-tools']);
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
  assert.throws(() => canonicalPackageText({ id: 'a.b', name: 'N', version: '1.0.0', minAppVersion: '1.0.0', permissions: [], contributes: {}, homepage: 'x' }, {}), /unknown key/);
});

const validManifest = () => ({
  id: 'acme.sample', name: 'Sample', version: '1.0.0', minAppVersion: '2.3.0', permissions: ['doc.read'],
  contributes: { commands: [{ id: 'go', title: 'Go', script: 'scripts/go.js' }], menus: { 'editor/slash': ['go'] } },
});
const validFiles = { 'scripts/go.js': '' };

test('isAllowedPackagePath accepts exactly the folder rules and refuses what the app refuses', () => {
  for (const path of ['scripts/a.js', 'templates/a.md', 'themes/a.json', 'styles/a.css', 'data/a.md', 'data/a.json', 'data/a.txt', 'data/.hidden.md']) {
    assert.equal(isAllowedPackagePath(path), true, path);
  }
  for (const path of ['', '/scripts/a.js', 'scripts\\a.js', 'scripts/a/b.js', 'scripts//a.js', 'scripts/./a.js', 'scripts/../a.js', 'scripts/a.md', 'scripts/.js', 'data/a.css', 'data/a.js', 'other/a.js', 'a.js', 'scripts/a.js/']) {
    assert.equal(isAllowedPackagePath(path), false, path);
  }
});

test('validateManifest accepts a valid manifest', () => {
  validateManifest(validManifest(), Object.keys(validFiles));
});

test('validateManifest refuses what the app refuses for a Package origin', () => {
  const refusals = [
    ['an invalid id', (m) => { m.id = 'Acme.Sample'; }, /id .* is invalid/],
    ['an id without a publisher', (m) => { m.id = 'sample'; }, /is invalid/],
    ['the documentnode publisher', (m) => { m.id = 'documentnode.sample'; }, /reserved publisher/],
    ['the personal publisher', (m) => { m.id = 'personal.sample'; }, /reserved publisher/],
    ['an empty name', (m) => { m.name = '  '; }, /name. must not be empty/],
    ['a version that is not semver', (m) => { m.version = '1.0'; }, /not a semantic version/],
    ['a minAppVersion that is not semver', (m) => { m.minAppVersion = 'v2'; }, /not a semantic version/],
    ['an empty products list', (m) => { m.products = []; }, /products. must not be empty/],
    ['an unknown product', (m) => { m.products = ['notes']; }, /unknown product/],
    ['a duplicate product', (m) => { m.products = ['marknode', 'marknode']; }, /product .* more than once/],
    ['an unknown permission', (m) => { m.permissions = ['doc.delete']; }, /unknown permission/],
    ['a duplicate permission', (m) => { m.permissions = ['doc.read', 'doc.read']; }, /permission .* more than once/],
    ['a command id with an uppercase letter', (m) => { m.contributes.commands[0].id = 'Go'; }, /command id .* is invalid/],
    ['an empty command id', (m) => { m.contributes.commands[0].id = ''; }, /command id .* is invalid/],
    ['a duplicate command id', (m) => { m.contributes.commands.push({ ...m.contributes.commands[0] }); }, /command id .* more than once/],
    ['an empty command title', (m) => { m.contributes.commands[0].title = ' '; }, /empty title/],
    ['a script outside scripts/', (m) => { m.contributes.commands[0].script = 'data/go.md'; }, /must be scripts\/<name>\.js/],
    ['a script that is not a package file', (m) => { m.contributes.commands[0].script = 'scripts/other.js'; }, /missing from the package files/],
    ['an unknown menu id', (m) => { m.contributes.menus = { 'editor/other': ['go'] }; }, /unknown menu id/],
    ['a menu naming an undeclared command', (m) => { m.contributes.menus['editor/slash'] = ['go', 'ghost']; }, /unknown command .ghost./],
    ['a command listed twice in a menu', (m) => { m.contributes.menus['editor/slash'] = ['go', 'go']; }, /more than once/],
    ['a duplicate template', (m) => { m.contributes.templates = ['templates/a.md', 'templates/a.md']; }, /template .* more than once/],
    ['a template outside templates/', (m) => { m.contributes.templates = ['data/a.md']; }, /must be templates\/<name>\.md/],
    ['a manifest without contributes', (m) => { delete m.contributes; }, /`contributes` is required/],
    ['a contributes that is not an object', (m) => { m.contributes = []; }, /`contributes` is required/],
  ];
  for (const [name, change, message] of refusals) {
    const manifest = validManifest();
    change(manifest);
    assert.throws(() => validateManifest(manifest, ['scripts/go.js', 'templates/a.md', 'data/go.md']), message, name);
  }
});

test('a null description or author is read as absent, like serde reads an Option', () => {
  const manifest = { ...validManifest(), description: null, author: null };
  const text = canonicalPackageText(manifest, validFiles);
  assert.equal(text, canonicalPackageText(validManifest(), validFiles));
  assert.ok(!text.includes('description') && !text.includes('author'));
});

/** Runs `check` with a temporary package folder holding a valid manifest and `scripts/go.js`, plus `extraFiles`. */
function withPackageFolder(extraFiles, check, manifest = validManifest()) {
  const packageDir = mkdtempSync(join(tmpdir(), 'mnext-pack-'));
  try {
    writeFileSync(join(packageDir, 'manifest.json'), JSON.stringify(manifest));
    mkdirSync(join(packageDir, 'scripts'));
    writeFileSync(join(packageDir, 'scripts', 'go.js'), 'export default () => {};');
    for (const [path, content] of Object.entries(extraFiles)) {
      mkdirSync(join(packageDir, path, '..'), { recursive: true });
      writeFileSync(join(packageDir, path), content);
    }
    check(packageDir);
  } finally {
    rmSync(packageDir, { recursive: true, force: true });
  }
}

test('packPackageFolder packs a valid folder', () => {
  withPackageFolder({ 'data/list.txt': 'one' }, (packageDir) => {
    const { id, text } = packPackageFolder(packageDir);
    assert.equal(id, 'acme.sample');
    assert.deepEqual(Object.keys(JSON.parse(text).files), ['data/list.txt', 'scripts/go.js']);
  });
});

test('packPackageFolder refuses a data file of a type the app refuses', () => {
  withPackageFolder({ 'data/notes.csv': 'a,b' }, (packageDir) => {
    assert.throws(() => packPackageFolder(packageDir), /file path .data\/notes\.csv. is not allowed/);
  });
});

test('packPackageFolder skips dot files and atomic-save temporaries in data/, as the app does', () => {
  withPackageFolder({ 'data/.DS_Store': 'x', 'data/terms.md.tmp.0a1B2c3d': 'half', 'data/terms.md': '| a |' }, (packageDir) => {
    assert.deepEqual(Object.keys(JSON.parse(packPackageFolder(packageDir).text).files), ['data/terms.md', 'scripts/go.js']);
  });
});

test('packPackageFolder refuses a manifest path outside the rules', () => {
  const manifest = validManifest();
  manifest.contributes.templates = ['templates/../scripts/go.js'];
  withPackageFolder({}, (packageDir) => {
    assert.throws(() => packPackageFolder(packageDir), /file path .templates\/\.\.\/scripts\/go\.js. is not allowed/);
  }, manifest);
});

test('packPackageFolder refuses a file the manifest names that is missing', () => {
  const manifest = validManifest();
  manifest.contributes.templates = ['templates/a.md'];
  withPackageFolder({}, (packageDir) => {
    assert.throws(() => packPackageFolder(packageDir), /templates\/a\.md. is missing/);
  }, manifest);
});

test('packPackageFolder refuses a file that is not UTF-8 text', () => {
  const manifest = validManifest();
  manifest.contributes.templates = ['templates/a.md'];
  withPackageFolder({ 'templates/a.md': Buffer.from([0x61, 0xff, 0xfe]) }, (packageDir) => {
    assert.throws(() => packPackageFolder(packageDir), /templates\/a\.md. is not valid UTF-8 text/);
  }, manifest);
});

test('packPackageFolder keeps a UTF-8 BOM, as the app does', () => {
  withPackageFolder({ 'data/bom.txt': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('x')]) }, (packageDir) => {
    assert.equal(JSON.parse(packPackageFolder(packageDir).text).files['data/bom.txt'], '\uFEFFx');
  });
});

test('packPackageFolder refuses a package over 256 KiB of canonical bytes', () => {
  withPackageFolder({ 'data/big.txt': 'x'.repeat(MAX_PACKAGE_BYTES) }, (packageDir) => {
    assert.throws(() => packPackageFolder(packageDir), /over the limit of 262144 bytes/);
  });
});
