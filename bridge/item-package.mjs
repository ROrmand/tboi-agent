import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const PACKAGE_SCHEMA_VERSION = 1;
export const ITEM_ID_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/;
export const MAX_TEXT_UTF8_BYTES = 64;
export const VALID_ITEM_TYPES = Object.freeze(["passive", "active"]);
export const VALID_SYNC_KINDS = Object.freeze(["lua", "xml", "art"]);

export const PACKAGE_FILES = Object.freeze({
  SPEC: "spec.json",
  XML: "item.xml",
  LUA: "item.lua",
  ICON: "icon.png",
  TEAR_ATLAS: "tear.png",
  TEAR_ANM2: "tear.anm2",
  MANIFEST: "manifest.json",
});

export const REQUIRED_PACKAGE_FILES = Object.freeze([
  PACKAGE_FILES.ICON,
  PACKAGE_FILES.LUA,
  PACKAGE_FILES.XML,
  PACKAGE_FILES.SPEC,
]);

export const OPTIONAL_TEAR_FILES = Object.freeze([
  PACKAGE_FILES.TEAR_ATLAS,
  PACKAGE_FILES.TEAR_ANM2,
]);

const CORE_FILE_SET = new Set(REQUIRED_PACKAGE_FILES);

export class ItemPackageError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "ItemPackageError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function isPathInside(parentDir, childPath) {
  const parent = path.resolve(parentDir);
  const child = path.resolve(childPath);
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function assertValidItemId(itemId) {
  if (typeof itemId !== "string" || !ITEM_ID_PATTERN.test(itemId)) {
    throw new ItemPackageError(
      "INVALID_ITEM_ID",
      `Invalid itemId ${JSON.stringify(itemId)}: must match ${ITEM_ID_PATTERN}`,
      { itemId },
    );
  }
  return itemId;
}

export function normalizeSafeRelativePath(relativePath, label = "path") {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new ItemPackageError(
      "INVALID_PATH",
      `${label} must be a non-empty relative path`,
      { path: relativePath },
    );
  }
  if (relativePath.includes("\0")) {
    throw new ItemPackageError(
      "INVALID_PATH",
      `${label} contains a null byte`,
      { path: relativePath },
    );
  }
  if (relativePath.includes("\\")) {
    throw new ItemPackageError(
      "INVALID_PATH",
      `${label} must use POSIX forward slashes without backslashes: ${JSON.stringify(relativePath)}`,
      { path: relativePath },
    );
  }
  if (relativePath.startsWith("/") || /^[A-Za-z]:/.test(relativePath) || relativePath.includes(":")) {
    throw new ItemPackageError(
      "INVALID_PATH",
      `${label} must be relative without leading slash or drive letter: ${JSON.stringify(relativePath)}`,
      { path: relativePath },
    );
  }
  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new ItemPackageError(
        "INVALID_PATH",
        `${label} contains invalid path segment ${JSON.stringify(segment)} in ${JSON.stringify(relativePath)}`,
        { path: relativePath },
      );
    }
  }
  const normalized = path.posix.normalize(relativePath);
  if (normalized !== relativePath || normalized.startsWith("/") || normalized.startsWith("..")) {
    throw new ItemPackageError(
      "INVALID_PATH",
      `${label} is not a clean normalized relative path: ${JSON.stringify(relativePath)}`,
      { path: relativePath },
    );
  }
  return normalized;
}

function assertNonEmptyStringArray(value, fieldName, { allowEmpty = true } = {}) {
  if (!Array.isArray(value)) {
    throw new ItemPackageError("INVALID_SPEC", `${fieldName} must be an array`);
  }
  if (!allowEmpty && value.length === 0) {
    throw new ItemPackageError("INVALID_SPEC", `${fieldName} must not be empty`);
  }
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new ItemPackageError("INVALID_SPEC", `${fieldName} entries must be non-empty strings`);
    }
    if (seen.has(entry)) {
      throw new ItemPackageError("INVALID_SPEC", `${fieldName} contains duplicate entry ${JSON.stringify(entry)}`);
    }
    seen.add(entry);
  }
}

export function assertValidItemSpec(spec) {
  if (!isPlainObject(spec)) {
    throw new ItemPackageError("INVALID_SPEC", "Item spec must be a JSON object");
  }
  if (spec.schemaVersion !== PACKAGE_SCHEMA_VERSION) {
    throw new ItemPackageError(
      "INVALID_SPEC",
      `Unsupported spec schemaVersion: expected ${PACKAGE_SCHEMA_VERSION}, got ${JSON.stringify(spec.schemaVersion)}`,
    );
  }
  assertValidItemId(spec.itemId);

  for (const field of ["name", "description"]) {
    const val = spec[field];
    if (typeof val !== "string" || val.trim().length === 0) {
      throw new ItemPackageError("INVALID_SPEC", `spec.${field} must be a non-empty string`);
    }
    const byteLength = Buffer.byteLength(val, "utf8");
    if (byteLength > MAX_TEXT_UTF8_BYTES) {
      throw new ItemPackageError(
        "INVALID_SPEC",
        `spec.${field} exceeds ${MAX_TEXT_UTF8_BYTES} UTF-8 bytes (got ${byteLength})`,
        { field, byteLength, limit: MAX_TEXT_UTF8_BYTES },
      );
    }
  }

  if (!Number.isInteger(spec.quality) || spec.quality < 0 || spec.quality > 4) {
    throw new ItemPackageError("INVALID_SPEC", "spec.quality must be an integer between 0 and 4");
  }
  if (!VALID_ITEM_TYPES.includes(spec.itemType)) {
    throw new ItemPackageError("INVALID_SPEC", `spec.itemType must be one of: ${VALID_ITEM_TYPES.join(", ")}`);
  }
  assertNonEmptyStringArray(spec.tags, "spec.tags");
  if (typeof spec.hasCustomTears !== "boolean") {
    throw new ItemPackageError("INVALID_SPEC", "spec.hasCustomTears must be a boolean");
  }
  assertNonEmptyStringArray(spec.callbacksNeeded, "spec.callbacksNeeded");
  assertNonEmptyStringArray(spec.requiredApis, "spec.requiredApis");

  if (typeof spec.gameplaySummary !== "string" || spec.gameplaySummary.trim().length === 0) {
    throw new ItemPackageError("INVALID_SPEC", "spec.gameplaySummary must be a non-empty string");
  }

  if (!isPlainObject(spec.testScenario)) {
    throw new ItemPackageError("INVALID_SPEC", "spec.testScenario must be an object");
  }
  for (const field of ["setup", "action", "expected"]) {
    if (typeof spec.testScenario[field] !== "string" || spec.testScenario[field].trim().length === 0) {
      throw new ItemPackageError("INVALID_SPEC", `spec.testScenario.${field} must be a non-empty string`);
    }
  }
  if (spec.testScenario.continueCheck !== undefined) {
    if (typeof spec.testScenario.continueCheck !== "string" || spec.testScenario.continueCheck.trim().length === 0) {
      throw new ItemPackageError("INVALID_SPEC", "spec.testScenario.continueCheck must be a non-empty string when provided");
    }
  }

  if (spec.maxCharges !== undefined) {
    if (!Number.isInteger(spec.maxCharges) || spec.maxCharges < 0 || spec.maxCharges > 12) {
      throw new ItemPackageError("INVALID_SPEC", "spec.maxCharges must be an integer between 0 and 12");
    }
  }
  if (spec.cacheFlags !== undefined) {
    assertNonEmptyStringArray(spec.cacheFlags, "spec.cacheFlags");
  }
  getDeclaredEffectAssetPaths(spec);

  if (spec.tearAssets !== undefined) {
    if (!isPlainObject(spec.tearAssets)) {
      throw new ItemPackageError("INVALID_SPEC", "spec.tearAssets must be an object when provided");
    }
    for (const key of Object.keys(spec.tearAssets)) {
      if (key !== "atlas" && key !== "anm2") {
        throw new ItemPackageError("INVALID_SPEC", `Unsupported spec.tearAssets key ${JSON.stringify(key)}`);
      }
      const assetPath = normalizeSafeRelativePath(spec.tearAssets[key], `spec.tearAssets.${key}`);
      if (assetPath === PACKAGE_FILES.MANIFEST || CORE_FILE_SET.has(assetPath)) {
        throw new ItemPackageError(
          "INVALID_SPEC",
          `spec.tearAssets.${key} cannot reference core package file ${JSON.stringify(assetPath)}`,
        );
      }
    }
  }

  if (spec.itemType === "active" && !spec.callbacksNeeded.includes("MC_USE_ITEM")) {
    throw new ItemPackageError(
      "INVALID_SPEC",
      "Active items must declare MC_USE_ITEM in spec.callbacksNeeded",
    );
  }
  if (spec.hasCustomTears && !spec.callbacksNeeded.includes("MC_POST_FIRE_TEAR")) {
    throw new ItemPackageError(
      "INVALID_SPEC",
      "Items with hasCustomTears=true must declare MC_POST_FIRE_TEAR in spec.callbacksNeeded",
    );
  }

  return spec;
}

export function computeBufferHash(buffer) {
  if (typeof buffer === "string") {
    return createHash("sha256").update(buffer, "utf8").digest("hex");
  }
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw new ItemPackageError("INVALID_BUFFER", "computeBufferHash expects a Buffer, Uint8Array, or string");
  }
  return createHash("sha256").update(buffer).digest("hex");
}

export async function computeFileHash(filePath) {
  const data = await readFile(filePath);
  return computeBufferHash(data);
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function getDeclaredTearAssetPaths(spec) {
  const paths = [];
  if (isPlainObject(spec?.tearAssets)) {
    for (const key of ["atlas", "anm2"]) {
      if (spec.tearAssets[key] !== undefined) {
        const normalized = normalizeSafeRelativePath(spec.tearAssets[key], `spec.tearAssets.${key}`);
        if (normalized === PACKAGE_FILES.MANIFEST || CORE_FILE_SET.has(normalized)) {
          throw new ItemPackageError(
            "INVALID_SPEC",
            `spec.tearAssets.${key} cannot reference core package file ${JSON.stringify(normalized)}`,
          );
        }
        if (!paths.includes(normalized)) {
          paths.push(normalized);
        }
      }
    }
  }
  return paths;
}

// Fixed, single-row 32px grids from the v1 package contract.
export const EFFECT_CLIPS = Object.freeze({
  projectile: { Idle: [0] },
  placed_object: { Idle: [0], Arm: [1] },
  effect: { Play: [0, 1, 2, 3] },
});

// V2 uses the same paths and declarations. The atlas dimensions identify the layout.
const cells = (count, start = 0) => Array.from({ length: count }, (_, i) => start + i);
export const ANIMATED_EFFECT_CLIPS = Object.freeze({
  projectile: { Idle: cells(8) },
  placed_object: { Idle: cells(12), Arm: cells(12, 12) },
  effect: { Play: cells(12) },
});

function validPartName(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(value) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype)$/.test(value);
}

// Both formats install under the item's effects directory. Only parts keep their subdirectory.
export function getDeclaredEffectAssetPaths(spec) {
  if (spec?.parts !== undefined) {
    if (spec.effectAssets !== undefined) {
      throw new ItemPackageError("INVALID_SPEC", "spec.parts and spec.effectAssets are mutually exclusive");
    }
    if (!Array.isArray(spec.parts) || spec.parts.length > 8) {
      throw new ItemPackageError("INVALID_SPEC", "spec.parts must be an array of at most 8 parts");
    }
    const paths = [];
    const tears = new Set(getDeclaredTearAssetPaths(spec).map((file) => file.toLowerCase()));
    for (const part of spec.parts) {
      if (!isPlainObject(part) || !validPartName(part.id) || part.id === "icon" || part.id.includes("save") ||
          Object.keys(part).length !== 4 || part.atlas !== `parts/${part.id}.png` || part.anm2 !== `parts/${part.id}.anm2` ||
          !Array.isArray(part.clips) || !part.clips.length || part.clips.length > 6 ||
          new Set(part.clips).size !== part.clips.length || !part.clips.every(validPartName)) {
        throw new ItemPackageError("INVALID_SPEC", "Invalid spec.parts entry. Expected a safe part id, matching paths and 1 to 6 unique clip names.");
      }
      if (paths.includes(part.atlas) || tears.has(part.atlas) || tears.has(part.anm2)) {
        throw new ItemPackageError("INVALID_SPEC", `Duplicate asset paths for ${part.id}`);
      }
      paths.push(part.atlas, part.anm2);
    }
    return paths;
  }
  if (spec?.effectAssets === undefined) return [];
  if (!Array.isArray(spec.effectAssets)) {
    throw new ItemPackageError("INVALID_SPEC", "spec.effectAssets must be an array");
  }
  const paths = [];
  const tears = new Set(getDeclaredTearAssetPaths(spec).map((file) => file.toLowerCase()));
  for (const asset of spec.effectAssets) {
    if (!isPlainObject(asset) || typeof asset.id !== "string" || !Object.hasOwn(EFFECT_CLIPS, asset.id) ||
        Object.keys(asset).length !== 3 || asset.atlas !== `effects/${asset.id}.png` ||
        asset.anm2 !== `effects/${asset.id}.anm2`) {
      throw new ItemPackageError("INVALID_SPEC", "Invalid spec.effectAssets entry. Expected a supported id and matching effects/{id}.png and effects/{id}.anm2 paths.");
    }
    if (paths.includes(asset.atlas) || tears.has(asset.atlas) || tears.has(asset.anm2)) {
      throw new ItemPackageError("INVALID_SPEC", `Duplicate asset paths for ${asset.id}`);
    }
    paths.push(asset.atlas, asset.anm2);
  }
  return paths;
}

async function readSpecFromDir(resolvedDir) {
  const specPath = path.join(resolvedDir, PACKAGE_FILES.SPEC);
  let raw;
  try {
    raw = await readFile(specPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new ItemPackageError("MISSING_FILE", `Missing required package file: ${PACKAGE_FILES.SPEC}`, {
        path: PACKAGE_FILES.SPEC,
      });
    }
    throw error;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new ItemPackageError("INVALID_JSON", `Failed to parse ${PACKAGE_FILES.SPEC}: ${error.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new ItemPackageError("INVALID_SPEC", `${PACKAGE_FILES.SPEC} must contain a JSON object`);
  }
  assertValidItemId(parsed.itemId);
  return parsed;
}

async function resolveDeclaredPackageFiles(resolvedDir, spec) {
  const fileSet = new Set([...REQUIRED_PACKAGE_FILES, ...getDeclaredEffectAssetPaths(spec)]);
  const explicitTearPaths = getDeclaredTearAssetPaths(spec);
  for (const tearPath of explicitTearPaths) {
    const resolved = path.resolve(resolvedDir, tearPath);
    if (!isPathInside(resolvedDir, resolved)) {
      throw new ItemPackageError("INVALID_PATH", `Tear asset path escapes package directory: ${tearPath}`);
    }
    fileSet.add(tearPath);
  }
  for (const defaultTear of OPTIONAL_TEAR_FILES) {
    if (!fileSet.has(defaultTear)) {
      const candidate = path.resolve(resolvedDir, defaultTear);
      if (await fileExists(candidate)) {
        fileSet.add(defaultTear);
      }
    }
  }
  return [...fileSet].sort(compareStrings);
}

function computeAggregatePackageHash(itemId, files) {
  const payload = JSON.stringify({
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    itemId,
    files: files.map((entry) => ({
      path: entry.path,
      size: entry.size,
      sha256: entry.sha256,
    })),
  });
  return computeBufferHash(payload);
}

export async function computePackageManifest(packageDir) {
  const resolvedDir = path.resolve(packageDir);
  const spec = await readSpecFromDir(resolvedDir);
  const declaredFiles = await resolveDeclaredPackageFiles(resolvedDir, spec);

  const files = [];
  for (const relPath of declaredFiles) {
    const fullPath = path.resolve(resolvedDir, relPath);
    if (!isPathInside(resolvedDir, fullPath)) {
      throw new ItemPackageError("INVALID_PATH", `Declared file escapes package directory: ${relPath}`);
    }
    let content;
    try {
      content = await readFile(fullPath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new ItemPackageError("MISSING_FILE", `Missing declared package file: ${relPath}`, {
          path: relPath,
        });
      }
      throw error;
    }
    files.push({
      path: relPath,
      size: content.byteLength,
      sha256: computeBufferHash(content),
    });
  }

  return {
    schemaVersion: PACKAGE_SCHEMA_VERSION,
    itemId: spec.itemId,
    packageHash: computeAggregatePackageHash(spec.itemId, files),
    files,
  };
}

function normalizeExtraFiles(extraFiles, spec) {
  if (extraFiles === undefined || extraFiles === null) {
    return [];
  }
  const allowedAssetPaths = new Set([
    ...OPTIONAL_TEAR_FILES,
    ...getDeclaredTearAssetPaths(spec),
    ...getDeclaredEffectAssetPaths(spec),
  ]);

  let entries;
  if (Array.isArray(extraFiles)) {
    entries = extraFiles.map((item) => {
      if (!isPlainObject(item)) {
        throw new ItemPackageError("INVALID_EXTRA_FILE", "Each extraFiles array entry must be an object with path and content");
      }
      return [item.path, item.content];
    });
  } else if (isPlainObject(extraFiles)) {
    entries = Object.entries(extraFiles);
  } else {
    throw new ItemPackageError("INVALID_EXTRA_FILE", "extraFiles must be a plain object or an array of { path, content }");
  }

  const normalizedEntries = [];
  const seen = new Set();
  for (const [rawPath, content] of entries) {
    const safePath = normalizeSafeRelativePath(rawPath, "extraFiles path");
    if (safePath === PACKAGE_FILES.MANIFEST || CORE_FILE_SET.has(safePath)) {
      throw new ItemPackageError(
        "INVALID_EXTRA_FILE",
        `extraFiles cannot overwrite core package file ${JSON.stringify(safePath)}`,
      );
    }
    if (!allowedAssetPaths.has(safePath)) {
      throw new ItemPackageError(
        "INVALID_EXTRA_FILE",
        `Undeclared extra file ${JSON.stringify(safePath)}: declare assets in spec.parts, spec.effectAssets or spec.tearAssets or use tear.png / tear.anm2`,
        { path: safePath },
      );
    }
    if (seen.has(safePath)) {
      throw new ItemPackageError("INVALID_EXTRA_FILE", `Duplicate extra file ${JSON.stringify(safePath)}`);
    }
    if (typeof content !== "string" && !Buffer.isBuffer(content) && !(content instanceof Uint8Array)) {
      throw new ItemPackageError(
        "INVALID_EXTRA_FILE",
        `extraFiles[${JSON.stringify(safePath)}] must be a string, Buffer, or Uint8Array`,
      );
    }
    seen.add(safePath);
    normalizedEntries.push({ path: safePath, content });
  }
  return normalizedEntries.sort((a, b) => compareStrings(a.path, b.path));
}

export async function writeItemPackage(packageDir, { spec, xml, lua, iconBuffer, extraFiles } = {}) {
  const resolvedDir = path.resolve(packageDir);
  assertValidItemSpec(spec);

  if (typeof xml !== "string" || xml.trim().length === 0) {
    throw new ItemPackageError("INVALID_XML", "xml must be a non-empty string");
  }
  if (typeof lua !== "string" || lua.trim().length === 0) {
    throw new ItemPackageError("INVALID_LUA", "lua must be a non-empty string");
  }
  if ((!Buffer.isBuffer(iconBuffer) && !(iconBuffer instanceof Uint8Array)) || iconBuffer.byteLength === 0) {
    throw new ItemPackageError("INVALID_ICON", "iconBuffer must be a non-empty Buffer or Uint8Array");
  }

  const normalizedExtras = normalizeExtraFiles(extraFiles, spec);

  await mkdir(resolvedDir, { recursive: true });
  await writeFile(path.join(resolvedDir, PACKAGE_FILES.SPEC), `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  await writeFile(path.join(resolvedDir, PACKAGE_FILES.XML), xml, "utf8");
  await writeFile(path.join(resolvedDir, PACKAGE_FILES.LUA), lua, "utf8");
  await writeFile(path.join(resolvedDir, PACKAGE_FILES.ICON), iconBuffer);

  for (const extra of normalizedExtras) {
    const dest = path.resolve(resolvedDir, extra.path);
    if (!isPathInside(resolvedDir, dest)) {
      throw new ItemPackageError("INVALID_PATH", `Extra file path escapes package directory: ${extra.path}`);
    }
    await mkdir(path.dirname(dest), { recursive: true });
    if (typeof extra.content === "string") {
      await writeFile(dest, extra.content, "utf8");
    } else {
      await writeFile(dest, extra.content);
    }
  }

  const manifest = await computePackageManifest(resolvedDir);
  await writeFile(
    path.join(resolvedDir, PACKAGE_FILES.MANIFEST),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  return {
    packageDir: resolvedDir,
    manifest,
  };
}

function compareManifests(recorded, computed) {
  if (!isPlainObject(recorded) || !Array.isArray(recorded.files)) {
    return {
      matches: false,
      mismatchedFiles: computed.files.map((entry) => entry.path),
    };
  }

  const mismatched = new Set();
  const recordedByPath = new Map();
  for (const entry of recorded.files) {
    if (!isPlainObject(entry) || typeof entry.path !== "string") {
      return {
        matches: false,
        mismatchedFiles: computed.files.map((item) => item.path),
      };
    }
    recordedByPath.set(entry.path, entry);
  }

  for (const live of computed.files) {
    const prev = recordedByPath.get(live.path);
    if (!prev || prev.size !== live.size || prev.sha256 !== live.sha256) {
      mismatched.add(live.path);
    }
  }
  for (const prevPath of recordedByPath.keys()) {
    if (!computed.files.some((live) => live.path === prevPath)) {
      mismatched.add(prevPath);
    }
  }

  const metadataMatches =
    recorded.schemaVersion === computed.schemaVersion &&
    recorded.itemId === computed.itemId &&
    recorded.packageHash === computed.packageHash &&
    recorded.files.length === computed.files.length;

  return {
    matches: metadataMatches && mismatched.size === 0,
    mismatchedFiles: [...mismatched].sort(compareStrings),
  };
}

export async function readItemPackage(packageDir) {
  const resolvedDir = path.resolve(packageDir);
  const spec = await readSpecFromDir(resolvedDir);
  const computedManifest = await computePackageManifest(resolvedDir);

  const [xml, lua] = await Promise.all([
    readFile(path.join(resolvedDir, PACKAGE_FILES.XML), "utf8"),
    readFile(path.join(resolvedDir, PACKAGE_FILES.LUA), "utf8"),
  ]);

  const iconPath = path.join(resolvedDir, PACKAGE_FILES.ICON);
  const effectPaths = new Set(getDeclaredEffectAssetPaths(spec));
  const assets = computedManifest.files
    .filter((entry) => !CORE_FILE_SET.has(entry.path))
    .map((entry) => ({
      path: entry.path,
      sourcePath: path.resolve(resolvedDir, entry.path),
    }));

  let manifest = null;
  let manifestMatches = false;
  let mismatchedFiles = computedManifest.files.map((entry) => entry.path);

  const manifestPath = path.join(resolvedDir, PACKAGE_FILES.MANIFEST);
  if (await fileExists(manifestPath)) {
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      const comparison = compareManifests(manifest, computedManifest);
      manifestMatches = comparison.matches;
      mismatchedFiles = comparison.mismatchedFiles;
    } catch {
      manifest = null;
      manifestMatches = false;
    }
  }

  return {
    packageDir: resolvedDir,
    spec,
    xml,
    lua,
    iconPath,
    tearAssets: assets.filter((entry) => !effectPaths.has(entry.path)),
    effectAssets: assets.filter((entry) => effectPaths.has(entry.path)),
    manifest,
    computedManifest,
    manifestMatches,
    mismatchedFiles,
  };
}

export function validateSyncEntry(entry) {
  if (!isPlainObject(entry)) {
    throw new ItemPackageError("INVALID_SYNC_ENTRY", "Sync entry must be an object");
  }
  if (typeof entry.sourcePath !== "string" || entry.sourcePath.trim().length === 0) {
    throw new ItemPackageError("INVALID_SYNC_ENTRY", "Sync entry sourcePath must be a non-empty string");
  }
  const targetRelative = normalizeSafeRelativePath(entry.targetRelative, "sync targetRelative");
  if (/save|\.dat$/i.test(targetRelative)) {
    throw new ItemPackageError(
      "UNSAFE_SYNC_TARGET",
      `Sync target must not reference save files: ${JSON.stringify(targetRelative)}`,
    );
  }
  if (!VALID_SYNC_KINDS.includes(entry.kind)) {
    throw new ItemPackageError(
      "INVALID_SYNC_ENTRY",
      `Sync entry kind must be one of ${VALID_SYNC_KINDS.join(", ")}, got ${JSON.stringify(entry.kind)}`,
    );
  }
  return {
    sourcePath: path.resolve(entry.sourcePath),
    targetRelative,
    kind: entry.kind,
  };
}

export async function buildPackageSyncEntries(packageDir) {
  const resolvedDir = path.resolve(packageDir);
  const spec = await readSpecFromDir(resolvedDir);
  const itemId = assertValidItemId(spec.itemId);

  const declaredFiles = await resolveDeclaredPackageFiles(resolvedDir, spec);
  const manifestSource = path.join(resolvedDir, PACKAGE_FILES.MANIFEST);
  if (!(await fileExists(manifestSource))) {
    throw new ItemPackageError("MISSING_FILE", `Missing required package file: ${PACKAGE_FILES.MANIFEST}`, {
      path: PACKAGE_FILES.MANIFEST,
    });
  }

  const entries = packageSyncTargets(itemId, declaredFiles, resolvedDir, spec);
  return validatePackageSyncEntries(entries, resolvedDir);
}

export function packageSyncTargets(itemId, declaredFiles, resolvedDir, spec) {
  assertValidItemId(itemId);
  const manifestSource = path.join(resolvedDir, PACKAGE_FILES.MANIFEST);
  const rawEntries = [
    {
      sourcePath: path.join(resolvedDir, PACKAGE_FILES.LUA),
      targetRelative: `custom_items/${itemId}/item.lua`,
      kind: "lua",
    },
    {
      sourcePath: path.join(resolvedDir, PACKAGE_FILES.XML),
      targetRelative: `custom_items/${itemId}/item.xml`,
      kind: "xml",
    },
    {
      sourcePath: path.join(resolvedDir, PACKAGE_FILES.SPEC),
      targetRelative: `custom_items/${itemId}/spec.json`,
      kind: "xml",
    },
    {
      sourcePath: manifestSource,
      targetRelative: `custom_items/${itemId}/manifest.json`,
      kind: "xml",
    },
    {
      sourcePath: path.join(resolvedDir, PACKAGE_FILES.ICON),
      targetRelative: `resources/gfx/items/collectibles/custom/${itemId}.png`,
      kind: "art",
    },
  ];

  const effects = new Set(getDeclaredEffectAssetPaths(spec));
  for (const file of declaredFiles) {
    if (CORE_FILE_SET.has(file)) continue;
    const asset = normalizeSafeRelativePath(file, "asset path");
    rawEntries.push({
      sourcePath: path.resolve(resolvedDir, asset),
      targetRelative: effects.has(asset)
        ? `resources/gfx/effects/custom/${itemId}/${spec.parts ? asset : path.posix.basename(asset)}`
        : `resources/gfx/tears/custom/${itemId}/${asset}`,
      kind: "art",
    });
  }

  return rawEntries;
}

async function validatePackageSyncEntries(entries, resolvedDir) {
  const validated = [];
  const seenTargets = new Set();
  for (const rawEntry of entries) {
    const entry = validateSyncEntry(rawEntry);
    if (!isPathInside(resolvedDir, entry.sourcePath)) {
      throw new ItemPackageError(
        "INVALID_PATH",
        `Sync source escapes package directory: ${entry.sourcePath}`,
      );
    }
    if (!(await fileExists(entry.sourcePath))) {
      throw new ItemPackageError(
        "MISSING_FILE",
        `Missing required package file for sync: ${path.relative(resolvedDir, entry.sourcePath)}`,
      );
    }
    if (seenTargets.has(entry.targetRelative)) {
      throw new ItemPackageError(
        "DUPLICATE_SYNC_TARGET",
        `Duplicate sync target path: ${entry.targetRelative}`,
      );
    }
    seenTargets.add(entry.targetRelative);
    validated.push(entry);
  }

  return validated;
}
