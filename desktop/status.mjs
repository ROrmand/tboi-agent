import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import {
  classifyPackageSyncImpact,
  detectIsaacProcesses,
  parseTasklistCsv,
  resolveSessionPaths,
} from "../bridge/isaac-session.mjs";

export { parseTasklistCsv };

const rootDir = path.resolve(import.meta.dirname, "..");

const DEFAULT_BRIDGE_HOST = "127.0.0.1";
const DEFAULT_BRIDGE_PORT = 3000;
const DEFAULT_PROBE_TIMEOUT_MS = 1200;

const VALID_BRIDGE_STATES = new Set(["running", "stopped", "error"]);
const VALID_ISAAC_STATES = new Set(["running", "closed", "error"]);
const VALID_SYNC_STATES = new Set([
  "idle",
  "unknown",
  "synced",
  "lua-only",
  "restart-required",
  "error",
]);
const VALID_RELOAD_ACTIONS = new Set(["none", "luamod", "restart", "launch"]);

let cachedPackageVersion = null;

async function readAppVersion() {
  if (cachedPackageVersion !== null) return cachedPackageVersion;
  try {
    const raw = await readFile(path.join(rootDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    cachedPackageVersion = typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    cachedPackageVersion = "0.0.0";
  }
  return cachedPackageVersion;
}

function resolveBridgePort(inputPort) {
  const raw = inputPort ?? process.env.NEBIUS_BRIDGE_PORT ?? DEFAULT_BRIDGE_PORT;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  return DEFAULT_BRIDGE_PORT;
}

function hasErrorCode(error, codes) {
  if (!error || typeof error !== "object") return false;
  if (typeof error.code === "string" && codes.includes(error.code)) return true;
  if (error.cause && hasErrorCode(error.cause, codes)) return true;
  if (Array.isArray(error.errors)) {
    return error.errors.some((entry) => hasErrorCode(entry, codes));
  }
  return false;
}

function formatErrorMessage(error, fallback) {
  if (error && typeof error.message === "string" && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

export async function defaultProbeBridge({
  host = DEFAULT_BRIDGE_HOST,
  port = DEFAULT_BRIDGE_PORT,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
} = {}) {
  const url = `http://${host}:${port}/health`;
  try {
    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }

    if (
      response.ok &&
      payload &&
      payload.status === "ok" &&
      payload.service === "nebius-isaac-bridge"
    ) {
      return {
        state: "running",
        port,
        message: `Bridge healthy on ${host}:${port}.`,
      };
    }

    return {
      state: "error",
      port,
      message: `Port ${port} responded with a non-bridge service (HTTP ${response.status}).`,
    };
  } catch (error) {
    if (hasErrorCode(error, ["ECONNREFUSED", "ECONNRESET", "ENOTFOUND"])) {
      return {
        state: "stopped",
        port,
        message: `Bridge is not listening on ${host}:${port}.`,
      };
    }
    if (error?.name === "TimeoutError" || error?.name === "AbortError") {
      return {
        state: "error",
        port,
        message: `Bridge health probe timed out on ${host}:${port}.`,
      };
    }
    return {
      state: "error",
      port,
      message: formatErrorMessage(error, `Bridge probe failed on ${host}:${port}.`),
    };
  }
}

export async function defaultProbeIsaac(options = {}) {
  return detectIsaacProcesses(options);
}

export async function defaultProbeSync({
  packageDir = null,
  targetModDir = null,
  isaacRunning = false,
  resolvePaths = resolveSessionPaths,
  classifyImpact = classifyPackageSyncImpact,
} = {}) {
  if (!packageDir) {
    return {
      state: "idle",
      reloadAction: "none",
      message: "No package selected for mod sync.",
    };
  }

  let modDir = targetModDir;
  if (!modDir) {
    const paths = await resolvePaths();
    modDir = paths.modDir;
  }

  if (!modDir) {
    return {
      state: "unknown",
      reloadAction: "none",
      message: "Installed Isaac mod directory was not detected.",
    };
  }

  const plan = await classifyImpact(packageDir, modDir, { isaacRunning });
  const state =
    plan.impact === "none"
      ? "synced"
      : plan.impact === "lua-only"
        ? "lua-only"
        : "restart-required";

  return {
    state,
    reloadAction: plan.reloadAction,
    canSyncNow: plan.canSyncNow,
    changedFiles: plan.changedFiles,
    modFolderName: plan.modFolderName,
    reloadCommand: plan.reloadCommand,
    message: plan.message,
  };
}

function normalizeBridgeStatus(raw, fallbackPort) {
  const port = resolveBridgePort(raw?.port ?? fallbackPort);
  const state = VALID_BRIDGE_STATES.has(raw?.state) ? raw.state : "error";
  const message =
    typeof raw?.message === "string" && raw.message.trim()
      ? raw.message.trim()
      : state === "running"
        ? `Bridge healthy on ${DEFAULT_BRIDGE_HOST}:${port}.`
        : state === "stopped"
          ? `Bridge is not listening on ${DEFAULT_BRIDGE_HOST}:${port}.`
          : "Bridge status probe returned an invalid state.";
  return { state, port, message };
}

function normalizeIsaacStatus(raw) {
  const state = VALID_ISAAC_STATES.has(raw?.state) ? raw.state : "error";
  const isaacRunning = Boolean(raw?.isaacRunning);
  const launcherRunning = Boolean(raw?.launcherRunning);
  const pids = Array.isArray(raw?.pids)
    ? raw.pids.map(Number).filter((pid) => Number.isInteger(pid) && pid >= 0)
    : [];
  const message =
    typeof raw?.message === "string" && raw.message.trim()
      ? raw.message.trim()
      : state === "running"
        ? "Isaac is running."
        : state === "closed"
          ? "Isaac is closed."
          : "Isaac process probe returned an invalid state.";
  return { state, isaacRunning, launcherRunning, pids, message };
}

function normalizeSyncStatus(raw) {
  const state = VALID_SYNC_STATES.has(raw?.state) ? raw.state : "error";
  let reloadAction = VALID_RELOAD_ACTIONS.has(raw?.reloadAction)
    ? raw.reloadAction
    : null;
  if (!reloadAction) {
    if (state === "lua-only") reloadAction = "luamod";
    else if (state === "restart-required") reloadAction = "restart";
    else reloadAction = "none";
  }
  const message =
    typeof raw?.message === "string" && raw.message.trim()
      ? raw.message.trim()
      : "Mod sync status unavailable.";
  const normalized = { state, reloadAction, message };
  if (typeof raw?.canSyncNow === "boolean") normalized.canSyncNow = raw.canSyncNow;
  if (Array.isArray(raw?.changedFiles)) normalized.changedFiles = raw.changedFiles;
  if (typeof raw?.modFolderName === "string") normalized.modFolderName = raw.modFolderName;
  if (typeof raw?.reloadCommand === "string") normalized.reloadCommand = raw.reloadCommand;
  return normalized;
}

export async function collectWorkbenchStatus(options = {}) {
  const bridgeHost = options.bridgeHost ?? DEFAULT_BRIDGE_HOST;
  const bridgePort = resolveBridgePort(options.bridgePort);
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PROBE_TIMEOUT_MS;

  const probeBridge = options.probeBridge ?? defaultProbeBridge;
  const probeIsaac = options.probeIsaac ?? defaultProbeIsaac;
  const probeSync = options.probeSync ?? defaultProbeSync;

  const [version, bridge, isaac] = await Promise.all([
    options.appVersion ? Promise.resolve(String(options.appVersion)) : readAppVersion(),
    Promise.resolve()
      .then(() => probeBridge({ host: bridgeHost, port: bridgePort, timeoutMs }))
      .then((result) => normalizeBridgeStatus(result, bridgePort))
      .catch((error) => ({
        state: "error",
        port: bridgePort,
        message: formatErrorMessage(error, `Bridge probe failed on ${bridgeHost}:${bridgePort}.`),
      })),
    Promise.resolve()
      .then(() => probeIsaac({ timeoutMs }))
      .then((result) => normalizeIsaacStatus(result))
      .catch((error) => ({
        state: "error",
        isaacRunning: false,
        launcherRunning: false,
        pids: [],
        message: formatErrorMessage(error, "Isaac process probe failed."),
      })),
  ]);

  const sync = await Promise.resolve()
    .then(() =>
      probeSync({
        packageDir: options.packageDir ?? null,
        targetModDir: options.targetModDir ?? null,
        isaacRunning: isaac.isaacRunning,
        isaac,
      }),
    )
    .then((result) => normalizeSyncStatus(result))
    .catch((error) => ({
      state: "error",
      reloadAction: "none",
      message: formatErrorMessage(error, "Mod sync status probe failed."),
    }));

  const checkedAt = (
    options.now ? new Date(options.now()) : new Date()
  ).toISOString();

  return {
    app: {
      state: "ready",
      version,
      nodeVersion: options.nodeVersion ?? process.versions.node,
      electronVersion: options.electronVersion ?? process.versions.electron ?? null,
    },
    bridge,
    isaac,
    sync,
    checkedAt,
  };
}
