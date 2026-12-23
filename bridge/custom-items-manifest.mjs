import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { detectIsaacProcesses } from "./isaac-session.mjs";
import {
  assertValidItemId,
  isPathInside,
  readItemPackage,
  VALID_ITEM_TYPES,
} from "./item-package.mjs";
import {
  parseXmlDocument,
  validateItemPackage,
  validateItemSpec,
  validateItemXml,
} from "./item-validate.mjs";
import { syncCustomPackages } from "./sync-mod.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const REPO_DEMO_MOD_DIR = path.resolve(REPO_ROOT, "demo", "live-sprite-swap");
const REPO_RUNTIME_GENERATED_DIR = path.resolve(REPO_ROOT, "runtime", "generated");

export const CUSTOM_ITEMS_START_MARKER = "<!-- WORKBENCH_CUSTOM_ITEMS_START -->";
export const CUSTOM_ITEMS_END_MARKER = "<!-- WORKBENCH_CUSTOM_ITEMS_END -->";
export const CUSTOM_ITEMS_LOADER_MARKER = "-- WORKBENCH_CUSTOM_ITEMS_LOADER";

const GENERATED_PASSIVE_PATTERN = /^generated passive (?:[0-9]{2}|1[01][0-9]|12[0-7])$/i;
const GENERATED_ACTIVE_PATTERN = /^generated active 0[0-7]$/i;
const GENERATOR_QUALITY_PATTERN = /^generator q?[0-4]$/i;
const RESERVED_EXACT_NAMES = new Set([
  "singularity terminal",
  "ember orb",
  "ai item",
]);

const PREFERRED_XML_ATTR_ORDER = [
  "name",
  "description",
  "gfx",
  "quality",
  "cache",
  "maxcharges",
];

export class CustomItemsManifestError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "CustomItemsManifestError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeNameKey(name) {
  return String(name).trim().replace(/\s+/g, " ").toLowerCase();
}

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function escapeLuaString(value) {
  return String(value)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t");
}

function isSameOrInsidePath(parentDir, targetPath) {
  const parent = path.resolve(parentDir).toLowerCase();
  const target = path.resolve(targetPath).toLowerCase();
  return parent === target || isPathInside(parentDir, targetPath);
}

export function isReservedShellItemName(name) {
  if (typeof name !== "string") return false;
  const normalized = normalizeNameKey(name);
  if (!normalized) return false;
  if (RESERVED_EXACT_NAMES.has(normalized)) return true;
  if (GENERATED_PASSIVE_PATTERN.test(normalized)) return true;
  if (GENERATED_ACTIVE_PATTERN.test(normalized)) return true;
  if (GENERATOR_QUALITY_PATTERN.test(normalized)) return true;
  return false;
}

export function extractItemNamesFromItemsXml(itemsXml) {
  if (typeof itemsXml !== "string" || itemsXml.trim().length === 0) {
    throw new CustomItemsManifestError(
      "INVALID_ITEMS_XML",
      "items.xml must be a non-empty XML string.",
    );
  }

  const parsed = parseXmlDocument(itemsXml);
  if (!parsed.ok) {
    throw new CustomItemsManifestError(
      "INVALID_ITEMS_XML",
      `Failed to parse items.xml: ${parsed.error}`,
      { line: parsed.line },
    );
  }

  if (parsed.root.tag !== "items") {
    throw new CustomItemsManifestError(
      "INVALID_ITEMS_XML",
      `Expected <items> root element in items.xml, got <${parsed.root.tag}>.`,
      { rootTag: parsed.root.tag },
    );
  }

  const names = [];
  for (const child of parsed.root.children) {
    if (child.tag !== "passive" && child.tag !== "active") {
      continue;
    }
    if (typeof child.attrs?.name === "string" && child.attrs.name.trim().length > 0) {
      names.push(child.attrs.name);
    }
  }
  return names;
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function stripCustomItemsBlock(itemsXml) {
  const startCount = countOccurrences(itemsXml, CUSTOM_ITEMS_START_MARKER);
  const endCount = countOccurrences(itemsXml, CUSTOM_ITEMS_END_MARKER);

  if (startCount === 0 && endCount === 0) {
    return itemsXml;
  }

  if (startCount !== 1 || endCount !== 1) {
    throw new CustomItemsManifestError(
      "CORRUPT_CUSTOM_ITEMS_BLOCK",
      `Expected at most one custom items delimiter block in items.xml (found ${startCount} start and ${endCount} end markers).`,
      { startCount, endCount },
    );
  }

  const startIdx = itemsXml.indexOf(CUSTOM_ITEMS_START_MARKER);
  const endIdx = itemsXml.indexOf(CUSTOM_ITEMS_END_MARKER);
  if (endIdx < startIdx) {
    throw new CustomItemsManifestError(
      "CORRUPT_CUSTOM_ITEMS_BLOCK",
      "Custom items end marker appears before start marker in items.xml.",
    );
  }

  const blockRegex = /[ \t]*<!-- WORKBENCH_CUSTOM_ITEMS_START -->[\s\S]*?<!-- WORKBENCH_CUSTOM_ITEMS_END -->(?:\r?\n)?/;
  return itemsXml.replace(blockRegex, "");
}

function formatCollectibleXmlLine(element, attributes) {
  const attrPairs = [];
  const emitted = new Set(["id"]);

  for (const key of PREFERRED_XML_ATTR_ORDER) {
    if (Object.hasOwn(attributes, key) && attributes[key] !== undefined) {
      attrPairs.push(`${key}="${escapeXmlAttr(attributes[key])}"`);
      emitted.add(key);
    }
  }

  const remainingKeys = Object.keys(attributes)
    .filter((key) => !emitted.has(key) && attributes[key] !== undefined)
    .sort();
  for (const key of remainingKeys) {
    attrPairs.push(`${key}="${escapeXmlAttr(attributes[key])}"`);
  }

  return `<${element} ${attrPairs.join(" ")} />`;
}

export function isCollectibleInItemsXml(itemsXml, descriptor) {
  if (typeof itemsXml !== "string" || !itemsXml.trim() || !isPlainObject(descriptor)) {
    return false;
  }
  const startIdx = itemsXml.indexOf(CUSTOM_ITEMS_START_MARKER);
  const endIdx = itemsXml.indexOf(CUSTOM_ITEMS_END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return false;
  }
  const xmlText = typeof descriptor.xml === "string" ? descriptor.xml : "";
  if (!xmlText.trim()) return false;
  const spec = isPlainObject(descriptor.spec) ? descriptor.spec : null;
  const xmlResult = validateItemXml(
    xmlText,
    spec ?? (typeof descriptor.itemId === "string" ? { itemId: descriptor.itemId } : null),
  );
  if (!xmlResult.valid) return false;
  const expectedLine = formatCollectibleXmlLine(xmlResult.element, xmlResult.attributes);
  const blockBody = itemsXml.slice(startIdx + CUSTOM_ITEMS_START_MARKER.length, endIdx);
  return blockBody.includes(expectedLine);
}

export function ensureCustomItemsRegistryLoader(mainLuaSource) {
  if (typeof mainLuaSource !== "string") {
    return { changed: false, source: mainLuaSource, reason: "invalid-source" };
  }
  if (/["']custom_items\.registry["']/.test(mainLuaSource)) {
    return { changed: false, source: mainLuaSource };
  }
  const modMatch = mainLuaSource.match(/\blocal\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*RegisterMod\s*\(/);
  if (!modMatch) {
    return { changed: false, source: mainLuaSource, reason: "no-register-mod" };
  }
  const modVar = modMatch[1];
  const eol = mainLuaSource.includes("\r\n") ? "\r\n" : "\n";
  const loaderLines = [
    CUSTOM_ITEMS_LOADER_MARKER,
    "do",
    '  local okCustomRegistry, customItemsRegistry = pcall(include, "custom_items.registry")',
    '  if okCustomRegistry and type(customItemsRegistry) == "table" and type(customItemsRegistry.registerAll) == "function" then',
    `    customItemsRegistry.registerAll(${modVar})`,
    "  end",
    "end",
  ].join(eol);
  const separator = mainLuaSource.endsWith("\n") ? "" : eol;
  return {
    changed: true,
    source: `${mainLuaSource}${separator}${loaderLines}${eol}`,
  };
}

function parseExistingRegistryMetadata(registryLua) {
  const metadataById = new Map();
  if (typeof registryLua !== "string" || !registryLua.trim()) {
    return metadataById;
  }
  const entryRegex = /\{([^{}]*?id\s*=\s*"([^"]+)"[^{}]*)\}/g;
  let match;
  while ((match = entryRegex.exec(registryLua)) !== null) {
    const body = match[1];
    const id = match[2];
    const revMatch = body.match(/\brevisionId\s*=\s*"([^"]+)"/);
    const draftMatch = body.match(/\bdraftId\s*=\s*"([^"]+)"/);
    metadataById.set(id.toLowerCase(), {
      revisionId: revMatch ? revMatch[1] : undefined,
      draftId: draftMatch ? draftMatch[1] : undefined,
    });
  }
  return metadataById;
}

export async function readInstalledCustomItemDescriptors(targetModDir) {
  if (typeof targetModDir !== "string" || !targetModDir.trim()) {
    return [];
  }
  const resolvedTarget = path.resolve(targetModDir.trim());
  const customRoot = path.join(resolvedTarget, "custom_items");
  let entries;
  try {
    entries = await readdir(customRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return [];
    }
    throw error;
  }

  let registryMeta = new Map();
  try {
    const existingRegistry = await readFile(path.join(customRoot, "registry.lua"), "utf8");
    registryMeta = parseExistingRegistryMetadata(existingRegistry);
  } catch {
    registryMeta = new Map();
  }

  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const descriptors = [];
  for (const dirName of dirs) {
    const itemDir = path.join(customRoot, dirName);
    let specRaw;
    let xmlRaw;
    try {
      [specRaw, xmlRaw] = await Promise.all([
        readFile(path.join(itemDir, "spec.json"), "utf8"),
        readFile(path.join(itemDir, "item.xml"), "utf8"),
      ]);
    } catch {
      continue;
    }

    let spec;
    try {
      spec = JSON.parse(specRaw);
    } catch {
      continue;
    }

    const specCheck = validateItemSpec(spec);
    if (!specCheck.valid) continue;
    const xmlCheck = validateItemXml(xmlRaw, spec);
    if (!xmlCheck.valid) continue;

    const itemId = assertValidItemId(spec.itemId);
    const prevMeta = registryMeta.get(itemId.toLowerCase());
    descriptors.push({
      itemId,
      spec,
      xml: xmlRaw,
      revisionId: prevMeta?.revisionId,
      draftId: prevMeta?.draftId,
    });
  }

  return descriptors;
}

async function resolvePackageDescriptorForXml(entry, index) {
  if (typeof entry === "string") {
    const report = await validateItemPackage(entry);
    if (!report.valid) {
      throw new CustomItemsManifestError(
        "VALIDATION_FAILED",
        `Custom item package validation failed for ${entry}:\n${report.truncatedSummary}`,
        { packageDir: report.packageDir, report },
      );
    }
    const pkg = await readItemPackage(entry);
    const xmlResult = validateItemXml(pkg.xml, pkg.spec);
    if (!xmlResult.valid) {
      throw new CustomItemsManifestError(
        "INVALID_PACKAGE_XML",
        `Custom item package XML failed validation for ${entry}: ${xmlResult.errors[0]?.message || "invalid XML"}`,
        { errors: xmlResult.errors },
      );
    }
    return {
      itemId: assertValidItemId(pkg.spec.itemId),
      spec: pkg.spec,
      element: xmlResult.element,
      attributes: xmlResult.attributes,
      name: xmlResult.attributes.name,
    };
  }

  if (!isPlainObject(entry)) {
    throw new CustomItemsManifestError(
      "INVALID_ARGUMENT",
      `customPackages[${index}] must be a package directory path or descriptor object.`,
    );
  }

  if (typeof entry.packageDir === "string" && entry.xml === undefined) {
    return resolvePackageDescriptorForXml(entry.packageDir, index);
  }

  if (typeof entry.xml !== "string" || entry.xml.trim().length === 0) {
    throw new CustomItemsManifestError(
      "INVALID_PACKAGE_DESCRIPTOR",
      `customPackages[${index}] is missing a non-empty xml string.`,
    );
  }

  const spec = entry.spec ?? null;
  if (spec !== null) {
    const specResult = validateItemSpec(spec);
    if (!specResult.valid) {
      throw new CustomItemsManifestError(
        "VALIDATION_FAILED",
        `customPackages[${index}] spec failed validation: ${specResult.errors[0]?.message || "invalid spec"}`,
        { errors: specResult.errors },
      );
    }
  }

  const xmlResult = validateItemXml(
    entry.xml,
    spec ?? (typeof entry.itemId === "string" ? { itemId: entry.itemId } : null),
  );
  if (!xmlResult.valid) {
    throw new CustomItemsManifestError(
      "INVALID_PACKAGE_XML",
      `customPackages[${index}] xml failed validation: ${xmlResult.errors[0]?.message || "invalid XML"}`,
      { errors: xmlResult.errors },
    );
  }

  const rawItemId = entry.itemId ?? spec?.itemId ?? xmlResult.attributes?.id;
  const itemId = assertValidItemId(rawItemId);

  return {
    itemId,
    spec,
    element: xmlResult.element,
    attributes: xmlResult.attributes,
    name: xmlResult.attributes.name,
  };
}

export async function mergeCustomItemsXml(baseItemsXml, customPackages = []) {
  if (typeof baseItemsXml !== "string" || baseItemsXml.trim().length === 0) {
    throw new CustomItemsManifestError(
      "INVALID_ITEMS_XML",
      "baseItemsXml must be a non-empty XML string.",
    );
  }
  if (!Array.isArray(customPackages)) {
    throw new CustomItemsManifestError(
      "INVALID_ARGUMENT",
      "customPackages must be an array.",
    );
  }

  const strippedBaseXml = stripCustomItemsBlock(baseItemsXml);
  const existingNames = extractItemNamesFromItemsXml(strippedBaseXml);

  if (customPackages.length === 0) {
    return strippedBaseXml;
  }

  const existingNameKeys = new Set(existingNames.map((name) => normalizeNameKey(name)));
  const batchNameKeys = new Set();
  const batchItemIds = new Set();
  const resolvedItems = [];

  for (let i = 0; i < customPackages.length; i += 1) {
    const item = await resolvePackageDescriptorForXml(customPackages[i], i);
    const nameKey = normalizeNameKey(item.name);
    const idKey = item.itemId.toLowerCase();

    if (isReservedShellItemName(item.name)) {
      throw new CustomItemsManifestError(
        "RESERVED_ITEM_NAME_COLLISION",
        `Custom item "${item.name}" (${item.itemId}) collides with a reserved shell or generator collectible name.`,
        { itemId: item.itemId, name: item.name },
      );
    }

    if (existingNameKeys.has(nameKey)) {
      throw new CustomItemsManifestError(
        "EXISTING_ITEM_NAME_COLLISION",
        `Custom item "${item.name}" (${item.itemId}) collides with an existing collectible in items.xml.`,
        { itemId: item.itemId, name: item.name },
      );
    }

    if (batchNameKeys.has(nameKey)) {
      throw new CustomItemsManifestError(
        "DUPLICATE_CUSTOM_ITEM_NAME",
        `Duplicate custom item name "${item.name}" detected in customPackages batch (case-insensitive).`,
        { itemId: item.itemId, name: item.name },
      );
    }

    if (batchItemIds.has(idKey)) {
      throw new CustomItemsManifestError(
        "DUPLICATE_CUSTOM_ITEM_ID",
        `Duplicate custom itemId "${item.itemId}" detected in customPackages batch.`,
        { itemId: item.itemId, name: item.name },
      );
    }

    batchNameKeys.add(nameKey);
    batchItemIds.add(idKey);
    resolvedItems.push(item);
  }

  const closeTagMatch = /([ \t]*)(<\/items\s*>)([\s\S]*)$/.exec(strippedBaseXml);
  if (!closeTagMatch) {
    throw new CustomItemsManifestError(
      "INVALID_ITEMS_XML",
      "Could not locate closing </items> tag in baseItemsXml.",
    );
  }

  const eol = strippedBaseXml.includes("\r\n") ? "\r\n" : "\n";
  const insertPos = closeTagMatch.index;
  const beforeClose = strippedBaseXml.slice(0, insertPos);
  const closeTagAndAfter = strippedBaseXml.slice(insertPos);

  const entryLines = resolvedItems.map(
    (item) => `  ${formatCollectibleXmlLine(item.element, item.attributes)}`,
  );

  let mergedXml;
  if (beforeClose.endsWith("\n")) {
    const block = [
      `  ${CUSTOM_ITEMS_START_MARKER}`,
      ...entryLines,
      `  ${CUSTOM_ITEMS_END_MARKER}`,
    ].join(eol);
    mergedXml = `${beforeClose}${block}${eol}${closeTagAndAfter}`;
  } else {
    const compactBlock = `${CUSTOM_ITEMS_START_MARKER}${entryLines.map((l) => l.trim()).join("")}${CUSTOM_ITEMS_END_MARKER}`;
    mergedXml = `${beforeClose}${compactBlock}${closeTagAndAfter}`;
  }

  const reparsed = parseXmlDocument(mergedXml);
  if (!reparsed.ok || reparsed.root.tag !== "items") {
    throw new CustomItemsManifestError(
      "INVALID_MERGED_XML",
      `Merged items.xml failed XML verification: ${reparsed.ok ? `unexpected root <${reparsed.root.tag}>` : reparsed.error}`,
    );
  }

  return mergedXml;
}

function normalizeRegistryEntry(rawEntry, index, options = {}) {
  if (!isPlainObject(rawEntry)) {
    throw new CustomItemsManifestError(
      "INVALID_ARGUMENT",
      `customPackages[${index}] must be a descriptor object for registry generation.`,
    );
  }

  const spec = isPlainObject(rawEntry.spec) ? rawEntry.spec : null;
  const rawId = rawEntry.itemId ?? rawEntry.id ?? spec?.itemId;
  const id = assertValidItemId(rawId);

  const rawName = rawEntry.name ?? spec?.name;
  if (typeof rawName !== "string" || rawName.trim().length === 0) {
    throw new CustomItemsManifestError(
      "INVALID_PACKAGE_DESCRIPTOR",
      `customPackages[${index}] (${id}) is missing a non-empty item name.`,
      { itemId: id },
    );
  }
  const name = rawName.trim();

  if (isReservedShellItemName(name)) {
    throw new CustomItemsManifestError(
      "RESERVED_ITEM_NAME_COLLISION",
      `Custom item "${name}" (${id}) collides with a reserved shell or generator collectible name.`,
      { itemId: id, name },
    );
  }

  const itemType = rawEntry.itemType ?? spec?.itemType;
  if (!VALID_ITEM_TYPES.includes(itemType)) {
    throw new CustomItemsManifestError(
      "INVALID_PACKAGE_DESCRIPTOR",
      `customPackages[${index}] (${id}) must declare itemType "passive" or "active", got ${JSON.stringify(itemType)}.`,
      { itemId: id, itemType },
    );
  }

  const revisionMap = isPlainObject(options.revisionIds) ? options.revisionIds : null;
  const revisionIdCandidate =
    rawEntry.revisionId ??
    (revisionMap ? revisionMap[id] : undefined) ??
    options.defaultRevisionId ??
    null;
  const revisionId =
    typeof revisionIdCandidate === "string" && revisionIdCandidate.trim().length > 0
      ? revisionIdCandidate.trim()
      : null;

  const draftIdCandidate = rawEntry.draftId ?? options.draftId ?? null;
  const draftId =
    typeof draftIdCandidate === "string" && draftIdCandidate.trim().length > 0
      ? draftIdCandidate.trim()
      : null;

  return {
    id,
    name,
    itemType,
    revisionId,
    draftId,
  };
}

export function generateCustomItemsRegistryLua(customPackages = [], options = {}) {
  if (!Array.isArray(customPackages)) {
    throw new CustomItemsManifestError(
      "INVALID_ARGUMENT",
      "customPackages must be an array.",
    );
  }

  const seenIds = new Set();
  const seenNames = new Set();
  const entries = [];

  for (let i = 0; i < customPackages.length; i += 1) {
    const entry = normalizeRegistryEntry(customPackages[i], i, options);
    const idKey = entry.id.toLowerCase();
    const nameKey = normalizeNameKey(entry.name);

    if (seenIds.has(idKey)) {
      throw new CustomItemsManifestError(
        "DUPLICATE_CUSTOM_ITEM_ID",
        `Duplicate custom itemId "${entry.id}" in registry generation.`,
        { itemId: entry.id },
      );
    }
    if (seenNames.has(nameKey)) {
      throw new CustomItemsManifestError(
        "DUPLICATE_CUSTOM_ITEM_NAME",
        `Duplicate custom item name "${entry.name}" in registry generation.`,
        { itemId: entry.id, name: entry.name },
      );
    }

    seenIds.add(idKey);
    seenNames.add(nameKey);
    entries.push(entry);
  }

  const entryBlocks = entries.map((entry) => {
    const fields = [
      `    id = "${escapeLuaString(entry.id)}",`,
      `    name = "${escapeLuaString(entry.name)}",`,
      `    itemType = "${escapeLuaString(entry.itemType)}",`,
      entry.revisionId !== null
        ? `    revisionId = "${escapeLuaString(entry.revisionId)}",`
        : "    revisionId = nil,",
    ];
    if (entry.draftId !== null) {
      fields.push(`    draftId = "${escapeLuaString(entry.draftId)}",`);
    }
    fields.push(`    modulePath = "custom_items." .. "${escapeLuaString(entry.id)}" .. ".item",`);
    return `  {\n${fields.join("\n")}\n  },`;
  });

  const entriesSection =
    entryBlocks.length > 0
      ? `local ENTRIES = {\n${entryBlocks.join("\n")}\n}`
      : "local ENTRIES = {}";

  return [
    "-- Auto-generated by bridge/custom-items-manifest.mjs (Milestone 10).",
    "-- Loads workbench custom items as real collectibles via Isaac.GetItemIdByName().",
    "-- Never allocates or mutates Generated Passive 00-127 / Generated Active 00-07 shell slots.",
    "",
    entriesSection,
    "",
    "local function jsonEscape(value)",
    '  local text = tostring(value or "")',
    '  text = string.gsub(text, "\\\\", "\\\\\\\\")',
    '  text = string.gsub(text, \'"\', \'\\\\"\')',
    '  text = string.gsub(text, "\\b", "\\\\b")',
    '  text = string.gsub(text, "\\f", "\\\\f")',
    '  text = string.gsub(text, "\\n", "\\\\n")',
    '  text = string.gsub(text, "\\r", "\\\\r")',
    '  text = string.gsub(text, "\\t", "\\\\t")',
    "  return text",
    "end",
    "",
    "local function emitScenarioLog(logFn, entry, eventName, detail)",
    "  local parts = {",
    '    \'"itemId":"\' .. jsonEscape(entry.id) .. \'"\',',
    "  }",
    '  if entry.draftId and entry.draftId ~= "" then',
    '    table.insert(parts, \'"draftId":"\' .. jsonEscape(entry.draftId) .. \'"\')',
    "  end",
    '  if entry.revisionId and entry.revisionId ~= "" then',
    '    table.insert(parts, \'"revisionId":"\' .. jsonEscape(entry.revisionId) .. \'"\')',
    "  end",
    '  table.insert(parts, \'"event":"\' .. jsonEscape(eventName) .. \'"\')',
    '  if detail and detail ~= "" then',
    '    table.insert(parts, \'"detail":"\' .. jsonEscape(detail) .. \'"\')',
    "  end",
    '  local line = "[WORKBENCH_SCENARIO] {" .. table.concat(parts, ",") .. "}"',
    '  if type(logFn) == "function" then',
    "    logFn(line)",
    "  end",
    "  return line",
    "end",
    "",
    "local function resolveLogFn(deps, isaacApi)",
    '  if deps and type(deps.log) == "function" then',
    "    return deps.log",
    "  end",
    '  if isaacApi and type(isaacApi.DebugString) == "function" then',
    "    return function(line)",
    "      isaacApi.DebugString(line)",
    "    end",
    "  end",
    '  if type(print) == "function" then',
    "    return print",
    "  end",
    "  return nil",
    "end",
    "",
    "local function registerAll(mod, deps)",
    "  local isaacApi = (deps and deps.Isaac) or Isaac",
    '  local requireFn = (deps and (deps.include or deps.require)) or (type(include) == "function" and include or require)',
    "  local logFn = resolveLogFn(deps, isaacApi)",
    "  local results = {",
    "    loaded = {},",
    "    blocked = {},",
    "    failed = {},",
    "    byId = {},",
    "  }",
    "",
    "  for _, entry in ipairs(ENTRIES) do",
    "    local collectibleId = -1",
    '    if isaacApi and type(isaacApi.GetItemIdByName) == "function" then',
    "      local okLookup, resolved = pcall(isaacApi.GetItemIdByName, entry.name)",
    '      if okLookup and type(resolved) == "number" then',
    "        collectibleId = resolved",
    "      end",
    "    end",
    "",
    "    if collectibleId <= 0 then",
    '      local reason = "Collectible " .. tostring(entry.name) .. " is not registered in items.xml (Isaac.GetItemIdByName returned " .. tostring(collectibleId) .. "); restart Isaac after syncing content/items.xml"',
    '      emitScenarioLog(logFn, entry, "blocked", reason)',
    "      table.insert(results.blocked, {",
    "        id = entry.id,",
    "        name = entry.name,",
    "        collectibleId = collectibleId,",
    "        reason = reason,",
    "      })",
    "    else",
    "      local okRequire, itemModuleOrErr = pcall(requireFn, entry.modulePath)",
    '      if not okRequire or type(itemModuleOrErr) ~= "table" or type(itemModuleOrErr.register) ~= "function" then',
    "        local errMsg = not okRequire",
    '          and ("Failed to require " .. tostring(entry.modulePath) .. ": " .. tostring(itemModuleOrErr))',
    '          or ("Module " .. tostring(entry.modulePath) .. " must return a table with register(mod, collectibleId)")',
    '        emitScenarioLog(logFn, entry, "assert_fail", errMsg)',
    "        table.insert(results.failed, {",
    "          id = entry.id,",
    "          name = entry.name,",
    "          collectibleId = collectibleId,",
    "          error = errMsg,",
    "        })",
    "      else",
    "        local okRegister, registerErr = pcall(itemModuleOrErr.register, mod, collectibleId)",
    "        if not okRegister then",
    '          local errMsg = "Failed to register " .. tostring(entry.id) .. " (collectibleId=" .. tostring(collectibleId) .. "): " .. tostring(registerErr)',
    '          emitScenarioLog(logFn, entry, "assert_fail", errMsg)',
    "          table.insert(results.failed, {",
    "            id = entry.id,",
    "            name = entry.name,",
    "            collectibleId = collectibleId,",
    "            error = errMsg,",
    "          })",
    "        else",
    '          local detail = "Registered real collectible ID " .. tostring(collectibleId) .. " for " .. tostring(entry.name)',
    '          emitScenarioLog(logFn, entry, "loaded", detail)',
    "          results.byId[entry.id] = collectibleId",
    "          table.insert(results.loaded, {",
    "            id = entry.id,",
    "            name = entry.name,",
    "            itemType = entry.itemType,",
    "            revisionId = entry.revisionId,",
    "            collectibleId = collectibleId,",
    "          })",
    "        end",
    "      end",
    "    end",
    "  end",
    "",
    "  return results",
    "end",
    "",
    "return {",
    "  ENTRIES = ENTRIES,",
    "  registerAll = registerAll,",
    "}",
    "",
  ].join("\n");
}

function assertSafeTargetModDir(targetModDir) {
  if (typeof targetModDir !== "string" || !targetModDir.trim()) {
    throw new CustomItemsManifestError(
      "INVALID_TARGET_MOD_DIR",
      "targetModDir must be a non-empty directory path.",
    );
  }
  const resolvedTarget = path.resolve(targetModDir.trim());
  if (/save.*\.dat$|\.dat$/i.test(resolvedTarget)) {
    throw new CustomItemsManifestError(
      "UNSAFE_TARGET_MOD_DIR",
      `Refusing to target save file path: ${resolvedTarget}`,
    );
  }
  if (isSameOrInsidePath(REPO_DEMO_MOD_DIR, resolvedTarget)) {
    throw new CustomItemsManifestError(
      "FORBIDDEN_TARGET_DIR",
      "Refusing to mutate repository source mod directory demo/live-sprite-swap/. Sync to an installed mod directory instead.",
      { targetModDir: resolvedTarget },
    );
  }
  if (isSameOrInsidePath(REPO_RUNTIME_GENERATED_DIR, resolvedTarget)) {
    throw new CustomItemsManifestError(
      "FORBIDDEN_TARGET_DIR",
      "Refusing to write custom collectibles into runtime/generated/.",
      { targetModDir: resolvedTarget },
    );
  }
  return resolvedTarget;
}

async function assertIsaacClosedForItemsXmlMerge(options = {}) {
  if (typeof options.isaacRunning === "boolean") {
    if (options.isaacRunning) {
      throw new CustomItemsManifestError(
        "ISAAC_RUNNING_RESTART_REQUIRED",
        "Isaac is currently running. Close Isaac before merging content/items.xml, then sync and relaunch.",
      );
    }
    return;
  }

  const detectProcesses = options.detectProcesses ?? detectIsaacProcesses;
  let status;
  try {
    status = await detectProcesses(options.processOptions);
  } catch (error) {
    throw new CustomItemsManifestError(
      "PROCESS_CHECK_FAILED",
      `Refusing to merge content/items.xml because Isaac process status could not be verified: ${error?.message || String(error)}`,
    );
  }

  if (status?.state === "error") {
    throw new CustomItemsManifestError(
      "PROCESS_CHECK_FAILED",
      `Refusing to merge content/items.xml because Isaac process status could not be verified: ${status.message || "unknown error"}`,
    );
  }

  if (status?.isaacRunning) {
    throw new CustomItemsManifestError(
      "ISAAC_RUNNING_RESTART_REQUIRED",
      "Isaac is currently running. Close Isaac before merging content/items.xml, then sync and relaunch.",
      { processStatus: status },
    );
  }
}

export async function syncCustomCollectiblesToMod(
  customPackageDirs,
  targetModDir,
  options = {},
) {
  if (!Array.isArray(customPackageDirs)) {
    throw new CustomItemsManifestError(
      "INVALID_ARGUMENT",
      "customPackageDirs must be an array of package directories or descriptors.",
    );
  }

  const resolvedTarget = assertSafeTargetModDir(targetModDir);
  const luaOnly = Boolean(options.luaOnly);
  const shouldMergeItemsXml = options.mergeItemsXml === true && !luaOnly;
  const preserveInstalled = options.preserveInstalled === true;
  const shouldEnsureMainLuaLoader = options.ensureMainLuaLoader === true;

  if (shouldMergeItemsXml) {
    await assertIsaacClosedForItemsXmlMerge(options);
  }

  const packageDirStrings = [];
  const descriptors = [];

  for (let i = 0; i < customPackageDirs.length; i += 1) {
    const raw = customPackageDirs[i];
    const pkgDir =
      typeof raw === "string"
        ? raw
        : isPlainObject(raw) && typeof raw.packageDir === "string"
          ? raw.packageDir
          : null;

    if (!pkgDir || !pkgDir.trim()) {
      throw new CustomItemsManifestError(
        "INVALID_ARGUMENT",
        `customPackageDirs[${i}] must be a non-empty package directory path or { packageDir, revisionId?, draftId? }.`,
      );
    }

    const resolvedPkgDir = path.resolve(pkgDir.trim());
    const report = await validateItemPackage(resolvedPkgDir);
    if (!report.valid) {
      throw new CustomItemsManifestError(
        "VALIDATION_FAILED",
        `Offline validation failed for custom item package ${resolvedPkgDir}:\n${report.truncatedSummary}`,
        { packageDir: resolvedPkgDir, report },
      );
    }

    const pkg = await readItemPackage(resolvedPkgDir);
    packageDirStrings.push(resolvedPkgDir);
    descriptors.push({
      itemId: pkg.spec.itemId,
      spec: pkg.spec,
      xml: pkg.xml,
      packageDir: resolvedPkgDir,
      revisionId: isPlainObject(raw) ? raw.revisionId : undefined,
      draftId: isPlainObject(raw) ? raw.draftId : undefined,
      validationReport: report,
    });
  }

  let effectiveDescriptors = descriptors;
  if (preserveInstalled) {
    const installedDescriptors = await readInstalledCustomItemDescriptors(resolvedTarget);
    const incomingIds = new Set(descriptors.map((item) => item.itemId.toLowerCase()));
    const keptInstalled = installedDescriptors.filter(
      (item) => !incomingIds.has(item.itemId.toLowerCase()),
    );
    effectiveDescriptors = [...keptInstalled, ...descriptors].sort((a, b) =>
      a.itemId.localeCompare(b.itemId),
    );
  }

  // Generate registry & compute merged items.xml BEFORE mutating targetModDir so any collision fails atomically.
  const registryLua = generateCustomItemsRegistryLua(effectiveDescriptors, options);

  const itemsXmlFullPath = path.resolve(resolvedTarget, "content", "items.xml");
  if (!isPathInside(resolvedTarget, itemsXmlFullPath)) {
    throw new CustomItemsManifestError(
      "UNSAFE_TARGET_MOD_DIR",
      "Resolved content/items.xml path escapes targetModDir.",
    );
  }

  let mergedItemsXml = null;
  if (shouldMergeItemsXml) {
    let baseItemsXml;
    try {
      baseItemsXml = await readFile(itemsXmlFullPath, "utf8");
    } catch (error) {
      throw new CustomItemsManifestError(
        "MISSING_TARGET_ITEMS_XML",
        `Could not read content/items.xml in target mod directory "${resolvedTarget}": ${error?.message || String(error)}`,
        { path: itemsXmlFullPath, causeCode: error?.code },
      );
    }
    mergedItemsXml = await mergeCustomItemsXml(baseItemsXml, effectiveDescriptors);
  }

  const syncResult = await syncCustomPackages(packageDirStrings, resolvedTarget, {
    luaOnly,
    validate: false,
  });

  const registryFullPath = path.resolve(resolvedTarget, "custom_items", "registry.lua");
  if (!isPathInside(resolvedTarget, registryFullPath)) {
    throw new CustomItemsManifestError(
      "UNSAFE_TARGET_MOD_DIR",
      "Resolved custom_items/registry.lua path escapes targetModDir.",
    );
  }
  await mkdir(path.dirname(registryFullPath), { recursive: true });
  await writeFile(registryFullPath, registryLua, "utf8");

  if (shouldMergeItemsXml && mergedItemsXml !== null) {
    await writeFile(itemsXmlFullPath, mergedItemsXml, "utf8");
  }

  let mainLuaUpdated = false;
  if (shouldEnsureMainLuaLoader) {
    const mainLuaFullPath = path.resolve(resolvedTarget, "main.lua");
    if (isPathInside(resolvedTarget, mainLuaFullPath)) {
      let existingMainLua = null;
      try {
        existingMainLua = await readFile(mainLuaFullPath, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      if (existingMainLua !== null) {
        const loaderResult = ensureCustomItemsRegistryLoader(existingMainLua);
        if (loaderResult.changed) {
          await writeFile(mainLuaFullPath, loaderResult.source, "utf8");
          mainLuaUpdated = true;
        }
      }
    }
  }

  return {
    ok: true,
    targetModDir: resolvedTarget,
    luaOnly,
    packages: effectiveDescriptors.map((item) => ({
      itemId: item.itemId,
      name: item.spec.name,
      itemType: item.spec.itemType,
      revisionId: item.revisionId ?? options.revisionIds?.[item.itemId] ?? options.defaultRevisionId ?? null,
      packageDir: item.packageDir ?? null,
    })),
    copied: syncResult.copied,
    registryPath: "custom_items/registry.lua",
    registryLua,
    itemsXmlMerged: shouldMergeItemsXml,
    itemsXmlPath: shouldMergeItemsXml ? "content/items.xml" : null,
    mainLuaUpdated,
  };
}
