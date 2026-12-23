import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { DEFAULT_WORKBENCH_DRAFTS_DIR } from "./workbench-store.mjs";

export const SCHEMA_VERSION = 1;
export const DEFAULT_MAX_LOG_BYTES = 131_072; // 128 KiB
export const DEFAULT_MAX_ERROR_CHARS = 1200;
export const ALLOWED_SAVE_SLOTS = Object.freeze([2, 3]);
export const VALID_SCENARIO_STATUSES = Object.freeze(["pass", "fail", "blocked"]);
export const VALID_EVENT_TYPES = Object.freeze([
  "loaded",
  "equipped",
  "triggered",
  "assert_pass",
  "assert_fail",
  "blocked",
]);

export const DEFAULT_SCENARIOS_DIR = path.resolve(
  DEFAULT_WORKBENCH_DRAFTS_DIR,
  "..",
  "scenarios",
);

const DRAFT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/;
const REVISION_ID_PATTERN = /^rev-[0-9]{4,}$/;
const RETRYABLE_RENAME_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);
const HEADER_PEEK_BYTES = 4096;
const MAX_OBSERVED_CHARS = 4000;
const MAX_SCENARIO_FIELD_CHARS = 1000;

export class LogScenarioError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "LogScenarioError";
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

function isBlockedSecretPath(filePath) {
  if (typeof filePath !== "string" || !filePath.trim()) return true;
  const base = path.basename(filePath).toLowerCase();
  return base === ".env" || base.startsWith(".env.");
}

function assertValidDraftId(draftId) {
  if (typeof draftId !== "string" || !DRAFT_ID_PATTERN.test(draftId)) {
    throw new LogScenarioError(
      "INVALID_DRAFT_ID",
      `Invalid draftId "${String(draftId)}". Expected 2–64 alphanumeric, hyphen, or underscore characters.`,
      { draftId },
    );
  }
}

function assertValidRevisionId(revisionId) {
  if (typeof revisionId !== "string" || !REVISION_ID_PATTERN.test(revisionId)) {
    throw new LogScenarioError(
      "INVALID_REVISION_ID",
      `Invalid revisionId "${String(revisionId)}". Expected format "rev-0001".`,
      { revisionId },
    );
  }
}

export function validateSaveSlot(saveSlot) {
  const numeric = typeof saveSlot === "string" && /^\d+$/.test(saveSlot.trim())
    ? Number(saveSlot.trim())
    : saveSlot;

  if (numeric === 1) {
    throw new LogScenarioError(
      "SAVE_SLOT_1_FORBIDDEN",
      "Save File 1 is strictly forbidden for live testing. Use Save File 2 or 3 only.",
      { saveSlot: numeric },
    );
  }

  if (typeof numeric !== "number" || !Number.isInteger(numeric) || !ALLOWED_SAVE_SLOTS.includes(numeric)) {
    throw new LogScenarioError(
      "INVALID_SAVE_SLOT",
      `Invalid saveSlot ${JSON.stringify(saveSlot)}. Live acceptance testing is restricted strictly to Save File 2 or 3.`,
      { saveSlot },
    );
  }

  return numeric;
}

export function validateScenarioStatus(status) {
  if (typeof status !== "string" || !VALID_SCENARIO_STATUSES.includes(status)) {
    throw new LogScenarioError(
      "INVALID_STATUS",
      `Invalid scenario status ${JSON.stringify(status)}. Expected "pass", "fail", or "blocked".`,
      { status },
    );
  }
  return status;
}

export function resolveScenariosDir({ scenariosDir, draftsDir } = {}) {
  if (typeof scenariosDir === "string" && scenariosDir.trim()) {
    return path.resolve(scenariosDir.trim());
  }
  if (typeof draftsDir === "string" && draftsDir.trim()) {
    return path.resolve(draftsDir.trim(), "..", "scenarios");
  }
  if (typeof process.env.WORKBENCH_DRAFTS_DIR === "string" && process.env.WORKBENCH_DRAFTS_DIR.trim()) {
    return path.resolve(process.env.WORKBENCH_DRAFTS_DIR.trim(), "..", "scenarios");
  }
  return DEFAULT_SCENARIOS_DIR;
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
    throw new LogScenarioError(
      "IO_ERROR",
      `Failed to write "${path.basename(filePath)}": ${error?.message || String(error)}`,
      { path: filePath, causeCode: error?.code },
    );
  }
}

export async function tailIsaacLog(logPath, { maxBytes = DEFAULT_MAX_LOG_BYTES } = {}) {
  const safeMaxBytes =
    Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_LOG_BYTES;

  if (typeof logPath !== "string" || !logPath.trim()) {
    return {
      exists: false,
      logPath: null,
      bytesRead: 0,
      totalBytes: 0,
      truncated: false,
      content: "",
      headerContent: "",
    };
  }

  const resolvedPath = path.resolve(logPath.trim());
  if (isBlockedSecretPath(resolvedPath)) {
    throw new LogScenarioError(
      "DISALLOWED_LOG_PATH",
      "Refusing to read an invalid or secret-bearing file path.",
      { logPath: resolvedPath },
    );
  }

  let info;
  try {
    info = await stat(resolvedPath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return {
        exists: false,
        logPath: resolvedPath,
        bytesRead: 0,
        totalBytes: 0,
        truncated: false,
        content: "",
        headerContent: "",
      };
    }
    throw new LogScenarioError(
      "IO_ERROR",
      `Could not stat Isaac log "${resolvedPath}": ${error?.message || String(error)}`,
      { path: resolvedPath, causeCode: error?.code },
    );
  }

  if (!info.isFile()) {
    return {
      exists: false,
      logPath: resolvedPath,
      bytesRead: 0,
      totalBytes: 0,
      truncated: false,
      content: "",
      headerContent: "",
    };
  }

  const totalBytes = info.size;
  if (totalBytes === 0) {
    return {
      exists: true,
      logPath: resolvedPath,
      bytesRead: 0,
      totalBytes: 0,
      truncated: false,
      content: "",
      headerContent: "",
    };
  }

  const fh = await open(resolvedPath, "r");
  try {
    const truncated = totalBytes > safeMaxBytes;
    const readLength = truncated ? safeMaxBytes : totalBytes;
    const startOffset = truncated ? totalBytes - readLength : 0;

    const tailBuffer = Buffer.allocUnsafe(readLength);
    let offsetInBuf = 0;
    while (offsetInBuf < readLength) {
      const { bytesRead } = await fh.read(
        tailBuffer,
        offsetInBuf,
        readLength - offsetInBuf,
        startOffset + offsetInBuf,
      );
      if (bytesRead === 0) break;
      offsetInBuf += bytesRead;
    }

    let content = tailBuffer.subarray(0, offsetInBuf).toString("utf8");
    if (truncated) {
      const firstNewline = content.indexOf("\n");
      if (firstNewline !== -1 && firstNewline < 512) {
        content = content.slice(firstNewline + 1);
      }
    }

    let headerContent = "";
    if (truncated) {
      const headerLength = Math.min(HEADER_PEEK_BYTES, totalBytes);
      const headerBuffer = Buffer.allocUnsafe(headerLength);
      const { bytesRead: headerRead } = await fh.read(headerBuffer, 0, headerLength, 0);
      headerContent = headerBuffer.subarray(0, headerRead).toString("utf8");
    }

    return {
      exists: true,
      logPath: resolvedPath,
      bytesRead: offsetInBuf,
      totalBytes,
      truncated,
      content,
      headerContent,
    };
  } finally {
    await fh.close();
  }
}

function stripIsaacLogPrefix(line) {
  return line
    .replace(/^\[(?:INFO|WARN|WARNING|ERR|ERROR|DEBUG)\]\s*-\s*/i, "")
    .replace(/^\[Lua\]\s*/i, "")
    .trim();
}

export function extractVersionsFromLog(logText) {
  const text = typeof logText === "string" ? logText : "";
  let gameVersion = null;
  let fallbackGameVersion = null;
  let repentogonVersion = null;

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const fullGameMatch = line.match(
      /(Binding of Isaac:\s*Repentance\+?\s+v[0-9A-Za-z._-]+)/i,
    );
    if (fullGameMatch) {
      gameVersion = fullGameMatch[1].trim();
    } else {
      const shortGameMatch = line.match(/\bGame Version:\s*([A-Za-z0-9._-]+)/i);
      if (shortGameMatch) {
        fallbackGameVersion = shortGameMatch[1].trim();
      }
    }

    const jsonRgonMatch = line.match(/"repentogon_version"\s*:\s*"([^"]+)"/i);
    if (jsonRgonMatch) {
      repentogonVersion = jsonRgonMatch[1].trim();
      continue;
    }

    const textRgonMatch = line.match(
      /(?:^|[\s\[\]-])REPENTOGON(?:\])?(?:\s+version)?\s*[:=]?\s+(v?\d+(?:\.\d+)+(?:[A-Za-z0-9._-]*)?|dev\s+build)\b/i,
    );
    if (textRgonMatch) {
      repentogonVersion = textRgonMatch[1].trim();
    }
  }

  return {
    gameVersion: gameVersion || fallbackGameVersion || null,
    repentogonVersion: repentogonVersion || null,
  };
}

const STRUCTURED_EVENT_REGEX = /\[(WORKBENCH_SCENARIO|TBOI_WORKBENCH)\]\s*(\{.*)\s*$/;

function isLuaErrorStartLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return false;
  if (STRUCTURED_EVENT_REGEX.test(line)) return false;

  if (/Error in\s+"[^"]+"\s+call:/i.test(line)) return true;
  if (/^(?:\[[^\]]+\]\s*-\s*)?(?:\[Lua\]\s*)?(?:ERR:|\[ERR\]|\[ERROR\]|Lua Error:)/i.test(line)) {
    return true;
  }
  if (/\[Lua\].*(?:\bError\b|syntax error|attempt to |bad argument #|stack overflow|nil value)/i.test(line)) {
    return true;
  }
  if (/\bluamod\b.*\b(?:error|failed|exception|syntax error|nil value)\b/i.test(line)) {
    return true;
  }
  if (/\.lua:\d+:\s*(?:attempt to |syntax error|bad argument #|unexpected symbol|'.*' expected|stack overflow|nil value|invalid|error)/i.test(line)) {
    return true;
  }
  return false;
}

function isStackTracebackHeader(rawLine) {
  return /^(?:(?:\[[^\]]+\]\s*-\s*)?(?:\[Lua\]\s*)?)?stack traceback:\s*$/i.test(rawLine.trim());
}

function isStackTraceFrameLine(rawLine) {
  if (!rawLine || !rawLine.trim()) return false;
  if (STRUCTURED_EVENT_REGEX.test(rawLine)) return false;
  if (isLuaErrorStartLine(rawLine)) return false;

  if (/^[\t ]{2,}\S/.test(rawLine)) return true;
  const cleaned = stripIsaacLogPrefix(rawLine);
  if (/^(?:\[C\]|\.\.\.|[A-Za-z]:[\\/]|\/|custom_items[\\/]).*:\s*(?:in\s+|\d+:)/.test(cleaned)) {
    return true;
  }
  if (/^\(\.\.\.tail calls\.\.\.\)$/i.test(cleaned)) return true;
  if (/\bin\s+(?:function|method|field|local|global|upvalue|main chunk|\?)\b/.test(cleaned)) {
    return true;
  }
  return false;
}

function extractItemIdFromErrorText(text) {
  const customMatch = text.match(/custom_items[\\/]([A-Za-z0-9_-]+)[\\/]/i);
  if (customMatch) return customMatch[1];
  const fileMatch = text.match(/(?:[\\/]|\.\.\.)([A-Za-z0-9_-]+)[\\/]item\.lua\b/i);
  if (fileMatch) return fileMatch[1];
  return null;
}

function extractRevisionIdFromErrorText(text) {
  const match = text.match(/\b(rev-[0-9]{4,})\b/);
  return match ? match[1] : null;
}

export function truncateGameError(
  errorsOrText,
  { maxErrorChars = DEFAULT_MAX_ERROR_CHARS, revisionId = null, itemId = null } = {},
) {
  const safeMaxChars =
    Number.isInteger(maxErrorChars) && maxErrorChars >= 0
      ? maxErrorChars
      : DEFAULT_MAX_ERROR_CHARS;

  let fullText = "";
  if (typeof errorsOrText === "string") {
    fullText = errorsOrText.replace(/\r\n/g, "\n").trim();
  } else if (Array.isArray(errorsOrText) && errorsOrText.length > 0) {
    const scopeParts = [itemId, revisionId].filter(Boolean);
    const scopeLabel = scopeParts.length > 0 ? ` (${scopeParts.join(" @ ")})` : "";
    const blocks = errorsOrText.map((err, index) => {
      if (typeof err === "string") return err.trim();
      const lineTag = Number.isInteger(err?.lineNumber) ? `L${err.lineNumber}: ` : "";
      const revTag =
        err?.revisionId && err.revisionId !== revisionId ? `[${err.revisionId}] ` : "";
      const head = `${index > 0 ? "\n" : ""}${revTag}${lineTag}${String(err?.message || "Unknown game error").trim()}`;
      const stack = Array.isArray(err?.stackLines) && err.stackLines.length > 0
        ? `\n${err.stackLines.join("\n")}`
        : "";
      return `${head}${stack}`;
    });
    fullText = `Game error${scopeLabel} (${errorsOrText.length} issue${errorsOrText.length === 1 ? "" : "s"}):\n${blocks.join("\n")}`;
  }

  if (!fullText || safeMaxChars === 0) return "";
  if (fullText.length <= safeMaxChars) return fullText;

  const marker = "... [truncated]";
  if (safeMaxChars <= marker.length) {
    return marker.slice(0, safeMaxChars);
  }

  const withNewlineBudget = safeMaxChars - marker.length - 1;
  const prefix = fullText.slice(0, Math.max(0, withNewlineBudget)).trimEnd();
  if (prefix.length > 0 && prefix.length + 1 + marker.length <= safeMaxChars) {
    return `${prefix}\n${marker}`;
  }
  return `${fullText.slice(0, safeMaxChars - marker.length)}${marker}`;
}

function doesEventMatchTarget(event, { draftId, revisionId, itemId }) {
  if (draftId && event.draftId && event.draftId !== draftId) {
    return false;
  }
  if (itemId && event.itemId && event.itemId !== itemId) {
    return false;
  }
  if (revisionId) {
    if (event.revisionId) {
      return event.revisionId === revisionId;
    }
    return false;
  }
  if (itemId) {
    return event.itemId === itemId;
  }
  if (draftId) {
    return event.draftId === draftId;
  }
  return true;
}

function doesErrorMatchTarget(err, { draftId, revisionId, itemId }, { hasAnyRevisionContext }) {
  if (draftId && err.draftId && err.draftId !== draftId) {
    return false;
  }
  if (itemId && err.itemId && err.itemId !== itemId) {
    return false;
  }

  if (revisionId) {
    if (err.revisionId) {
      return err.revisionId === revisionId;
    }
    // No explicit or contextual revisionId on this error: match only if it explicitly
    // references this itemId (e.g., load-time syntax error before loaded event ran).
    if (itemId) {
      if (err.itemId === itemId) return true;
      const haystack = `${err.message}\n${(err.stackLines || []).join("\n")}`;
      if (haystack.includes(itemId)) return true;
      return false;
    }
    return !hasAnyRevisionContext;
  }

  if (itemId) {
    if (err.itemId === itemId) return true;
    const haystack = `${err.message}\n${(err.stackLines || []).join("\n")}`;
    return haystack.includes(itemId);
  }

  return true;
}

export function classifyLogScenario({
  logExists = true,
  structuredEvents = [],
  errors = [],
} = {}) {
  if (!logExists) {
    return {
      status: "blocked",
      reason: "Isaac log.txt was not found. Launch Isaac via REPENTOGON on Save File 2 or 3 first.",
    };
  }

  const errList = Array.isArray(errors) ? errors : [];
  const events = Array.isArray(structuredEvents) ? structuredEvents : [];

  if (errList.length > 0) {
    return {
      status: "fail",
      reason: `Detected ${errList.length} Lua/runtime error${errList.length === 1 ? "" : "s"} in Isaac log.txt.`,
    };
  }

  const assertFails = events.filter((evt) => evt.event === "assert_fail");
  if (assertFails.length > 0) {
    const firstDetail = assertFails[0].detail ? `: ${assertFails[0].detail}` : "";
    return {
      status: "fail",
      reason: `Structured scenario reported assert_fail${firstDetail}`,
    };
  }

  const blockedEvents = events.filter((evt) => evt.event === "blocked");
  if (blockedEvents.length > 0) {
    const detail = blockedEvents[blockedEvents.length - 1].detail;
    return {
      status: "blocked",
      reason: detail || "Structured scenario reported blocked.",
    };
  }

  const assertPasses = events.filter((evt) => evt.event === "assert_pass");
  if (assertPasses.length > 0) {
    const validSlotPasses = assertPasses.filter((evt) => {
      if (evt.saveSlot === null || evt.saveSlot === undefined) return true;
      return ALLOWED_SAVE_SLOTS.includes(Number(evt.saveSlot));
    });
    if (validSlotPasses.length === 0) {
      return {
        status: "blocked",
        reason:
          "Structured assert_pass came from a forbidden save slot (Save File 1 is prohibited). Re-test on Save File 2 or 3.",
      };
    }
    return {
      status: "pass",
      reason: `Verified ${validSlotPasses.length} structured assert_pass event${validSlotPasses.length === 1 ? "" : "s"} with no Lua/runtime errors.`,
    };
  }

  if (events.length > 0) {
    return {
      status: "blocked",
      reason:
        "Revision loaded/triggered in log.txt, but no assert_pass event was observed. Record live acceptance manually on Save File 2 or 3.",
    };
  }

  return {
    status: "blocked",
    reason:
      "No matching scenario events for this revision in Isaac log.txt (offline tests and Ack() never count as live acceptance).",
  };
}

export function parseIsaacLog(
  logText,
  {
    draftId = null,
    revisionId = null,
    itemId = null,
    maxErrorChars = DEFAULT_MAX_ERROR_CHARS,
    fallbackHeaderText = "",
  } = {},
) {
  const text = typeof logText === "string" ? logText : "";
  const versions = extractVersionsFromLog(text);
  if ((!versions.gameVersion || !versions.repentogonVersion) && fallbackHeaderText) {
    const headerVersions = extractVersionsFromLog(fallbackHeaderText);
    if (!versions.gameVersion && headerVersions.gameVersion) {
      versions.gameVersion = headerVersions.gameVersion;
    }
    if (!versions.repentogonVersion && headerVersions.repentogonVersion) {
      versions.repentogonVersion = headerVersions.repentogonVersion;
    }
  }

  const lines = text.split(/\r?\n/);
  const allEvents = [];
  const allErrors = [];
  const parseWarnings = [];

  let currentContext = null;
  const contextByItem = new Map();

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const lineNumber = i + 1;

    const eventMatch = rawLine.match(STRUCTURED_EVENT_REGEX);
    if (eventMatch) {
      const tag = eventMatch[1];
      const jsonText = eventMatch[2];
      try {
        const parsed = JSON.parse(jsonText);
        if (!isPlainObject(parsed)) {
          parseWarnings.push({ lineNumber, message: `Structured ${tag} payload was not a JSON object.` });
          continue;
        }
        const evtItemId = typeof parsed.itemId === "string" && parsed.itemId.trim()
          ? parsed.itemId.trim()
          : null;
        const evtRevisionId = typeof parsed.revisionId === "string" && parsed.revisionId.trim()
          ? parsed.revisionId.trim()
          : null;
        const evtDraftId = typeof parsed.draftId === "string" && parsed.draftId.trim()
          ? parsed.draftId.trim()
          : null;
        const evtType = typeof parsed.event === "string" && parsed.event.trim()
          ? parsed.event.trim().toLowerCase()
          : "unknown";
        const evtDetail =
          parsed.detail !== undefined && parsed.detail !== null
            ? String(parsed.detail)
            : "";
        const evtTimestamp = typeof parsed.timestamp === "string" ? parsed.timestamp : null;
        const evtSaveSlot =
          parsed.saveSlot !== undefined && parsed.saveSlot !== null
            ? Number(parsed.saveSlot)
            : null;

        const normalizedEvent = {
          tag,
          draftId: evtDraftId,
          itemId: evtItemId,
          revisionId: evtRevisionId,
          event: evtType,
          detail: evtDetail,
          timestamp: evtTimestamp,
          saveSlot: Number.isInteger(evtSaveSlot) ? evtSaveSlot : null,
          lineNumber,
        };
        allEvents.push(normalizedEvent);

        if (evtRevisionId || evtItemId || evtDraftId) {
          const nextCtx = {
            draftId: evtDraftId || currentContext?.draftId || null,
            itemId: evtItemId || currentContext?.itemId || null,
            revisionId: evtRevisionId || null,
          };
          currentContext = nextCtx;
          if (evtItemId) {
            contextByItem.set(evtItemId, nextCtx);
          }
        }
      } catch (error) {
        parseWarnings.push({
          lineNumber,
          message: `Malformed ${tag} JSON: ${error?.message || String(error)}`,
        });
      }
      continue;
    }

    if (isLuaErrorStartLine(rawLine)) {
      const cleanedMessage = stripIsaacLogPrefix(rawLine);
      const stackLines = [];
      let j = i + 1;
      let inTraceback = false;

      while (j < lines.length) {
        const nextLine = lines[j];
        if (isStackTracebackHeader(nextLine)) {
          inTraceback = true;
          stackLines.push(stripIsaacLogPrefix(nextLine));
          j += 1;
          continue;
        }
        if (inTraceback) {
          if (isStackTraceFrameLine(nextLine)) {
            stackLines.push(nextLine.trimEnd());
            j += 1;
            continue;
          }
          break;
        }
        if (isStackTraceFrameLine(nextLine)) {
          stackLines.push(nextLine.trimEnd());
          j += 1;
          continue;
        }
        break;
      }

      i = j - 1;

      const combinedText = `${cleanedMessage}\n${stackLines.join("\n")}`;
      const explicitRevId = extractRevisionIdFromErrorText(combinedText);
      const explicitItemId = extractItemIdFromErrorText(combinedText);
      const itemCtx = explicitItemId ? contextByItem.get(explicitItemId) : null;
      const effectiveCtx = itemCtx || currentContext;

      const errRevisionId = explicitRevId || effectiveCtx?.revisionId || null;
      const errItemId = explicitItemId || effectiveCtx?.itemId || null;
      const errDraftId = effectiveCtx?.draftId || null;

      allErrors.push({
        lineNumber,
        message: cleanedMessage,
        stackLines,
        draftId: errDraftId,
        itemId: errItemId,
        revisionId: errRevisionId,
      });
    }
  }

  const target = {
    draftId: typeof draftId === "string" && draftId.trim() ? draftId.trim() : null,
    revisionId: typeof revisionId === "string" && revisionId.trim() ? revisionId.trim() : null,
    itemId: typeof itemId === "string" && itemId.trim() ? itemId.trim() : null,
  };
  const hasAnyRevisionContext = allEvents.some((evt) => Boolean(evt.revisionId));

  const structuredEvents = allEvents.filter((evt) => doesEventMatchTarget(evt, target));
  const matchedErrors = allErrors.filter((err) =>
    doesErrorMatchTarget(err, target, { hasAnyRevisionContext }),
  );

  const classification = classifyLogScenario({
    logExists: true,
    structuredEvents,
    errors: matchedErrors,
  });

  let errorSources = matchedErrors;
  if (errorSources.length === 0) {
    const assertFails = structuredEvents.filter((evt) => evt.event === "assert_fail");
    if (assertFails.length > 0) {
      errorSources = assertFails.map((evt) => ({
        lineNumber: evt.lineNumber,
        message: `assert_fail: ${evt.detail || "Scenario assertion failed."}`,
        stackLines: [],
        revisionId: evt.revisionId,
        itemId: evt.itemId,
      }));
    }
  }

  const truncated = truncateGameError(errorSources, {
    maxErrorChars,
    revisionId: target.revisionId || matchedErrors[0]?.revisionId || null,
    itemId: target.itemId || matchedErrors[0]?.itemId || null,
  });

  return {
    gameVersion: versions.gameVersion,
    repentogonVersion: versions.repentogonVersion,
    parsedStatus: classification.status,
    parsedReason: classification.reason,
    structuredEvents,
    allEvents,
    errors: matchedErrors,
    allErrors,
    truncatedError: truncated || null,
    parseWarnings,
  };
}

function sanitizeScenarioSpec(input) {
  const raw = isPlainObject(input.scenario) ? input.scenario : {};
  const clip = (val) =>
    typeof val === "string"
      ? val.replace(/\0/g, "").trim().slice(0, MAX_SCENARIO_FIELD_CHARS)
      : "";

  return {
    setup: clip(raw.setup ?? input.setup ?? ""),
    action: clip(raw.action ?? input.action ?? ""),
    expected: clip(raw.expected ?? input.expectedResult ?? ""),
  };
}

function sanitizeStructuredEvents(events) {
  if (!Array.isArray(events)) return [];
  return events
    .filter((evt) => isPlainObject(evt))
    .slice(0, 200)
    .map((evt) => ({
      tag: typeof evt.tag === "string" ? evt.tag : "WORKBENCH_SCENARIO",
      draftId: typeof evt.draftId === "string" ? evt.draftId : null,
      itemId: typeof evt.itemId === "string" ? evt.itemId : null,
      revisionId: typeof evt.revisionId === "string" ? evt.revisionId : null,
      event: typeof evt.event === "string" ? evt.event : "unknown",
      detail: evt.detail !== undefined && evt.detail !== null ? String(evt.detail).slice(0, 500) : "",
      timestamp: typeof evt.timestamp === "string" ? evt.timestamp : null,
      saveSlot: Number.isInteger(Number(evt.saveSlot)) ? Number(evt.saveSlot) : null,
      lineNumber: Number.isInteger(evt.lineNumber) ? evt.lineNumber : null,
    }));
}

function normalizeOptionalString(value, maxLen = 200) {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\0/g, "").trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function createScenarioStore(options = {}) {
  const scenariosDir = resolveScenariosDir({
    scenariosDir: options.scenariosDir,
    draftsDir: options.draftsDir,
  });
  const nowFn = typeof options.now === "function" ? options.now : () => new Date();

  let writeQueue = Promise.resolve();

  function enqueueWrite(task) {
    const result = writeQueue.then(task, task);
    writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function currentIsoTimestamp() {
    const date = new Date(nowFn());
    if (Number.isNaN(date.getTime())) {
      throw new LogScenarioError("INVALID_INPUT", "Clock returned an invalid timestamp.");
    }
    return date.toISOString();
  }

  function resolveRevisionLedgerPath(draftId, revisionId) {
    assertValidDraftId(draftId);
    assertValidRevisionId(revisionId);
    const ledgerPath = path.resolve(scenariosDir, draftId, `${revisionId}.json`);
    if (!isPathInside(scenariosDir, ledgerPath)) {
      throw new LogScenarioError(
        "UNSAFE_PATH",
        `Scenario ledger path for "${draftId}/${revisionId}" escapes scenarios root.`,
        { draftId, revisionId },
      );
    }
    return ledgerPath;
  }

  async function readLedger(ledgerPath) {
    let raw;
    try {
      raw = await readFile(ledgerPath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw new LogScenarioError(
        "IO_ERROR",
        `Could not read scenario ledger: ${error?.message || String(error)}`,
        { path: ledgerPath, causeCode: error?.code },
      );
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new LogScenarioError(
        "CORRUPT_LEDGER",
        `Scenario ledger contains invalid JSON: ${error?.message || String(error)}`,
        { path: ledgerPath },
      );
    }

    if (!isPlainObject(parsed) || parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.results)) {
      throw new LogScenarioError(
        "CORRUPT_LEDGER",
        "Scenario ledger has an invalid schema.",
        { path: ledgerPath },
      );
    }
    return parsed;
  }

  async function getScenarioResults(draftId, revisionId) {
    if (!draftId || !revisionId) {
      return {
        draftId: draftId || null,
        revisionId: revisionId || null,
        latest: null,
        results: [],
      };
    }
    const ledgerPath = resolveRevisionLedgerPath(draftId, revisionId);
    const existing = await readLedger(ledgerPath);
    if (!existing) {
      return {
        draftId,
        revisionId,
        latest: null,
        results: [],
      };
    }
    const results = structuredClone(existing.results);
    return {
      draftId,
      revisionId,
      latest: results.length > 0 ? structuredClone(results[results.length - 1]) : null,
      results,
    };
  }

  async function recordScenarioResult(input) {
    if (!isPlainObject(input)) {
      throw new LogScenarioError("INVALID_INPUT", "Scenario result input must be an object.");
    }

    assertValidDraftId(input.draftId);
    assertValidRevisionId(input.revisionId);
    const status = validateScenarioStatus(input.status);
    const saveSlot = validateSaveSlot(input.saveSlot);

    const maxErrorChars =
      Number.isInteger(input.maxErrorChars) && input.maxErrorChars >= 0
        ? input.maxErrorChars
        : DEFAULT_MAX_ERROR_CHARS;

    const rawObserved =
      typeof input.observedResult === "string"
        ? input.observedResult.replace(/\0/g, "").trim()
        : "";
    const observedResult =
      rawObserved.length > MAX_OBSERVED_CHARS
        ? rawObserved.slice(0, MAX_OBSERVED_CHARS)
        : rawObserved;

    const rawTruncated =
      typeof input.truncatedError === "string" && input.truncatedError.trim()
        ? truncateGameError(input.truncatedError, {
            maxErrorChars,
            revisionId: input.revisionId,
            itemId: normalizeOptionalString(input.itemId, 128),
          })
        : null;

    const report = {
      schemaVersion: SCHEMA_VERSION,
      draftId: input.draftId,
      revisionId: input.revisionId,
      itemId: normalizeOptionalString(input.itemId, 128),
      status,
      saveSlot,
      gameVersion: normalizeOptionalString(input.gameVersion, 200),
      repentogonVersion: normalizeOptionalString(input.repentogonVersion, 120),
      scenario: sanitizeScenarioSpec(input),
      observedResult,
      structuredEvents: sanitizeStructuredEvents(input.structuredEvents),
      truncatedError: rawTruncated,
      recordedAt: currentIsoTimestamp(),
    };

    return enqueueWrite(async () => {
      const ledgerPath = resolveRevisionLedgerPath(report.draftId, report.revisionId);
      const existing = await readLedger(ledgerPath);
      const results = existing ? [...existing.results, report] : [report];
      const payload = {
        schemaVersion: SCHEMA_VERSION,
        draftId: report.draftId,
        revisionId: report.revisionId,
        updatedAt: report.recordedAt,
        latest: report,
        results,
      };
      await writeJsonAtomic(ledgerPath, payload);
      return {
        report: structuredClone(report),
        latest: structuredClone(report),
        savedResults: structuredClone(results),
        ledgerPath,
      };
    });
  }

  return Object.freeze({
    scenariosDir,
    getScenarioResults,
    recordScenarioResult,
  });
}

export async function inspectIsaacLogScenario({
  draftId = null,
  revisionId = null,
  itemId = null,
  logPath = null,
  scenariosDir = undefined,
  draftsDir = undefined,
  scenarioStore = null,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  maxErrorChars = DEFAULT_MAX_ERROR_CHARS,
  savedOnly = false,
} = {}) {
  const store =
    scenarioStore ||
    createScenarioStore({
      scenariosDir,
      draftsDir,
    });

  const saved =
    draftId && revisionId
      ? await store.getScenarioResults(draftId, revisionId)
      : { draftId: draftId || null, revisionId: revisionId || null, latest: null, results: [] };

  if (savedOnly) {
    return {
      ok: true,
      savedOnly: true,
      draftId: draftId || null,
      revisionId: revisionId || null,
      itemId: itemId || null,
      logExists: false,
      logPath: logPath ? path.resolve(logPath) : null,
      gameVersion: saved.latest?.gameVersion ?? null,
      repentogonVersion: saved.latest?.repentogonVersion ?? null,
      parsedStatus: null,
      parsedReason: "",
      structuredEvents: [],
      errors: [],
      truncatedError: null,
      savedResults: saved.results,
      latestSavedResult: saved.latest,
    };
  }

  const tail = await tailIsaacLog(logPath, { maxBytes });
  if (!tail.exists) {
    const classification = classifyLogScenario({ logExists: false });
    return {
      ok: true,
      savedOnly: false,
      draftId: draftId || null,
      revisionId: revisionId || null,
      itemId: itemId || null,
      logExists: false,
      logPath: tail.logPath,
      bytesRead: 0,
      totalBytes: 0,
      logTruncated: false,
      gameVersion: null,
      repentogonVersion: null,
      parsedStatus: classification.status,
      parsedReason: classification.reason,
      structuredEvents: [],
      errors: [],
      truncatedError: null,
      savedResults: saved.results,
      latestSavedResult: saved.latest,
    };
  }

  const parsed = parseIsaacLog(tail.content, {
    draftId,
    revisionId,
    itemId,
    maxErrorChars,
    fallbackHeaderText: tail.headerContent,
  });

  return {
    ok: true,
    savedOnly: false,
    draftId: draftId || null,
    revisionId: revisionId || null,
    itemId: itemId || null,
    logExists: true,
    logPath: tail.logPath,
    bytesRead: tail.bytesRead,
    totalBytes: tail.totalBytes,
    logTruncated: tail.truncated,
    gameVersion: parsed.gameVersion,
    repentogonVersion: parsed.repentogonVersion,
    parsedStatus: parsed.parsedStatus,
    parsedReason: parsed.parsedReason,
    structuredEvents: parsed.structuredEvents,
    errors: parsed.errors,
    truncatedError: parsed.truncatedError,
    savedResults: saved.results,
    latestSavedResult: saved.latest,
  };
}

export async function recordScenarioResult(input, storeOptions = {}) {
  const store = storeOptions.scenarioStore || createScenarioStore(storeOptions);
  return store.recordScenarioResult(input);
}
