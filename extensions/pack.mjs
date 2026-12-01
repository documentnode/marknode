// Packs an extension package folder into the canonical `.mnext` form.
//
// This mirrors the app's `src-tauri/src/extensions/package.rs` (`Package::canonical_bytes`, the
// FOLDER_RULES path rules, MAX_PACKAGE_BYTES) and `manifest.rs` (`Manifest`'s serde attributes),
// so the SHA-256 of the written file equals the package hash MarkNode shows under Technical
// details. The app re-serialises the manifest from its Rust structs, which NORMALISES it:
//   - `products` is omitted when it equals ["marknode"];
//   - `description` and `author` are omitted when absent;
//   - `contributes.commands`, `menus`, `templates`, `mindThemes` and `previewStyles` are omitted
//     when empty; `contributes` itself is required and always written.
// Unknown manifest keys are refused (the app uses deny_unknown_fields), and so is a manifest that
// `Manifest::validate` refuses for a Package origin (see `validateManifest`). A `null` description or
// author is read as absent, as serde reads `Option`. Object keys are sorted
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

/** Whether `path` is exactly `<folder>/<name>.<extension>`, as `path_is_in_folder_for` in package.rs. */
function isInFolderFor(path, folder, extension) {
  if (!path.startsWith(`${folder}/`) || !path.endsWith(`.${extension}`)) return false;
  const stem = path.slice(folder.length + 1, path.length - extension.length - 1);
  return stem !== '' && !stem.includes('/');
}

/** Whether the app accepts `path` as a package file path (`validate_package_path` in package.rs). */
export function isAllowedPackagePath(path) {
  if (path === '' || path.includes('\\') || path.startsWith('/')) return false;
  if (path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')) return false;
  return FOLDER_RULES.some(([folder, extensions]) => extensions.some((extension) => isInFolderFor(path, folder, extension)));
}

/** Files the app's folder reader skips: dot files and atomic-save temporaries (`is_ignored_file_name` in sources.rs). */
function isIgnoredFileName(name) {
  return name.startsWith('.') || /^.+\.tmp\.[0-9a-fA-F]{8}$/.test(name);
}

function refuseUnknownKeys(value, allowedKeys, where) {
  for (const key of Object.keys(value)) {
    if (!allowedKeys.includes(key)) throw new Error(`${where}: unknown key \`${key}\``);
  }
}

const PERMISSION_NAMES = ['doc.read', 'doc.write'];
const PRODUCT_NAMES = ['marknode', 'asciistr', 'docstr', 'mindpane', 'zetnote', 'joyscene'];
const MENU_IDS = ['editor/slash', 'mindmap/node', 'outline/node'];
/** The reserved publishers: `documentnode` is for built-ins; `personal` for one-file extensions (see validateManifest). */
const RESERVED_PUBLISHERS = ['documentnode', 'personal'];
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const ID_PART = /^[a-z0-9-]+$/;

function requireStringArray(value, where) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new Error(`manifest.json: ${where} must be an array of strings`);
}

function refuseDuplicates(values, describe) {
  values.forEach((value, index) => {
    if (values.indexOf(value) !== index) throw new Error(`manifest.json: ${describe(value)} is listed more than once`);
  });
}

/**
 * The types serde checks when the app parses `manifest.json` (`Manifest::parse`): required strings and arrays, the
 * semantic versions, and the required `contributes` object. This is the only place `packPackageFolder` checks them, so
 * the functions after it can rely on them. Duplicate keys of `contributes.menus` are refused by the app too, but
 * `JSON.parse` has already merged them by the time a manifest reaches this file, so they cannot be seen here.
 */
function validateManifestTypes(manifest) {
  for (const key of ['id', 'name', 'version', 'minAppVersion']) {
    if (typeof manifest[key] !== 'string') throw new Error(`manifest.json: \`${key}\` must be a string`);
  }
  for (const key of ['description', 'author']) {
    if (manifest[key] !== undefined && manifest[key] !== null && typeof manifest[key] !== 'string') throw new Error(`manifest.json: \`${key}\` must be a string`);
  }
  for (const key of ['version', 'minAppVersion']) {
    if (!SEMVER.test(manifest[key])) throw new Error(`manifest.json: \`${manifest[key]}\` is not a semantic version (\`${key}\`)`);
  }
  requireStringArray(manifest.products ?? ['marknode'], '`products`');
  requireStringArray(manifest.permissions, '`permissions`');
  if (manifest.contributes === null || typeof manifest.contributes !== 'object' || Array.isArray(manifest.contributes)) {
    throw new Error('manifest.json: `contributes` is required and must be an object');
  }
}

/** `validate_id` of manifest.rs: `<publisher>.<name>`, each part lowercase letters, digits and `-`. */
function validateId(id) {
  const idParts = id.split('.');
  if (idParts.length !== 2 || !idParts.every((part) => ID_PART.test(part))) {
    throw new Error(`manifest.json: id \`${id}\` is invalid; expected \`<publisher>.<name>\` using lowercase letters, digits and \`-\``);
  }
}

/** `validate_publisher` of manifest.rs, for the packages this packer writes: the reserved publishers are refused. */
function validatePublisher(id) {
  const publisher = id.split('.')[0];
  if (RESERVED_PUBLISHERS.includes(publisher)) throw new Error(`manifest.json: id \`${id}\` uses the reserved publisher \`${publisher}\``);
}

/** `validate_products` of manifest.rs, with the products' names. */
function validateProducts(manifest) {
  const products = manifest.products ?? ['marknode'];
  if (products.length === 0) throw new Error('manifest.json: `products` must not be empty');
  for (const product of products) {
    if (!PRODUCT_NAMES.includes(product)) throw new Error(`manifest.json: unknown product \`${product}\``);
  }
  refuseDuplicates(products, (product) => `product \`${product}\``);
}

function validatePermissions(manifest) {
  for (const permission of manifest.permissions) {
    if (!PERMISSION_NAMES.includes(permission)) throw new Error(`manifest.json: unknown permission \`${permission}\``);
  }
  refuseDuplicates(manifest.permissions, (permission) => `permission \`${permission}\``);
}

/** `check_contribution_path` of manifest.rs: an allowed package path, in the folder and of the type of its kind, and present. */
function checkContributionPath(label, folder, extension, path, filePaths) {
  if (!isAllowedPackagePath(path)) throw new Error(`manifest.json: file path \`${path}\` is not allowed`);
  if (!isInFolderFor(path, folder, extension)) throw new Error(`manifest.json: ${label} \`${path}\` must be ${folder}/<name>.${extension}`);
  if (!filePaths.includes(path)) throw new Error(`manifest.json: ${label} \`${path}\` is missing from the package files`);
}

/** `validate_contributes` of manifest.rs: commands (with their script paths), menus, then the typed path lists. */
function validateContributes(contributes, filePaths) {
  const commands = contributes.commands ?? [];
  if (!Array.isArray(commands)) throw new Error('manifest.json: `contributes.commands` must be an array');
  const commandIds = [];
  for (const command of commands) {
    for (const key of ['id', 'title', 'script']) {
      if (typeof command?.[key] !== 'string') throw new Error(`manifest.json: a command \`${key}\` must be a string`);
    }
    if (!ID_PART.test(command.id)) throw new Error(`manifest.json: command id \`${command.id}\` is invalid; use lowercase letters, digits and \`-\``);
    if (commandIds.includes(command.id)) throw new Error(`manifest.json: command id \`${command.id}\` is used more than once`);
    commandIds.push(command.id);
    if (command.title.trim() === '') throw new Error(`manifest.json: command \`${command.id}\` has an empty title`);
    checkContributionPath('script', 'scripts', 'js', command.script, filePaths);
  }
  const menus = contributes.menus ?? {};
  if (menus === null || typeof menus !== 'object' || Array.isArray(menus)) throw new Error('manifest.json: `contributes.menus` must be an object');
  for (const [menuId, menuCommands] of Object.entries(menus)) {
    if (!MENU_IDS.includes(menuId)) throw new Error(`manifest.json: unknown menu id \`${menuId}\`; expected one of ${MENU_IDS.join(', ')}`);
    requireStringArray(menuCommands, `menu \`${menuId}\``);
    for (const commandId of menuCommands) {
      if (!commandIds.includes(commandId)) throw new Error(`manifest.json: menu \`${menuId}\` references unknown command \`${commandId}\``);
    }
    refuseDuplicates(menuCommands, (commandId) => `command \`${commandId}\` in menu \`${menuId}\``);
  }
  const typedPaths = [
    ['template', 'templates', 'md', contributes.templates ?? []],
    ['mind theme', 'themes', 'json', contributes.mindThemes ?? []],
    ['preview style', 'styles', 'css', contributes.previewStyles ?? []],
  ];
  for (const [label, folder, extension, paths] of typedPaths) {
    requireStringArray(paths, `the ${label} paths`);
    refuseDuplicates(paths, (path) => `${label} \`${path}\``);
    for (const path of paths) checkContributionPath(label, folder, extension, path, filePaths);
  }
}

/**
 * Throws when the app's `Manifest::validate` (manifest.rs) would refuse `manifest` for a Package origin, with
 * `filePaths` the package's files: the serde types (`validateManifestTypes`), id and reserved publishers, name,
 * products, permissions, and contributions (commands, menus, template, theme and style paths). Not mirrored: the
 * `personal.` exception for the exact packed form of a one-file extension (a package folder is never that, so
 * `personal.` ids are refused), and the folder-named-after-id rule of the app's folder reader.
 */
export function validateManifest(manifest, filePaths) {
  validateManifestTypes(manifest);
  validateId(manifest.id);
  validatePublisher(manifest.id);
  if (manifest.name.trim() === '') throw new Error('manifest.json: `name` must not be empty');
  validateProducts(manifest);
  validatePermissions(manifest);
  validateContributes(manifest.contributes, filePaths);
}

/** The manifest as the app serialises it back: defaults and empty contributions omitted. `validateManifest` must have accepted it. */
export function normaliseManifest(manifest) {
  refuseUnknownKeys(manifest, MANIFEST_KEYS, 'manifest.json');
  const contributes = manifest.contributes;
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
  if (manifest.description !== undefined && manifest.description !== null) normalised.description = manifest.description;
  if (manifest.author !== undefined && manifest.author !== null) normalised.author = manifest.author;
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
  validateManifest(manifest, Object.keys(files));
  return canonicalJson({ format: FORMAT, manifest: normaliseManifest(manifest), files });
}

/** The package paths a package folder holds: the manifest's files plus every regular file in `data/` except dot files and
 * atomic-save temporaries (as the app's folder reader), so a data file of another type is refused by `packPackageFolder`. */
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
      if (entry.isFile() && !isIgnoredFileName(entry.name)) paths.add(path);
    }
  }
  return [...paths];
}

/**
 * Reads the package folder and returns the canonical `.mnext` text. Throws on what the app refuses for a Package
 * origin that this checks: a manifest `validateManifest` refuses, a path outside the package path rules, a missing
 * file, a file that is not UTF-8 (a BOM is kept, as `String::from_utf8` does) and a canonical size over
 * `MAX_PACKAGE_BYTES`.
 */
export function packPackageFolder(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'manifest.json'), 'utf8'));
  const files = {};
  for (const path of listPackagePaths(packageDir, manifest)) {
    if (!isAllowedPackagePath(path)) throw new Error(`${packageDir}: file path \`${path}\` is not allowed`);
    const filePath = join(packageDir, path);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) throw new Error(`${packageDir}: \`${path}\` is missing`);
    try {
      files[path] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(filePath));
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
  const outputPath = join(packageDir, `${id}.mnext`);
  writeFileSync(outputPath, text);
  return outputPath;
}
