// Packs an extension package folder into the canonical `.mnext` form.
//
// This mirrors the app's `src-tauri/src/extensions/package.rs` (`Package::canonical_bytes`, the
// FOLDER_RULES path rules, MAX_PACKAGE_BYTES) and `manifest.rs` (`Manifest`'s serde attributes),
// so the SHA-256 of the written file equals the package hash MarkNode shows under Technical
// details. The app re-serialises the manifest from its Rust structs, which NORMALISES it:
//   - `products` is omitted when it equals ["marknode"];
//   - `description` and `author` are omitted when absent;
//   - `contributes.commands`, `menus`, `templates`, `mindThemes` and `previewStyles` are omitted
//     when empty; `contributes` itself is always written.
// Unknown manifest keys are refused (the app uses deny_unknown_fields). Object keys are sorted
// recursively by UTF-8 byte order, with no whitespace; scalars use JSON.stringify, which writes
// the same text as serde_json for valid strings.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const FORMAT = 1;
/** 256 KiB, measured on the canonical bytes (MAX_PACKAGE_BYTES in package.rs). */
export const MAX_PACKAGE_BYTES = 262_144;

/** Folder and file extensions of each kind of package file (FOLDER_RULES in package.rs). */
const FOLDER_RULES = [
  ['scripts', ['js']],
  ['templates', ['md']],
  ['themes', ['json']],
  ['styles', ['css']],
  ['data', ['md', 'json', 'txt']],
];

const MANIFEST_KEYS = ['id', 'name', 'version', 'minAppVersion', 'description', 'author', 'products', 'permissions', 'contributes'];
const CONTRIBUTES_KEYS = ['commands', 'menus', 'templates', 'mindThemes', 'previewStyles'];
const COMMAND_KEYS = ['id', 'title', 'script'];

export function isAllowedPackagePath(path) {
  return FOLDER_RULES.some(([folder, extensions]) => extensions.some((extension) => {
    if (!path.startsWith(`${folder}/`) || !path.endsWith(`.${extension}`)) return false;
    const stem = path.slice(folder.length + 1, path.length - extension.length - 1);
    return stem !== '' && !stem.includes('/') && stem !== '.' && stem !== '..';
  }));
}

function refuseUnknownKeys(value, allowedKeys, where) {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) throw new Error(`${where}: unknown key \`${key}\``);
  }
}

/** The manifest as the app serialises it back: defaults and empty contributions omitted. */
export function normaliseManifest(manifest) {
  refuseUnknownKeys(manifest, MANIFEST_KEYS, 'manifest.json');
  for (const key of ['id', 'name', 'version', 'minAppVersion']) {
    if (typeof manifest[key] !== 'string') throw new Error(`manifest.json: \`${key}\` must be a string`);
  }
  if (!Array.isArray(manifest.permissions)) throw new Error('manifest.json: `permissions` must be an array');
  const contributes = manifest.contributes ?? {};
  refuseUnknownKeys(contributes, CONTRIBUTES_KEYS, 'manifest.json contributes');
  const normalisedContributes = {};
  const commands = contributes.commands ?? [];
  if (commands.length > 0) {
    normalisedContributes.commands = commands.map((command) => {
      refuseUnknownKeys(command, COMMAND_KEYS, 'manifest.json command');
      return { id: command.id, title: command.title, script: command.script };
    });
  }
  if (Object.keys(contributes.menus ?? {}).length > 0) normalisedContributes.menus = contributes.menus;
  for (const key of ['templates', 'mindThemes', 'previewStyles']) {
    if ((contributes[key] ?? []).length > 0) normalisedContributes[key] = contributes[key];
  }
  const normalised = { id: manifest.id, name: manifest.name, version: manifest.version, minAppVersion: manifest.minAppVersion };
  if (manifest.description !== undefined) normalised.description = manifest.description;
  if (manifest.author !== undefined) normalised.author = manifest.author;
  const products = manifest.products ?? ['marknode'];
  if (!(products.length === 1 && products[0] === 'marknode')) normalised.products = products;
  normalised.permissions = manifest.permissions;
  normalised.contributes = normalisedContributes;
  return normalised;
}

/** JSON with object keys sorted by UTF-8 byte order, recursively, and no whitespace. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function canonicalPackageText(manifest, files) {
  return canonicalJson({ format: FORMAT, manifest: normaliseManifest(manifest), files });
}

/** The package paths a package folder holds: the manifest's files plus every `data/<name>.(md|json|txt)`. */
export function listPackagePaths(packageDir, manifest) {
  const contributes = manifest.contributes ?? {};
  const paths = new Set([
    ...(contributes.commands ?? []).map((command) => command.script),
    ...(contributes.templates ?? []),
    ...(contributes.mindThemes ?? []),
    ...(contributes.previewStyles ?? []),
  ]);
  const dataDir = join(packageDir, 'data');
  if (existsSync(dataDir)) {
    for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
      const path = `data/${entry.name}`;
      if (entry.isFile() && isAllowedPackagePath(path)) paths.add(path);
    }
  }
  return [...paths];
}

/** Reads the package folder and returns the canonical `.mnext` text; throws when the app would refuse it. */
export function packPackageFolder(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'manifest.json'), 'utf8'));
  const files = {};
  for (const path of listPackagePaths(packageDir, manifest)) {
    if (!isAllowedPackagePath(path)) throw new Error(`${packageDir}: file path \`${path}\` is not allowed`);
    const filePath = join(packageDir, path);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) throw new Error(`${packageDir}: \`${path}\` is missing`);
    try {
      files[path] = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(filePath));
    } catch {
      throw new Error(`${packageDir}: file \`${path}\` is not valid UTF-8 text`);
    }
  }
  const text = canonicalPackageText(manifest, files);
  const size = Buffer.byteLength(text, 'utf8');
  if (size > MAX_PACKAGE_BYTES) throw new Error(`${packageDir}: package is ${size} bytes, over the limit of ${MAX_PACKAGE_BYTES} bytes (256 KiB)`);
  return { id: manifest.id, text };
}

/** Writes `<id>.mnext` beside manifest.json and returns its path. */
export function writePackageFile(packageDir) {
  const { id, text } = packPackageFolder(packageDir);
  if (!/^[a-z0-9-]+\.[a-z0-9-]+$/.test(id)) throw new Error(`${packageDir}: \`${id}\` is not a publisher.name id`);
  const outputPath = join(packageDir, `${id}.mnext`);
  writeFileSync(outputPath, text);
  return outputPath;
}
