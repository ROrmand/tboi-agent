import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

export const DEFAULT_WORKBENCH_DRAFTS_DIR = path.join(
  REPO_ROOT,
  "runtime",
  "workbench",
  "drafts",
);

export const SCHEMA_VERSION = 1;
export const VALID_ITEM_TYPES = Object.freeze(["passive", "active"]);

const DRAFT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const REVISION_ID_PATTERN = /^rev-[0-9]{4,}$/;
const REVISION_FILE_PATTERN = /^(rev-[0-9]{4,})\.json$/;

const MAX_TITLE_LENGTH = 200;
const MAX_TEXT_FIELD_LENGTH = 20_000;
const RETRYABLE_RENAME_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

export class WorkbenchStoreError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "WorkbenchStoreError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPathInside(parentDir, childPath) {
  const relative = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function canonicalizeForJson(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForJson(item));
  }
  if (isPlainObject(value)) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalizeForJson(value[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function computeRevisionContentHash(payload) {
  const content = {
    schemaVersion: SCHEMA_VERSION,
    title: payload.title,
    prompt: payload.prompt,
    refinement: payload.refinement,
    quality: payload.quality,
    itemType: payload.itemType,
    notes: payload.notes,
  };

  for (const extKey of [
    "packagePath",
    "validationReport",
    "spec",
    "artifacts",
    "reviewState",
    "authoring",
  ]) {
    if (payload[extKey] !== undefined) {
      content[extKey] = payload[extKey];
    }
  }

  const serialized = JSON.stringify(canonicalizeForJson(content));
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

function formatRevisionId(revisionNumber) {
  return `rev-${String(revisionNumber).padStart(4, "0")}`;
}

function deriveDraftTitle(title, prompt) {
  const trimmedTitle = title.trim();
  if (trimmedTitle) {
    return trimmedTitle.length > 80 ? `${trimmedTitle.slice(0, 79)}…` : trimmedTitle;
  }
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine;
  }
  return "Untitled Draft";
}

function derivePromptSnippet(prompt) {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  const collapsed = firstLine.replace(/\s+/g, " ");
  return collapsed.length > 120 ? `${collapsed.slice(0, 119)}…` : collapsed;
}

function assertValidDraftId(draftId) {
  if (typeof draftId !== "string" || !DRAFT_ID_PATTERN.test(draftId)) {
    throw new WorkbenchStoreError(
      "INVALID_DRAFT_ID",
      `Invalid draftId "${String(draftId)}". Expected 2–64 alphanumeric, hyphen, or underscore characters.`,
      { draftId },
    );
  }
}

function assertValidRevisionId(revisionId, fieldName = "revisionId") {
  if (typeof revisionId !== "string" || !REVISION_ID_PATTERN.test(revisionId)) {
    throw new WorkbenchStoreError(
      "INVALID_REVISION_ID",
      `Invalid ${fieldName} "${String(revisionId)}". Expected format "rev-0001".`,
      { [fieldName]: revisionId },
    );
  }
}

function validateStringField(value, fieldName, maxLength) {
  if (value === undefined) return "";
  if (typeof value !== "string") {
    throw new WorkbenchStoreError(
      "INVALID_INPUT",
      `Field "${fieldName}" must be a string.`,
      { field: fieldName },
    );
  }
  if (value.includes("\0")) {
    throw new WorkbenchStoreError(
      "INVALID_INPUT",
      `Field "${fieldName}" must not contain null bytes.`,
      { field: fieldName },
    );
  }
  if (value.length > maxLength) {
    throw new WorkbenchStoreError(
      "INVALID_INPUT",
      `Field "${fieldName}" exceeds maximum length of ${maxLength} characters.`,
      { field: fieldName, maxLength },
    );
  }
  return value;
}

function validateQuality(quality) {
  if (typeof quality !== "number" || !Number.isInteger(quality) || quality < 0 || quality > 4) {
    throw new WorkbenchStoreError(
      "INVALID_INPUT",
      `Field "quality" must be an integer between 0 and 4 (received ${JSON.stringify(quality)}).`,
      { field: "quality", value: quality },
    );
  }
  return quality;
}

function validateItemType(itemType) {
  if (typeof itemType !== "string" || !VALID_ITEM_TYPES.includes(itemType)) {
    throw new WorkbenchStoreError(
      "INVALID_INPUT",
      `Field "itemType" must be "passive" or "active" (received ${JSON.stringify(itemType)}).`,
      { field: "itemType", value: itemType },
    );
  }
  return itemType;
}

function validateOptionalExtensionFields(input) {
  const extensions = {};

  if (input.packagePath !== undefined) {
    if (input.packagePath !== null && (typeof input.packagePath !== "string" || input.packagePath.includes("\0"))) {
      throw new WorkbenchStoreError(
        "INVALID_INPUT",
        'Field "packagePath" must be a string or null.',
        { field: "packagePath" },
      );
    }
    extensions.packagePath = input.packagePath;
  }

  for (const objField of [
    "validationReport",
    "spec",
    "artifacts",
    "reviewState",
    "authoring",
  ]) {
    if (input[objField] !== undefined) {
      if (input[objField] !== null && !isPlainObject(input[objField])) {
        throw new WorkbenchStoreError(
          "INVALID_INPUT",
          `Field "${objField}" must be a plain object or null.`,
          { field: objField },
        );
      }
      extensions[objField] = structuredClone(input[objField]);
    }
  }

  return extensions;
}

function validateDraftInput(input, { allowParentRevisionId = false } = {}) {
  if (!isPlainObject(input)) {
    throw new WorkbenchStoreError("INVALID_INPUT", "Draft input must be an object.");
  }

  const title = validateStringField(input.title, "title", MAX_TITLE_LENGTH);
  const prompt = validateStringField(input.prompt, "prompt", MAX_TEXT_FIELD_LENGTH);
  const refinement = validateStringField(input.refinement, "refinement", MAX_TEXT_FIELD_LENGTH);
  const notes = validateStringField(input.notes, "notes", MAX_TEXT_FIELD_LENGTH);
  const quality = validateQuality(input.quality);
  const itemType = validateItemType(input.itemType);
  const extensions = validateOptionalExtensionFields(input);

  let parentRevisionId;
  if (allowParentRevisionId && input.parentRevisionId !== undefined) {
    if (input.parentRevisionId === null) {
      parentRevisionId = null;
    } else {
      assertValidRevisionId(input.parentRevisionId, "parentRevisionId");
      parentRevisionId = input.parentRevisionId;
    }
  }

  return {
    title,
    prompt,
    refinement,
    quality,
    itemType,
    notes,
    parentRevisionId,
    extensions,
  };
}

async function renameWithRetry(source, target, attempts = 12) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      lastError = error;
      if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt === attempts - 1) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, "utf8");
    await renameWithRetry(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw new WorkbenchStoreError(
      "IO_ERROR",
      `Failed to write "${path.basename(filePath)}": ${error?.message || String(error)}`,
      { path: filePath, causeCode: error?.code },
    );
  }
}

async function writeImmutableRevisionFile(filePath, revision) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify(revision, null, 2)}\n`;
  try {
    await writeFile(filePath, payload, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new WorkbenchStoreError(
        "REVISION_CONFLICT",
        `Immutable revision file "${path.basename(filePath)}" already exists and cannot be overwritten.`,
        { path: filePath, revisionId: revision.revisionId },
      );
    }
    throw new WorkbenchStoreError(
      "IO_ERROR",
      `Failed to write revision "${revision.revisionId}": ${error?.message || String(error)}`,
      { path: filePath, causeCode: error?.code },
    );
  }
}

async function readJsonFile(filePath, { allowMissing = false, notFoundCode, corruptCode, label }) {
  let raw;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (allowMissing) return null;
      throw new WorkbenchStoreError(notFoundCode, `${label} not found.`, { path: filePath });
    }
    throw new WorkbenchStoreError(
      "IO_ERROR",
      `Could not read ${label}: ${error?.message || String(error)}`,
      { path: filePath, causeCode: error?.code },
    );
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new WorkbenchStoreError(
      corruptCode,
      `${label} contains invalid JSON: ${error?.message || String(error)}`,
      { path: filePath },
    );
  }
}

function validateStoredRevision(raw, expectedDraftId, expectedRevisionId) {
  if (!isPlainObject(raw)) {
    throw new WorkbenchStoreError(
      "CORRUPT_DRAFT",
      `Revision "${expectedRevisionId}" in draft "${expectedDraftId}" is not a JSON object.`,
      { draftId: expectedDraftId, revisionId: expectedRevisionId },
    );
  }

  if (
    raw.schemaVersion !== SCHEMA_VERSION ||
    raw.draftId !== expectedDraftId ||
    raw.revisionId !== expectedRevisionId ||
    !Number.isInteger(raw.revisionNumber) ||
    raw.revisionNumber < 1 ||
    (raw.parentRevisionId !== null && !REVISION_ID_PATTERN.test(String(raw.parentRevisionId))) ||
    typeof raw.createdAt !== "string" ||
    typeof raw.title !== "string" ||
    typeof raw.prompt !== "string" ||
    typeof raw.refinement !== "string" ||
    typeof raw.notes !== "string" ||
    typeof raw.quality !== "number" ||
    !Number.isInteger(raw.quality) ||
    raw.quality < 0 ||
    raw.quality > 4 ||
    !VALID_ITEM_TYPES.includes(raw.itemType) ||
    typeof raw.contentHash !== "string"
  ) {
    throw new WorkbenchStoreError(
      "CORRUPT_DRAFT",
      `Revision "${expectedRevisionId}" in draft "${expectedDraftId}" failed schema validation.`,
      { draftId: expectedDraftId, revisionId: expectedRevisionId },
    );
  }

  const expectedHash = computeRevisionContentHash(raw);
  if (raw.contentHash !== expectedHash) {
    throw new WorkbenchStoreError(
      "CORRUPT_DRAFT",
      `Revision "${expectedRevisionId}" in draft "${expectedDraftId}" failed content hash verification.`,
      { draftId: expectedDraftId, revisionId: expectedRevisionId },
    );
  }

  return structuredClone(raw);
}

function validateStoredDraftMeta(raw, expectedDraftId) {
  if (!isPlainObject(raw)) {
    throw new WorkbenchStoreError(
      "CORRUPT_DRAFT",
      `Draft metadata for "${expectedDraftId}" is not a JSON object.`,
      { draftId: expectedDraftId },
    );
  }

  if (
    raw.schemaVersion !== SCHEMA_VERSION ||
    raw.draftId !== expectedDraftId ||
    typeof raw.title !== "string" ||
    typeof raw.createdAt !== "string" ||
    typeof raw.updatedAt !== "string" ||
    !Number.isInteger(raw.latestRevisionNumber) ||
    raw.latestRevisionNumber < 1 ||
    !REVISION_ID_PATTERN.test(String(raw.latestRevisionId)) ||
    !Number.isInteger(raw.revisionCount) ||
    raw.revisionCount < 1
  ) {
    throw new WorkbenchStoreError(
      "CORRUPT_DRAFT",
      `Draft metadata for "${expectedDraftId}" failed schema validation.`,
      { draftId: expectedDraftId },
    );
  }

  return normalizeDraftSummary(raw);
}

function buildLatestRevisionPreview(revision) {
  return {
    revisionId: revision.revisionId,
    revisionNumber: revision.revisionNumber,
    createdAt: revision.createdAt,
    title: revision.title,
    promptSnippet: derivePromptSnippet(revision.prompt),
    quality: revision.quality,
    itemType: revision.itemType,
    contentHash: revision.contentHash,
  };
}

function normalizeDraftSummary(meta) {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: meta.draftId,
    draftId: meta.draftId,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    latestRevisionNumber: meta.latestRevisionNumber,
    latestRevisionId: meta.latestRevisionId,
    revisionCount: meta.revisionCount,
    latestRevision: isPlainObject(meta.latestRevision)
      ? structuredClone(meta.latestRevision)
      : null,
  };
}

function sortDraftsNewestFirst(drafts) {
  return [...drafts].sort((a, b) => {
    const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (!Number.isNaN(updatedDiff) && updatedDiff !== 0) return updatedDiff;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt.localeCompare(a.updatedAt);
    const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (!Number.isNaN(createdDiff) && createdDiff !== 0) return createdDiff;
    return b.draftId.localeCompare(a.draftId);
  });
}

function generateDraftId(nowDate) {
  const stamp = nowDate
    .toISOString()
    .replace(/[-:.TZ]/g, "")
    .slice(0, 14);
  const suffix = randomBytes(4).toString("hex");
  return `draft-${stamp}-${suffix}`;
}

function resolveBaseDir(explicitBaseDir) {
  if (explicitBaseDir !== undefined) {
    if (typeof explicitBaseDir !== "string" || !explicitBaseDir.trim()) {
      throw new WorkbenchStoreError(
        "INVALID_INPUT",
        "Store baseDir must be a non-empty string when provided.",
      );
    }
    return path.resolve(explicitBaseDir);
  }

  if (typeof process.env.WORKBENCH_DRAFTS_DIR === "string" && process.env.WORKBENCH_DRAFTS_DIR.trim()) {
    return path.resolve(process.env.WORKBENCH_DRAFTS_DIR.trim());
  }

  return DEFAULT_WORKBENCH_DRAFTS_DIR;
}

export function createWorkbenchStore(options = {}) {
  const baseDir = resolveBaseDir(options.baseDir);
  const nowFn = typeof options.now === "function" ? options.now : () => new Date();
  const indexPath = path.join(baseDir, "index.json");

  let writeQueue = Promise.resolve();

  function enqueueWrite(task) {
    const result = writeQueue.then(task, task);
    writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function currentTimestamp() {
    const date = new Date(nowFn());
    if (Number.isNaN(date.getTime())) {
      throw new WorkbenchStoreError("INVALID_INPUT", "Clock returned an invalid timestamp.");
    }
    return date;
  }

  function resolveDraftDir(draftId) {
    assertValidDraftId(draftId);
    const draftDir = path.resolve(baseDir, draftId);
    if (!isPathInside(baseDir, draftDir)) {
      throw new WorkbenchStoreError(
        "INVALID_DRAFT_ID",
        `Draft path for "${draftId}" escapes workbench draft store root.`,
        { draftId },
      );
    }
    return draftDir;
  }

  function resolveRevisionPath(draftId, revisionId) {
    const draftDir = resolveDraftDir(draftId);
    assertValidRevisionId(revisionId);
    const revisionsDir = path.join(draftDir, "revisions");
    const revPath = path.resolve(revisionsDir, `${revisionId}.json`);
    if (!isPathInside(revisionsDir, revPath)) {
      throw new WorkbenchStoreError(
        "INVALID_REVISION_ID",
        `Revision path for "${revisionId}" escapes draft revisions directory.`,
        { draftId, revisionId },
      );
    }
    return revPath;
  }

  async function scanDraftsFromDisk() {
    let entries;
    try {
      entries = await readdir(baseDir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw new WorkbenchStoreError(
        "IO_ERROR",
        `Could not list workbench drafts directory: ${error?.message || String(error)}`,
        { path: baseDir, causeCode: error?.code },
      );
    }

    const drafts = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!DRAFT_ID_PATTERN.test(entry.name)) continue;
      const metaPath = path.join(baseDir, entry.name, "draft.json");
      const rawMeta = await readJsonFile(metaPath, {
        allowMissing: false,
        notFoundCode: "CORRUPT_DRAFT",
        corruptCode: "CORRUPT_DRAFT",
        label: `Draft metadata for "${entry.name}"`,
      });
      drafts.push(validateStoredDraftMeta(rawMeta, entry.name));
    }

    return sortDraftsNewestFirst(drafts);
  }

  async function readIndexSummaries() {
    const rawIndex = await readJsonFile(indexPath, {
      allowMissing: true,
      notFoundCode: "CORRUPT_STORE",
      corruptCode: "CORRUPT_STORE",
      label: "Workbench drafts index",
    });

    if (rawIndex === null) {
      return scanDraftsFromDisk();
    }

    if (!isPlainObject(rawIndex) || rawIndex.schemaVersion !== SCHEMA_VERSION || !Array.isArray(rawIndex.drafts)) {
      throw new WorkbenchStoreError(
        "CORRUPT_STORE",
        "Workbench drafts index has an invalid schema.",
        { path: indexPath },
      );
    }

    const seen = new Set();
    const summaries = [];
    for (const entry of rawIndex.drafts) {
      if (!isPlainObject(entry) || typeof entry.draftId !== "string" || !DRAFT_ID_PATTERN.test(entry.draftId)) {
        throw new WorkbenchStoreError(
          "CORRUPT_STORE",
          "Workbench drafts index contains an invalid draft entry.",
          { path: indexPath },
        );
      }
      if (seen.has(entry.draftId)) {
        throw new WorkbenchStoreError(
          "CORRUPT_STORE",
          `Workbench drafts index contains duplicate draftId "${entry.draftId}".`,
          { path: indexPath, draftId: entry.draftId },
        );
      }
      seen.add(entry.draftId);
      summaries.push(validateStoredDraftMeta(entry, entry.draftId));
    }

    return sortDraftsNewestFirst(summaries);
  }

  async function writeIndexSummaries(summaries) {
    const sorted = sortDraftsNewestFirst(summaries);
    const payload = {
      schemaVersion: SCHEMA_VERSION,
      updatedAt: currentTimestamp().toISOString(),
      drafts: sorted,
    };
    await writeJsonAtomic(indexPath, payload);
  }

  async function listDrafts() {
    const summaries = await readIndexSummaries();
    return summaries.map((summary) => structuredClone(summary));
  }

  async function getRevision(draftId, revisionId) {
    const revPath = resolveRevisionPath(draftId, revisionId);
    const draftMetaPath = path.join(resolveDraftDir(draftId), "draft.json");

    let raw;
    try {
      raw = await readJsonFile(revPath, {
        allowMissing: false,
        notFoundCode: "REVISION_NOT_FOUND",
        corruptCode: "CORRUPT_DRAFT",
        label: `Revision "${revisionId}"`,
      });
    } catch (error) {
      if (error instanceof WorkbenchStoreError && error.code === "REVISION_NOT_FOUND") {
        const draftExists = await stat(draftMetaPath)
          .then(() => true)
          .catch(() => false);
        if (!draftExists) {
          throw new WorkbenchStoreError(
            "DRAFT_NOT_FOUND",
            `Draft "${draftId}" not found.`,
            { draftId },
          );
        }
      }
      throw error;
    }

    return validateStoredRevision(raw, draftId, revisionId);
  }

  async function getDraft(draftId) {
    const draftDir = resolveDraftDir(draftId);
    const metaPath = path.join(draftDir, "draft.json");
    const revisionsDir = path.join(draftDir, "revisions");

    const rawMeta = await readJsonFile(metaPath, {
      allowMissing: false,
      notFoundCode: "DRAFT_NOT_FOUND",
      corruptCode: "CORRUPT_DRAFT",
      label: `Draft "${draftId}"`,
    });
    const draft = validateStoredDraftMeta(rawMeta, draftId);

    let fileNames;
    try {
      fileNames = await readdir(revisionsDir);
    } catch (error) {
      throw new WorkbenchStoreError(
        "CORRUPT_DRAFT",
        `Could not read revisions for draft "${draftId}": ${error?.message || String(error)}`,
        { draftId, path: revisionsDir },
      );
    }

    const revisionEntries = [];
    for (const fileName of fileNames) {
      const match = fileName.match(REVISION_FILE_PATTERN);
      if (!match) continue;
      const revisionId = match[1];
      const revPath = path.join(revisionsDir, fileName);
      const rawRev = await readJsonFile(revPath, {
        allowMissing: false,
        notFoundCode: "CORRUPT_DRAFT",
        corruptCode: "CORRUPT_DRAFT",
        label: `Revision "${revisionId}"`,
      });
      revisionEntries.push(validateStoredRevision(rawRev, draftId, revisionId));
    }

    if (revisionEntries.length === 0) {
      throw new WorkbenchStoreError(
        "CORRUPT_DRAFT",
        `Draft "${draftId}" has no valid revisions.`,
        { draftId },
      );
    }

    revisionEntries.sort((a, b) => a.revisionNumber - b.revisionNumber);

    return {
      draft: structuredClone(draft),
      revisions: revisionEntries,
    };
  }

  async function createDraft(input) {
    const validated = validateDraftInput(input, { allowParentRevisionId: false });

    return enqueueWrite(async () => {
      const existingSummaries = await readIndexSummaries();
      const nowDate = currentTimestamp();
      const createdAt = nowDate.toISOString();

      let draftId;
      if (input.draftId !== undefined) {
        assertValidDraftId(input.draftId);
        draftId = input.draftId;
        if (existingSummaries.some((entry) => entry.draftId === draftId)) {
          throw new WorkbenchStoreError(
            "DRAFT_CONFLICT",
            `Draft "${draftId}" already exists.`,
            { draftId },
          );
        }
      } else {
        draftId = generateDraftId(nowDate);
        while (existingSummaries.some((entry) => entry.draftId === draftId)) {
          draftId = generateDraftId(nowDate);
        }
      }

      const revisionNumber = 1;
      const revisionId = formatRevisionId(revisionNumber);
      const revisionPayload = {
        schemaVersion: SCHEMA_VERSION,
        draftId,
        revisionId,
        revisionNumber,
        parentRevisionId: null,
        createdAt,
        title: validated.title,
        prompt: validated.prompt,
        refinement: validated.refinement,
        quality: validated.quality,
        itemType: validated.itemType,
        notes: validated.notes,
        ...validated.extensions,
      };
      const revision = {
        ...revisionPayload,
        contentHash: computeRevisionContentHash(revisionPayload),
      };

      const draftSummary = normalizeDraftSummary({
        schemaVersion: SCHEMA_VERSION,
        draftId,
        title: deriveDraftTitle(validated.title, validated.prompt),
        createdAt,
        updatedAt: createdAt,
        latestRevisionNumber: revisionNumber,
        latestRevisionId: revisionId,
        revisionCount: 1,
        latestRevision: buildLatestRevisionPreview(revision),
      });

      const draftDir = resolveDraftDir(draftId);
      const revPath = resolveRevisionPath(draftId, revisionId);
      const metaPath = path.join(draftDir, "draft.json");

      await writeImmutableRevisionFile(revPath, revision);
      await writeJsonAtomic(metaPath, draftSummary);
      await writeIndexSummaries([draftSummary, ...existingSummaries]);

      return {
        draft: structuredClone(draftSummary),
        revision: structuredClone(revision),
      };
    });
  }

  async function saveRevision(draftId, input) {
    assertValidDraftId(draftId);
    const validated = validateDraftInput(input, { allowParentRevisionId: true });

    return enqueueWrite(async () => {
      const draftDir = resolveDraftDir(draftId);
      const metaPath = path.join(draftDir, "draft.json");

      const rawMeta = await readJsonFile(metaPath, {
        allowMissing: false,
        notFoundCode: "DRAFT_NOT_FOUND",
        corruptCode: "CORRUPT_DRAFT",
        label: `Draft "${draftId}"`,
      });
      const existingDraft = validateStoredDraftMeta(rawMeta, draftId);

      const parentRevisionId =
        validated.parentRevisionId === undefined
          ? existingDraft.latestRevisionId
          : validated.parentRevisionId;

      if (parentRevisionId !== null) {
        const parentPath = resolveRevisionPath(draftId, parentRevisionId);
        const parentExists = await stat(parentPath)
          .then(() => true)
          .catch(() => false);
        if (!parentExists) {
          throw new WorkbenchStoreError(
            "REVISION_NOT_FOUND",
            `Parent revision "${parentRevisionId}" does not exist in draft "${draftId}".`,
            { draftId, parentRevisionId },
          );
        }
      }

      const existingSummaries = await readIndexSummaries();
      const nowDate = currentTimestamp();
      const createdAt = nowDate.toISOString();
      const nextRevisionNumber = existingDraft.latestRevisionNumber + 1;
      const revisionId = formatRevisionId(nextRevisionNumber);

      const revisionPayload = {
        schemaVersion: SCHEMA_VERSION,
        draftId,
        revisionId,
        revisionNumber: nextRevisionNumber,
        parentRevisionId,
        createdAt,
        title: validated.title,
        prompt: validated.prompt,
        refinement: validated.refinement,
        quality: validated.quality,
        itemType: validated.itemType,
        notes: validated.notes,
        ...validated.extensions,
      };
      const revision = {
        ...revisionPayload,
        contentHash: computeRevisionContentHash(revisionPayload),
      };

      const updatedDraft = normalizeDraftSummary({
        schemaVersion: SCHEMA_VERSION,
        draftId,
        title: deriveDraftTitle(validated.title, validated.prompt),
        createdAt: existingDraft.createdAt,
        updatedAt: createdAt,
        latestRevisionNumber: nextRevisionNumber,
        latestRevisionId: revisionId,
        revisionCount: existingDraft.revisionCount + 1,
        latestRevision: buildLatestRevisionPreview(revision),
      });

      const revPath = resolveRevisionPath(draftId, revisionId);
      await writeImmutableRevisionFile(revPath, revision);
      await writeJsonAtomic(metaPath, updatedDraft);

      const filteredSummaries = existingSummaries.filter((entry) => entry.draftId !== draftId);
      await writeIndexSummaries([updatedDraft, ...filteredSummaries]);

      return {
        draft: structuredClone(updatedDraft),
        revision: structuredClone(revision),
      };
    });
  }

  return Object.freeze({
    baseDir,
    listDrafts,
    getDraft,
    getRevision,
    createDraft,
    saveRevision,
  });
}
