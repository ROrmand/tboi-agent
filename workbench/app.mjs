export const STATUS_POLL_INTERVAL_MS = 5000;

export function createEmptyEditor() {
  return {
    title: "",
    prompt: "",
    refinement: "",
    quality: 3,
    itemType: "passive",
    notes: "",
  };
}

export function createWorkbenchState() {
  return {
    draftsStatus: "empty", // "loading" | "empty" | "error" | "ready"
    draftsError: "",
    draftActionError: "",
    drafts: [],
    selectedDraftId: null,
    selectedDraft: null,
    revisions: [],
    viewingRevisionId: null,
    loadedRevisionSnapshot: null,
    savingDraft: false,
    editor: createEmptyEditor(),
    activeTab: "lua",
    statusSnapshot: null,
    statusError: "",
    validating: false,
    validationReport: null,
    validationError: "",
    inspectedPackage: null,
    sessionBusy: false,
    sessionFeedback: null,
    artBackend: "placeholder",
    hasCustomTears: false,
    artGenerating: false,
    generatedArt: null,
    artError: "",
    authorMode: "template",
    authoring: false,
    savingEdits: false,
    codeEditor: {
      specText: "{}",
      luaText:
        "-- No Lua module loaded yet.\n-- Click Generate to author a custom item or Validate to inspect ember-charm.",
      xmlText:
        '<!-- Pending item package -->\n<passive name="Untitled Custom Item" quality="3" gfx="placeholder.png" />',
    },
    codeDirty: false,
    luaDirtySinceReview: false,
    reviewState: null,
    humanReviewChecked: false,
    logScanning: false,
    logRecording: false,
    logScanResult: null,
    logSavedResults: [],
    logError: "",
    logFormError: "",
    logForm: {
      saveSlot: 2,
      status: "blocked",
      observedResult: "",
    },
  };
}

export function formatLogScenarioSummary(
  scanResult,
  { scanning = false, error = "" } = {},
) {
  if (scanning) {
    return {
      status: "scanning",
      badgeText: "Scanning…",
      message: "Reading Isaac log.txt (read-only) for structured events and Lua errors…",
    };
  }
  if (error) {
    return {
      status: "error",
      badgeText: "Error",
      message: error,
    };
  }
  if (!scanResult) {
    return {
      status: "idle",
      badgeText: "Not scanned",
      message:
        "Click Scan Isaac log to inspect log.txt (read-only) for structured scenario events and truncated Lua errors on the active revision. Offline tests and Ack() never count as live acceptance.",
    };
  }

  const parsedStatus =
    scanResult.parsedStatus === "pass" ||
    scanResult.parsedStatus === "fail" ||
    scanResult.parsedStatus === "blocked"
      ? scanResult.parsedStatus
      : "blocked";

  const badgeText =
    parsedStatus === "pass"
      ? "Pass"
      : parsedStatus === "fail"
        ? "Fail"
        : "Blocked";

  const defaultReason = scanResult.logExists
    ? "Scanned Isaac log.txt."
    : "Isaac log.txt was not found.";

  return {
    status: parsedStatus,
    badgeText,
    message: scanResult.parsedReason || defaultReason,
  };
}

export function formatReviewSummary(
  reviewState,
  { isSample = false, hasPackage = false, luaDirty = false } = {},
) {
  if (luaDirty) {
    return {
      state: "unreviewed",
      badgeText: "Needs re-review",
      noteText: "Lua modified — review, re-check, and save revision before Sync",
      pipelineLuaText: "Needs review",
    };
  }
  if (reviewState?.isSample || isSample) {
    return {
      state: "sample",
      badgeText: "Sample (reviewed)",
      noteText: "Hand-authored sample (reviewed)",
      pipelineLuaText: "Sample",
    };
  }
  if (reviewState?.approved === true) {
    const stamp = reviewState.approvedAt ? formatTimestampShort(reviewState.approvedAt) : "";
    return {
      state: "approved",
      badgeText: "Approved",
      noteText: stamp ? `Human-reviewed at ${stamp}` : "Human-reviewed and approved",
      pipelineLuaText: "Approved",
    };
  }
  if (hasPackage) {
    return {
      state: "unreviewed",
      badgeText: "Needs review",
      noteText: "Review Lua & spec, check the box, and save revision before Sync",
      pipelineLuaText: "Needs review",
    };
  }
  return {
    state: "unreviewed",
    badgeText: "Not authored",
    noteText: "Click Generate to author spec, XML, and Lua into a revision",
    pipelineLuaText: "Ready",
  };
}

export function formatArtSummary(
  generatedArt,
  { generating = false, error = "", backend = "placeholder", hasCustomTears = false } = {},
) {
  if (generating) {
    return {
      state: "running",
      badgeText: "Generating…",
      pipelineText: "Generating…",
      message: `Generating 32×32 icon${hasCustomTears ? " and 256×64 regular-tear atlas" : ""} via ${backend}…`,
      tearSummary: "",
    };
  }
  if (error) {
    return {
      state: "error",
      badgeText: "Error",
      pipelineText: "Error",
      message: error,
      tearSummary: "",
    };
  }
  if (!generatedArt) {
    return {
      state: "idle",
      badgeText: "Idle",
      pipelineText: "Ready",
      message:
        "Choose an art backend (default: placeholder) and click Generate art to render a 32×32 icon and optional 256×64 regular-tear atlas.",
      tearSummary: "",
    };
  }

  const used = generatedArt.backendUsed || backend;
  const iconHash = generatedArt.icon?.sha256 ? generatedArt.icon.sha256.slice(0, 12) : "n/a";
  const fallbackSuffix = generatedArt.fallbackReason
    ? ` (fallback: ${generatedArt.fallbackReason})`
    : "";

  if (generatedArt.tear) {
    const pxHash = generatedArt.tear.pixelsSha256
      ? generatedArt.tear.pixelsSha256.slice(0, 12)
      : "n/a";
    const atlasHash = generatedArt.tear.atlasSha256
      ? generatedArt.tear.atlasSha256.slice(0, 12)
      : "n/a";
    const count = generatedArt.tear.variantCount || generatedArt.tear.variants?.length || 13;
    return {
      state: "ready",
      badgeText: `${used} · icon + tears`,
      pipelineText: `Ready (${used})`,
      message: `Generated 32×32 icon (${iconHash}) & 256×64 regular-tear atlas via ${used}${fallbackSuffix}.`,
      tearSummary: `${count} variants (RegularTear1 6×6 → RegularTear13 26×25 · default RegularTear6) · pixels ${pxHash} · atlas ${atlasHash}`,
    };
  }

  return {
    state: "ready",
    badgeText: `${used} · icon`,
    pipelineText: `Ready (${used})`,
    message: `Generated 32×32 icon (${iconHash}) via ${used}${fallbackSuffix}. Enable Custom tears to pack a 256×64 regular-tear atlas.`,
    tearSummary: "",
  };
}

export function formatValidationSummary(report, { validating = false, error = "" } = {}) {
  if (validating) {
    return {
      state: "running",
      badgeText: "Validating…",
      pipelineText: "Running…",
      metaText: "Running offline Lua 5.4, XML, spec, manifest, and image checks…",
      showErrors: false,
      errorText: "",
    };
  }
  if (error) {
    return {
      state: "fail",
      badgeText: "Error",
      pipelineText: "Error",
      metaText: `Offline validation failed to run: ${error}`,
      showErrors: true,
      errorText: error,
    };
  }
  if (!report) {
    return {
      state: "idle",
      badgeText: "Not run",
      pipelineText: "Ready",
      metaText:
        "Click Validate to run offline Lua 5.4, XML, spec, manifest, and image checks (defaults to sample package ember-charm).",
      showErrors: false,
      errorText: "",
    };
  }

  const itemLabel = report.itemId || "package";
  const luaLabel = report.luaValidator?.luaVersion || "Lua 5.4 (wasmoon)";
  const errorCount = Array.isArray(report.errors) ? report.errors.length : 0;
  const warningCount = Array.isArray(report.warnings) ? report.warnings.length : 0;

  if (report.valid) {
    const warnSuffix =
      warningCount > 0 ? ` · ${warningCount} warning${warningCount === 1 ? "" : "s"}` : "";
    return {
      state: "pass",
      badgeText: "Pass",
      pipelineText: "Pass",
      metaText: `Validated ${itemLabel} · ${luaLabel} · 0 errors${warnSuffix}`,
      showErrors: false,
      errorText: "",
    };
  }

  return {
    state: "fail",
    badgeText: `Failed (${errorCount} error${errorCount === 1 ? "" : "s"})`,
    pipelineText: `Failed (${errorCount})`,
    metaText: `Validated ${itemLabel} · ${luaLabel} · ${errorCount} error${errorCount === 1 ? "" : "s"}`,
    showErrors: true,
    errorText:
      report.truncatedSummary ||
      `Validation failed with ${errorCount} error${errorCount === 1 ? "" : "s"}.`,
  };
}

export function stripIpcErrorPrefix(error, fallback = "Unexpected workbench error.") {
  const raw =
    typeof error === "string"
      ? error
      : typeof error?.message === "string"
        ? error.message
        : "";
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^(?:WorkbenchStoreError|Error):\s*/i, "")
    .trim();
  return cleaned || fallback;
}

export function isEditorDirty(state) {
  const base = state.loadedRevisionSnapshot || createEmptyEditor();
  const ed = state.editor;
  return (
    ed.title !== base.title ||
    ed.prompt !== base.prompt ||
    ed.refinement !== base.refinement ||
    ed.quality !== base.quality ||
    ed.itemType !== base.itemType ||
    ed.notes !== base.notes
  );
}

export function describeRevisionView(state) {
  if (!state.selectedDraft || !state.viewingRevisionId) {
    return {
      mode: "new",
      pillLabel: "New draft",
      pillTone: "accent",
      bannerText: "Unsaved draft — click Save draft to write immutable rev-0001.",
      showJumpLatest: false,
    };
  }

  const latestId = state.selectedDraft.latestRevisionId;
  const viewing = state.revisions.find((rev) => rev.revisionId === state.viewingRevisionId);
  const shortHash = viewing?.contentHash ? ` · ${viewing.contentHash.slice(0, 8)}` : "";

  if (state.viewingRevisionId === latestId) {
    return {
      mode: "latest",
      pillLabel: `${state.viewingRevisionId} · Latest`,
      pillTone: "accent",
      bannerText: `Viewing ${state.viewingRevisionId} (Latest)${shortHash}. Saving appends rev-${String(
        state.selectedDraft.latestRevisionNumber + 1,
      ).padStart(4, "0")}.`,
      showJumpLatest: false,
    };
  }

  return {
    mode: "historical",
    pillLabel: `${state.viewingRevisionId} · Historical`,
    pillTone: "warn",
    bannerText: `Viewing historical revision ${state.viewingRevisionId} (latest is ${latestId})${shortHash}. Saving appends rev-${String(
      state.selectedDraft.latestRevisionNumber + 1,
    ).padStart(4, "0")} with parent ${state.viewingRevisionId}.`,
    showJumpLatest: true,
  };
}

export const DEFAULT_SAVE_SAFETY_NOTE =
  "Save File 2 or 3 only — never use Save File 1; the workbench never selects or modifies save slots.";

export function describeReloadRequirement(sync) {
  const action = sync?.reloadAction;
  if (action === "restart") {
    return {
      tone: "warn",
      value: "Restart required",
      detail: sync?.message || "Close Isaac, sync changes, and relaunch.",
    };
  }
  if (action === "luamod") {
    return {
      tone: "warn",
      value: "Reload (luamod)",
      detail: sync?.message || "Lua-only change can reload via luamod.",
    };
  }
  if (action === "launch") {
    return {
      tone: "warn",
      value: "Launch to load",
      detail: sync?.message || "Sync changes and launch REPENTOGON to load.",
    };
  }
  if (sync?.state === "error") {
    return {
      tone: "error",
      value: "Check sync error",
      detail: sync?.message || "Could not determine reload or restart requirement.",
    };
  }
  return {
    tone: "neutral",
    value: "No reload needed",
    detail: sync?.message || "No mod changes pending reload or restart.",
  };
}

export function formatStatusSnapshot(snapshot, ipcError = "") {
  if (ipcError || !snapshot) {
    const message = ipcError || "Status snapshot unavailable.";
    return {
      badges: {
        app: { tone: "error", value: "IPC error", detail: message },
        bridge: { tone: "error", value: "Unavailable", detail: message },
        isaac: { tone: "error", value: "Unavailable", detail: message },
        sync: { tone: "error", value: "Unavailable", detail: message },
        reload: { tone: "error", value: "Unknown", detail: message },
      },
      errors: [message],
      checkedAtLabel: "Status check failed",
    };
  }

  const errors = [];

  const appVersion = snapshot.app?.version ? `v${snapshot.app.version}` : "ready";
  const appBadge = {
    tone: snapshot.app?.state === "ready" ? "ok" : "error",
    value: snapshot.app?.state === "ready" ? `Ready (${appVersion})` : "Error",
    detail: `Electron ${snapshot.app?.electronVersion || "n/a"} · Node ${snapshot.app?.nodeVersion || "n/a"}`,
  };

  let bridgeBadge;
  if (snapshot.bridge?.state === "running") {
    bridgeBadge = {
      tone: "ok",
      value: `Running (:${snapshot.bridge.port})`,
      detail: snapshot.bridge.message,
    };
  } else if (snapshot.bridge?.state === "stopped") {
    bridgeBadge = {
      tone: "neutral",
      value: `Stopped (:${snapshot.bridge.port})`,
      detail: snapshot.bridge.message,
    };
  } else {
    const detail = snapshot.bridge?.message || "Bridge probe error.";
    errors.push(`Bridge: ${detail}`);
    bridgeBadge = { tone: "error", value: "Error", detail };
  }

  let isaacBadge;
  if (snapshot.isaac?.state === "running") {
    const pidText =
      Array.isArray(snapshot.isaac.pids) && snapshot.isaac.pids.length > 0
        ? ` (PID ${snapshot.isaac.pids[0]})`
        : "";
    isaacBadge = {
      tone: "ok",
      value: `Running${pidText}`,
      detail: snapshot.isaac.message,
    };
  } else if (snapshot.isaac?.state === "closed") {
    isaacBadge = {
      tone: "neutral",
      value: snapshot.isaac.launcherRunning ? "Closed (Launcher open)" : "Closed",
      detail: snapshot.isaac.message,
    };
  } else {
    const detail = snapshot.isaac?.message || "Isaac process probe error.";
    errors.push(`Isaac: ${detail}`);
    isaacBadge = { tone: "error", value: "Error", detail };
  }

  let syncBadge;
  switch (snapshot.sync?.state) {
    case "synced":
      syncBadge = { tone: "ok", value: "Synced", detail: snapshot.sync.message };
      break;
    case "lua-only":
      syncBadge = { tone: "warn", value: "Lua changed", detail: snapshot.sync.message };
      break;
    case "restart-required":
      syncBadge = { tone: "warn", value: "XML / ID changed", detail: snapshot.sync.message };
      break;
    case "idle":
      syncBadge = { tone: "neutral", value: "Idle", detail: snapshot.sync.message };
      break;
    case "unknown":
      syncBadge = { tone: "neutral", value: "Unknown", detail: snapshot.sync.message };
      break;
    default: {
      const detail = snapshot.sync?.message || "Mod sync probe error.";
      errors.push(`Mod sync: ${detail}`);
      syncBadge = { tone: "error", value: "Error", detail };
      break;
    }
  }

  const reloadBadge = describeReloadRequirement(snapshot.sync);

  let checkedAtLabel = "Checked just now";
  if (snapshot.checkedAt) {
    const parsed = new Date(snapshot.checkedAt);
    if (!Number.isNaN(parsed.getTime())) {
      checkedAtLabel = `Checked ${parsed.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })}`;
    }
  }

  return {
    badges: {
      app: appBadge,
      bridge: bridgeBadge,
      isaac: isaacBadge,
      sync: syncBadge,
      reload: reloadBadge,
    },
    errors,
    checkedAtLabel,
  };
}

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function derivePreviewTitle(title, prompt) {
  const trimmedTitle = String(title || "").trim();
  if (trimmedTitle) {
    return trimmedTitle.length > 60 ? `${trimmedTitle.slice(0, 59)}…` : trimmedTitle;
  }
  const trimmedPrompt = String(prompt || "").trim();
  if (!trimmedPrompt) return "Untitled Custom Item";
  const firstLine = trimmedPrompt.split(/\r?\n/)[0].trim();
  return firstLine.length > 48 ? `${firstLine.slice(0, 47)}…` : firstLine;
}

function formatTimestampShort(isoString) {
  if (!isoString) return "";
  const parsed = new Date(isoString);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function mountWorkbench({
  doc = document,
  api = typeof window !== "undefined" ? window.workbenchApi : null,
  pollIntervalMs = STATUS_POLL_INTERVAL_MS,
} = {}) {
  const state = createWorkbenchState();

  const statusBarEl = doc.querySelector("#status-bar");
  const statusErrorBannerEl = doc.querySelector("#status-error-banner");
  const draftErrorBannerEl = doc.querySelector("#draft-error-banner");
  const statusCheckedAtEl = doc.querySelector("#status-checked-at");
  const refreshStatusBtn = doc.querySelector("#refresh-status-btn");
  const saveDraftBtn = doc.querySelector("#save-draft-btn") || doc.querySelector('[data-action="save-draft"]');
  const generateBtn = doc.querySelector("#generate-btn") || doc.querySelector('[data-action="generate"]');
  const validateBtn = doc.querySelector("#validate-btn") || doc.querySelector('[data-action="validate"]');
  const syncBtn = doc.querySelector("#sync-btn") || doc.querySelector('[data-action="sync"]');
  const reloadBtn = doc.querySelector("#reload-btn") || doc.querySelector('[data-action="reload"]');
  const launchBtn = doc.querySelector("#launch-btn") || doc.querySelector('[data-action="launch"]');
  const openLogBtn = doc.querySelector("#open-log-btn") || doc.querySelector('[data-action="open-log"]');

  const sessionFeedbackPanelEl = doc.querySelector("#session-feedback-panel");
  const sessionFeedbackTitleEl = doc.querySelector("#session-feedback-title");
  const sessionFeedbackBadgeEl = doc.querySelector("#session-feedback-badge");
  const sessionFeedbackMessageEl = doc.querySelector("#session-feedback-message");
  const reloadCommandBoxEl = doc.querySelector("#reload-command-box");
  const reloadCommandTextEl = doc.querySelector("#reload-command-text");
  const copyReloadCmdBtn = doc.querySelector("#copy-reload-cmd-btn");
  const sessionStepsListEl = doc.querySelector("#session-steps-list");
  const sessionFilesListEl = doc.querySelector("#session-files-list");
  const sessionSaveSafetyEl = doc.querySelector("#session-save-safety");

  const validationOverallBadgeEl = doc.querySelector("#validation-overall-badge");
  const validationPackageMetaEl = doc.querySelector("#validation-package-meta");
  const pipelineSpecStateEl = doc.querySelector("#pipeline-spec-state");
  const pipelineLuaStateEl = doc.querySelector("#pipeline-lua-state");
  const pipelineValidationStateEl = doc.querySelector("#pipeline-validation-state");
  const validationChecksListEl = doc.querySelector("#validation-checks-list");
  const validationErrorsBoxEl = doc.querySelector("#validation-errors-box");

  const draftsPaneEl = doc.querySelector('[data-pane="drafts"]');
  const draftsCountEl = doc.querySelector("#drafts-count");
  const newDraftBtn = doc.querySelector("#new-draft-btn");
  const emptyNewDraftBtn = doc.querySelector("#empty-new-draft-btn");
  const draftsLoadingEl = doc.querySelector("#drafts-loading");
  const draftsErrorEl = doc.querySelector("#drafts-error");
  const draftsErrorMessageEl = doc.querySelector("#drafts-error-message");
  const draftsEmptyEl = doc.querySelector("#drafts-empty");
  const draftsListEl = doc.querySelector("#drafts-list");
  const draftsRetryBtn = doc.querySelector("#drafts-retry-btn");

  const revisionsSectionEl = doc.querySelector("#revisions-section");
  const revisionsCountEl = doc.querySelector("#revisions-count");
  const selectedDraftIdEl = doc.querySelector("#selected-draft-id");
  const revisionsListEl = doc.querySelector("#revisions-list");

  const editorRevisionPillEl = doc.querySelector("#editor-revision-pill");
  const revisionBannerEl = doc.querySelector("#revision-banner");
  const revisionBannerTextEl = doc.querySelector("#revision-banner-text");
  const dirtyIndicatorEl = doc.querySelector("#dirty-indicator");
  const jumpLatestBtn = doc.querySelector("#jump-latest-btn");

  const titleEl = doc.querySelector("#draft-title");
  const promptEl = doc.querySelector("#draft-prompt");
  const refinementEl = doc.querySelector("#draft-refinement");
  const notesEl = doc.querySelector("#draft-notes");
  const customTearsEl = doc.querySelector("#draft-custom-tears");
  const artBackendSelectEl = doc.querySelector("#art-backend-select");
  const authorModeSelectEl = doc.querySelector("#author-mode-select");
  const reviewStatusBadgeEl = doc.querySelector("#review-status-badge");
  const reviewStatusNoteEl = doc.querySelector("#review-status-note");
  const humanReviewCheckboxEl = doc.querySelector("#human-review-checkbox");
  const saveEditsBtn =
    doc.querySelector("#save-edits-btn") || doc.querySelector('[data-action="save-edits"]');
  const generateArtBtn =
    doc.querySelector("#generate-art-btn") || doc.querySelector('[data-action="generate-art"]');
  const pipelineArtStateEl = doc.querySelector("#pipeline-art-state");
  const artPreviewPanelEl = doc.querySelector("#art-preview-panel");
  const artStatusBadgeEl = doc.querySelector("#art-status-badge");
  const artStatusMessageEl = doc.querySelector("#art-status-message");
  const artTearSummaryEl = doc.querySelector("#art-tear-summary");
  const previewIconMetaEl = doc.querySelector("#preview-icon-meta");
  const previewTearMetaEl = doc.querySelector("#preview-tear-meta");
  const qualityButtons = Array.from(doc.querySelectorAll("[data-quality]"));
  const itemTypeButtons = Array.from(doc.querySelectorAll("[data-item-type]"));
  const tabButtons = Array.from(doc.querySelectorAll("[data-tab]"));
  const tabPanels = Array.from(doc.querySelectorAll("[data-tab-panel]"));

  const cardTitleEl = doc.querySelector("#card-title");
  const cardDescEl = doc.querySelector("#card-description");
  const cardQualityBadgeEl = doc.querySelector("#card-quality-badge");
  const cardTypeBadgeEl = doc.querySelector("#card-type-badge");
  const cardRefinementEl = doc.querySelector("#card-refinement-preview");
  const cardNotesEl = doc.querySelector("#card-notes-preview");
  const packagePreviewBarEl = doc.querySelector("#package-preview-bar");
  const packagePreviewLabelEl = doc.querySelector("#package-preview-label");
  const packagePreviewBadgeEl = doc.querySelector("#package-preview-badge");
  const previewIconStageEl = doc.querySelector("#preview-icon-stage");
  const previewTearStageEl = doc.querySelector("#preview-tear-stage");
  const specEditorEl = doc.querySelector("#spec-editor");
  const luaCodeBoxEl = doc.querySelector("#lua-code-box");
  const xmlSummaryBoxEl = doc.querySelector("#xml-summary-box");
  const scenarioContentEl = doc.querySelector("#scenario-content");

  const logScenarioPanelEl = doc.querySelector("#log-scenario-panel");
  const logRevisionBadgeEl = doc.querySelector("#log-revision-badge");
  const logParsedStatusEl = doc.querySelector("#log-parsed-status");
  const scanLogScenarioBtn =
    doc.querySelector("#scan-log-scenario-btn") || doc.querySelector('[data-action="scan-log"]');
  const logGameVersionEl = doc.querySelector("#log-game-version");
  const logRepentogonVersionEl = doc.querySelector("#log-repentogon-version");
  const logScanMessageEl = doc.querySelector("#log-scan-message");
  const logTruncatedErrorEl = doc.querySelector("#log-truncated-error");
  const logEventsListEl = doc.querySelector("#log-events-list");
  const logSaveSlotSelectEl = doc.querySelector("#log-save-slot-select");
  const logStatusSelectEl = doc.querySelector("#log-status-select");
  const logObservedResultEl = doc.querySelector("#log-observed-result");
  const recordScenarioBtn =
    doc.querySelector("#record-scenario-btn") ||
    doc.querySelector('[data-action="record-scenario"]');
  const logFormErrorEl = doc.querySelector("#log-form-error");
  const logSavedCountEl = doc.querySelector("#log-saved-count");
  const logSavedEmptyEl = doc.querySelector("#log-saved-empty");
  const logSavedResultsListEl = doc.querySelector("#log-saved-results-list");

  const DEFAULT_EMPTY_LUA =
    "-- No Lua module loaded yet.\n-- Click Generate to author a custom item or Validate to inspect ember-charm.";
  let revisionLoadToken = 0;

  function buildPendingXml(editor) {
    const title = derivePreviewTitle(editor.title, editor.prompt);
    const xmlTag = editor.itemType === "active" ? "active" : "passive";
    const extraAttr = editor.itemType === "active" ? ' maxcharges="6"' : "";
    return (
      `<!-- Pending item package -->\n` +
      `<${xmlTag} name="${escapeXmlAttr(title)}" quality="${editor.quality}"${extraAttr} gfx="placeholder.png" />`
    );
  }

  function setCodeControlValue(el, text) {
    if (!el) return;
    el.value = text;
    if (el.tagName !== "TEXTAREA") {
      el.textContent = text;
    }
  }

  function syncCodeEditorsFromState() {
    setCodeControlValue(specEditorEl, state.codeEditor.specText);
    setCodeControlValue(luaCodeBoxEl, state.codeEditor.luaText);
    setCodeControlValue(xmlSummaryBoxEl, state.codeEditor.xmlText);
    if (humanReviewCheckboxEl) {
      humanReviewCheckboxEl.checked = Boolean(state.humanReviewChecked);
    }
  }

  function renderReviewStatus() {
    const isSample = Boolean(state.inspectedPackage?.isSample || state.reviewState?.isSample);
    const hasPackage = Boolean(state.inspectedPackage?.packageDir);
    const summary = formatReviewSummary(state.reviewState, {
      isSample,
      hasPackage,
      luaDirty: state.luaDirtySinceReview,
    });

    if (reviewStatusBadgeEl) {
      reviewStatusBadgeEl.dataset.reviewState = summary.state;
      reviewStatusBadgeEl.textContent = summary.badgeText;
    }
    if (reviewStatusNoteEl) {
      reviewStatusNoteEl.textContent = summary.noteText;
    }
    if (pipelineLuaStateEl) {
      pipelineLuaStateEl.textContent = state.authoring ? "Authoring…" : summary.pipelineLuaText;
    }
    if (pipelineSpecStateEl) {
      if (state.authoring) {
        pipelineSpecStateEl.textContent = "Authoring…";
      } else if (state.validationReport?.valid) {
        pipelineSpecStateEl.textContent = "Pass";
      } else if (state.validationReport && !state.validationReport.valid) {
        pipelineSpecStateEl.textContent = "Needs fix";
      } else {
        pipelineSpecStateEl.textContent = "Ready";
      }
    }
    if (generateBtn) {
      generateBtn.disabled = state.authoring || state.savingEdits;
      generateBtn.textContent = state.authoring ? "Generating…" : "Generate";
    }
    if (saveEditsBtn) {
      saveEditsBtn.disabled = state.savingEdits || state.authoring;
      saveEditsBtn.textContent = state.savingEdits ? "Saving…" : "Save edited revision";
    }
  }

  function applyPackageViewToState(pkg, { reviewStateOverride = undefined } = {}) {
    state.inspectedPackage = pkg || null;
    if (pkg) {
      state.codeEditor = {
        specText: pkg.spec ? JSON.stringify(pkg.spec, null, 2) : "{}",
        luaText: pkg.lua || DEFAULT_EMPTY_LUA,
        xmlText: pkg.xml || buildPendingXml(state.editor),
      };
      const effectiveReview =
        reviewStateOverride !== undefined ? reviewStateOverride : pkg.reviewState ?? null;
      state.reviewState = effectiveReview;
      state.humanReviewChecked = Boolean(effectiveReview?.approved === true);
    } else {
      state.codeEditor = {
        specText: "{}",
        luaText: DEFAULT_EMPTY_LUA,
        xmlText: buildPendingXml(state.editor),
      };
      state.reviewState = null;
      state.humanReviewChecked = false;
    }
    state.codeDirty = false;
    state.luaDirtySinceReview = false;
    syncCodeEditorsFromState();
    renderReviewStatus();
  }

  function renderDraftActionError() {
    if (!draftErrorBannerEl) return;
    if (state.draftActionError) {
      draftErrorBannerEl.textContent = `Draft store error — ${state.draftActionError}`;
      draftErrorBannerEl.hidden = false;
    } else {
      draftErrorBannerEl.textContent = "";
      draftErrorBannerEl.hidden = true;
    }
  }

  function renderRevisionContext() {
    const view = describeRevisionView(state);
    if (editorRevisionPillEl) {
      editorRevisionPillEl.textContent = view.pillLabel;
      editorRevisionPillEl.dataset.tone = view.pillTone;
    }
    if (revisionBannerEl) {
      revisionBannerEl.dataset.revisionMode = view.mode;
    }
    if (revisionBannerTextEl) {
      revisionBannerTextEl.textContent = view.bannerText;
    }
    if (jumpLatestBtn) {
      jumpLatestBtn.hidden = !view.showJumpLatest;
    }
    if (dirtyIndicatorEl) {
      dirtyIndicatorEl.hidden = !isEditorDirty(state);
    }
    if (saveDraftBtn) {
      saveDraftBtn.disabled = state.savingDraft;
      saveDraftBtn.textContent = state.savingDraft ? "Saving…" : "Save draft";
    }
  }

  function renderRevisionsPane() {
    if (!revisionsSectionEl || !revisionsListEl) return;
    if (!state.selectedDraft || state.revisions.length === 0) {
      revisionsSectionEl.hidden = true;
      revisionsListEl.replaceChildren();
      return;
    }

    revisionsSectionEl.hidden = false;
    if (revisionsCountEl) revisionsCountEl.textContent = String(state.revisions.length);
    if (selectedDraftIdEl) selectedDraftIdEl.textContent = state.selectedDraft.draftId;

    const latestId = state.selectedDraft.latestRevisionId;
    const newestFirst = [...state.revisions].reverse();

    revisionsListEl.replaceChildren(
      ...newestFirst.map((rev) => {
        const li = doc.createElement("li");
        const btn = doc.createElement("button");
        const isLatest = rev.revisionId === latestId;
        const isSelected = rev.revisionId === state.viewingRevisionId;

        btn.type = "button";
        btn.className = `revision-item${isSelected ? " is-selected" : ""}${isLatest ? "" : " is-historical"}`;
        btn.dataset.revisionId = rev.revisionId;

        const topRow = doc.createElement("div");
        topRow.className = "revision-item-top";

        const idSpan = doc.createElement("span");
        idSpan.className = "revision-item-id";
        idSpan.textContent = rev.revisionId;

        const tagSpan = doc.createElement("span");
        tagSpan.className = `revision-item-tag${isLatest ? " is-latest" : ""}`;
        tagSpan.textContent = isLatest ? "Latest" : `from ${rev.parentRevisionId || "root"}`;

        topRow.appendChild(idSpan);
        topRow.appendChild(tagSpan);

        const metaRow = doc.createElement("div");
        metaRow.className = "revision-item-meta";

        const typeSpan = doc.createElement("span");
        typeSpan.textContent = `Q${rev.quality} · ${rev.itemType === "active" ? "Active" : "Passive"}`;

        const timeSpan = doc.createElement("span");
        timeSpan.textContent = formatTimestampShort(rev.createdAt);

        metaRow.appendChild(typeSpan);
        metaRow.appendChild(timeSpan);

        btn.appendChild(topRow);
        btn.appendChild(metaRow);
        btn.addEventListener("click", () => {
          selectRevision(rev.revisionId);
        });

        li.appendChild(btn);
        return li;
      }),
    );
  }

  function renderDraftsPane() {
    draftsCountEl.textContent = String(state.drafts.length);
    draftsLoadingEl.hidden = state.draftsStatus !== "loading";
    draftsErrorEl.hidden = state.draftsStatus !== "error";
    draftsEmptyEl.hidden = state.draftsStatus !== "empty";
    draftsListEl.hidden = state.draftsStatus !== "ready";

    if (state.draftsStatus === "error") {
      draftsErrorMessageEl.textContent =
        state.draftsError || "Failed to read local drafts.";
    }

    if (state.draftsStatus === "ready") {
      draftsListEl.replaceChildren(
        ...state.drafts.map((draft) => {
          const draftId = draft.draftId || draft.id;
          const item = doc.createElement("li");
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = `draft-item${draftId === state.selectedDraftId ? " is-selected" : ""}`;
          btn.dataset.draftId = draftId;

          const titleSpan = doc.createElement("span");
          titleSpan.className = "draft-item-title";
          titleSpan.textContent = draft.title || "Untitled draft";

          const metaRow = doc.createElement("span");
          metaRow.className = "draft-item-meta";
          const revCount = draft.revisionCount || 1;
          const qualityText =
            typeof draft.latestRevision?.quality === "number"
              ? `Q${draft.latestRevision.quality}`
              : "";
          const typeText =
            draft.latestRevision?.itemType === "active"
              ? "Active"
              : draft.latestRevision?.itemType === "passive"
                ? "Passive"
                : "";
          const leftMeta = doc.createElement("span");
          leftMeta.textContent = [qualityText, typeText, `${revCount} rev${revCount === 1 ? "" : "s"}`]
            .filter(Boolean)
            .join(" · ");

          const rightMeta = doc.createElement("span");
          rightMeta.textContent = formatTimestampShort(draft.updatedAt);

          metaRow.appendChild(leftMeta);
          metaRow.appendChild(rightMeta);

          btn.appendChild(titleSpan);
          btn.appendChild(metaRow);
          btn.addEventListener("click", () => {
            void selectDraft(draftId);
          });
          item.appendChild(btn);
          return item;
        }),
      );
    }

    renderRevisionsPane();
  }

  function syncEditorInputsFromState() {
    if (titleEl) titleEl.value = state.editor.title;
    if (promptEl) promptEl.value = state.editor.prompt;
    if (refinementEl) refinementEl.value = state.editor.refinement;
    if (notesEl) notesEl.value = state.editor.notes;

    for (const btn of qualityButtons) {
      const active = Number(btn.dataset.quality) === state.editor.quality;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
    }

    for (const btn of itemTypeButtons) {
      const active = btn.dataset.itemType === state.editor.itemType;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
    }
  }

  function renderValidationStatus() {
    const summary = formatValidationSummary(state.validationReport, {
      validating: state.validating,
      error: state.validationError,
    });

    if (validateBtn) {
      validateBtn.disabled = state.validating;
      validateBtn.textContent = state.validating ? "Validating…" : "Validate";
    }
    if (validationOverallBadgeEl) {
      validationOverallBadgeEl.dataset.validationState = summary.state;
      validationOverallBadgeEl.textContent = summary.badgeText;
    }
    if (pipelineValidationStateEl) {
      pipelineValidationStateEl.textContent = summary.pipelineText;
    }
    if (validationPackageMetaEl) {
      validationPackageMetaEl.textContent = summary.metaText;
    }
    if (packagePreviewBadgeEl) {
      packagePreviewBadgeEl.dataset.validationState = summary.state;
      packagePreviewBadgeEl.textContent = summary.badgeText;
    }

    if (validationChecksListEl) {
      const checks = Array.isArray(state.validationReport?.checks)
        ? state.validationReport.checks
        : [];
      if (checks.length === 0) {
        validationChecksListEl.hidden = true;
        validationChecksListEl.replaceChildren();
      } else {
        validationChecksListEl.hidden = false;
        validationChecksListEl.replaceChildren(
          ...checks.map((check) => {
            const li = doc.createElement("li");
            li.className = "validation-check-item";
            li.dataset.checkId = check.id;

            const badge = doc.createElement("span");
            badge.className = "validation-check-badge";
            badge.dataset.status = check.status;
            badge.textContent = check.status;

            const nameSpan = doc.createElement("span");
            nameSpan.className = "validation-check-name";
            nameSpan.textContent = check.id;

            const msgSpan = doc.createElement("span");
            msgSpan.className = "validation-check-msg";
            msgSpan.textContent = check.message;

            li.appendChild(badge);
            li.appendChild(nameSpan);
            li.appendChild(msgSpan);
            return li;
          }),
        );
      }
    }

    if (validationErrorsBoxEl) {
      if (summary.showErrors && summary.errorText) {
        validationErrorsBoxEl.textContent = summary.errorText;
        validationErrorsBoxEl.hidden = false;
      } else {
        validationErrorsBoxEl.textContent = "";
        validationErrorsBoxEl.hidden = true;
      }
    }
  }

  function renderArtStatus() {
    const summary = formatArtSummary(state.generatedArt, {
      generating: state.artGenerating,
      error: state.artError,
      backend: state.artBackend,
      hasCustomTears: state.hasCustomTears,
    });

    if (generateArtBtn) {
      generateArtBtn.disabled = state.artGenerating;
      generateArtBtn.textContent = state.artGenerating ? "Generating…" : "Generate art";
    }
    if (artPreviewPanelEl) {
      artPreviewPanelEl.dataset.artState = summary.state;
    }
    if (artStatusBadgeEl) {
      artStatusBadgeEl.dataset.artState = summary.state;
      artStatusBadgeEl.textContent = summary.badgeText;
    }
    if (pipelineArtStateEl) {
      pipelineArtStateEl.textContent = summary.pipelineText;
    }
    if (artStatusMessageEl) {
      artStatusMessageEl.textContent = summary.message;
    }
    if (artTearSummaryEl) {
      if (summary.tearSummary) {
        artTearSummaryEl.textContent = summary.tearSummary;
        artTearSummaryEl.hidden = false;
      } else {
        artTearSummaryEl.textContent = "";
        artTearSummaryEl.hidden = true;
      }
    }
    if (previewIconMetaEl) {
      const hash = state.generatedArt?.icon?.sha256;
      previewIconMetaEl.textContent = hash ? `32×32 · ${hash.slice(0, 8)}` : "32×32 PNG";
    }
    if (previewTearMetaEl) {
      const hash = state.generatedArt?.tear?.atlasSha256;
      previewTearMetaEl.textContent = hash
        ? `256×64 · ${hash.slice(0, 8)}`
        : "002.000_tear.anm2";
    }
  }

  function renderPackagePreview() {
    const pkg = state.inspectedPackage;
    const gen = state.generatedArt;

    if (packagePreviewBarEl) {
      if (pkg) {
        packagePreviewBarEl.hidden = false;
        if (packagePreviewLabelEl) {
          const idText = pkg.itemId || pkg.spec?.itemId || "unknown";
          const relText = pkg.packageLabel ? ` (${pkg.packageLabel})` : "";
          packagePreviewLabelEl.textContent = `Package: ${idText}${relText}`;
        }
      } else {
        packagePreviewBarEl.hidden = true;
      }
    }

    if (previewIconStageEl) {
      const iconUrl = gen?.icon?.dataUrl || pkg?.iconDataUrl || null;
      if (iconUrl) {
        const img = doc.createElement("img");
        img.className = "sprite-img";
        img.src = iconUrl;
        img.alt = `${derivePreviewTitle(state.editor.title, state.editor.prompt) || pkg?.spec?.name || "Custom item"} icon`;
        previewIconStageEl.replaceChildren(img);
      } else {
        const span = doc.createElement("span");
        span.className = "sprite-placeholder";
        span.textContent = "No icon";
        previewIconStageEl.replaceChildren(span);
      }
    }

    if (previewTearStageEl) {
      const tearUrl = gen?.tear?.dataUrl || pkg?.tearDataUrl || null;
      if (tearUrl) {
        const img = doc.createElement("img");
        img.className = "sprite-img-tear";
        img.src = tearUrl;
        img.alt = `${derivePreviewTitle(state.editor.title, state.editor.prompt) || pkg?.spec?.name || "Custom item"} regular-tear atlas`;
        previewTearStageEl.replaceChildren(img);
      } else {
        const span = doc.createElement("span");
        span.className = "sprite-placeholder";
        span.textContent = state.hasCustomTears
          ? "Click Generate art for 256×64 atlas"
          : pkg?.spec?.hasCustomTears
            ? "Missing tear atlas"
            : "Regular tear (off)";
        previewTearStageEl.replaceChildren(span);
      }
    }

    if (scenarioContentEl) {
      const scenario = pkg?.spec?.testScenario;
      if (scenario) {
        const heading = doc.createElement("p");
        heading.className = "scenario-heading";
        heading.textContent = `Live Test Scenario — ${pkg.spec.name || pkg.itemId} (Save File 2 or 3)`;

        const list = doc.createElement("dl");
        list.className = "scenario-dl";

        const rows = [
          ["Setup", scenario.setup],
          ["Action", scenario.action],
          ["Expected", scenario.expected],
          ...(scenario.continueCheck ? [["Continue check", scenario.continueCheck]] : []),
        ];

        for (const [label, value] of rows) {
          const row = doc.createElement("div");
          row.className = "scenario-row";
          const dt = doc.createElement("dt");
          dt.className = "scenario-label";
          dt.textContent = label;
          const dd = doc.createElement("dd");
          dd.className = "scenario-value";
          dd.textContent = value;
          row.appendChild(dt);
          row.appendChild(dd);
          list.appendChild(row);
        }

        scenarioContentEl.replaceChildren(heading, list);
      }
    }
  }

  function renderPreview() {
    const hasDraftInput = Boolean(state.editor.title.trim() || state.editor.prompt.trim());
    const pkgSpec = state.inspectedPackage?.spec || null;

    if (!hasDraftInput && pkgSpec) {
      cardTitleEl.textContent = pkgSpec.name || pkgSpec.itemId || "Sample Item";
      cardDescEl.textContent = pkgSpec.gameplaySummary || pkgSpec.description || "";
      cardQualityBadgeEl.textContent = `Q${pkgSpec.quality ?? 0}`;
      cardTypeBadgeEl.textContent = pkgSpec.itemType === "active" ? "Active" : "Passive";
      cardRefinementEl.textContent = pkgSpec.description
        ? `Pickup subtitle: "${pkgSpec.description}"`
        : "Loaded sample item package.";
      if (cardNotesEl) {
        cardNotesEl.textContent = Array.isArray(pkgSpec.callbacksNeeded) && pkgSpec.callbacksNeeded.length > 0
          ? `Callbacks: ${pkgSpec.callbacksNeeded.join(", ")}`
          : "";
        cardNotesEl.hidden = !cardNotesEl.textContent;
      }
    } else {
      const title = derivePreviewTitle(state.editor.title, state.editor.prompt);
      const typeLabel = state.editor.itemType === "active" ? "Active" : "Passive";
      const qualityLabel = `Q${state.editor.quality}`;

      cardTitleEl.textContent = title;
      cardDescEl.textContent = state.editor.prompt.trim()
        ? state.editor.prompt.trim()
        : "Enter a prompt in the center pane to preview your draft card.";
      cardQualityBadgeEl.textContent = qualityLabel;
      cardTypeBadgeEl.textContent = typeLabel;
      cardRefinementEl.textContent = state.editor.refinement.trim()
        ? state.editor.refinement.trim()
        : "No refinement notes yet.";

      if (cardNotesEl) {
        const trimmedNotes = state.editor.notes.trim();
        cardNotesEl.textContent = trimmedNotes ? `Notes: ${trimmedNotes}` : "";
        cardNotesEl.hidden = !trimmedNotes;
      }
    }

    if (!state.inspectedPackage?.xml && !state.codeDirty) {
      const pendingXml = buildPendingXml(state.editor);
      state.codeEditor.xmlText = pendingXml;
      setCodeControlValue(xmlSummaryBoxEl, pendingXml);
    }

    renderPackagePreview();
  }

  function renderStatus() {
    const formatted = formatStatusSnapshot(state.statusSnapshot, state.statusError);
    for (const [key, badge] of Object.entries(formatted.badges)) {
      const badgeEl = doc.querySelector(`[data-status-badge="${key}"]`);
      if (!badgeEl) continue;
      badgeEl.dataset.state = badge.tone;
      badgeEl.title = badge.detail || "";
      const valueEl = badgeEl.querySelector(".status-value");
      if (valueEl) valueEl.textContent = badge.value;
    }

    statusCheckedAtEl.textContent = formatted.checkedAtLabel;
    if (formatted.errors.length > 0) {
      statusErrorBannerEl.textContent = `Status warning — ${formatted.errors.join(" | ")}`;
      statusErrorBannerEl.hidden = false;
    } else {
      statusErrorBannerEl.textContent = "";
      statusErrorBannerEl.hidden = true;
    }
    statusBarEl.dataset.statusLoaded = "true";
  }

  function getActiveItemId() {
    const viewingRev = state.viewingRevisionId
      ? state.revisions.find((rev) => rev.revisionId === state.viewingRevisionId) || null
      : null;
    return (
      viewingRev?.spec?.itemId ||
      state.inspectedPackage?.itemId ||
      state.inspectedPackage?.spec?.itemId ||
      null
    );
  }

  function resetLogScenarioStateForRevision() {
    state.logScanResult = null;
    state.logSavedResults = [];
    state.logError = "";
    state.logFormError = "";
    state.logForm.observedResult = "";
    state.logForm.status = "blocked";
    if (logObservedResultEl) logObservedResultEl.value = "";
    if (logStatusSelectEl) logStatusSelectEl.value = "blocked";
    renderLogScenario();
  }

  function renderLogScenario() {
    const summary = formatLogScenarioSummary(state.logScanResult, {
      scanning: state.logScanning,
      error: state.logError,
    });

    if (logScenarioPanelEl) {
      logScenarioPanelEl.dataset.scenarioStatus = summary.status;
    }

    if (logRevisionBadgeEl) {
      if (state.selectedDraftId && state.viewingRevisionId) {
        logRevisionBadgeEl.textContent = `${state.selectedDraftId} · ${state.viewingRevisionId}`;
        logRevisionBadgeEl.dataset.draftId = state.selectedDraftId;
        logRevisionBadgeEl.dataset.revisionId = state.viewingRevisionId;
      } else {
        logRevisionBadgeEl.textContent = "No revision selected";
        logRevisionBadgeEl.dataset.draftId = "";
        logRevisionBadgeEl.dataset.revisionId = "";
      }
    }

    if (logParsedStatusEl) {
      logParsedStatusEl.dataset.scenarioStatus = summary.status;
      logParsedStatusEl.textContent = summary.badgeText;
    }

    if (scanLogScenarioBtn) {
      scanLogScenarioBtn.disabled = state.logScanning;
      scanLogScenarioBtn.textContent = state.logScanning ? "Scanning…" : "Scan Isaac log";
    }

    if (recordScenarioBtn) {
      recordScenarioBtn.disabled = state.logRecording;
      recordScenarioBtn.textContent = state.logRecording ? "Recording…" : "Record live result";
    }

    const latestSaved =
      state.logSavedResults.length > 0
        ? state.logSavedResults[state.logSavedResults.length - 1]
        : null;

    if (logGameVersionEl) {
      logGameVersionEl.textContent =
        state.logScanResult?.gameVersion || latestSaved?.gameVersion || "Unknown";
    }

    if (logRepentogonVersionEl) {
      logRepentogonVersionEl.textContent =
        state.logScanResult?.repentogonVersion || latestSaved?.repentogonVersion || "Unknown";
    }

    if (logScanMessageEl) {
      logScanMessageEl.textContent = summary.message;
    }

    if (logTruncatedErrorEl) {
      const errText = state.logScanResult?.truncatedError || "";
      if (errText) {
        logTruncatedErrorEl.textContent = errText;
        logTruncatedErrorEl.hidden = false;
      } else {
        logTruncatedErrorEl.textContent = "";
        logTruncatedErrorEl.hidden = true;
      }
    }

    if (logEventsListEl) {
      const events = Array.isArray(state.logScanResult?.structuredEvents)
        ? state.logScanResult.structuredEvents
        : [];
      if (events.length === 0) {
        logEventsListEl.hidden = true;
        logEventsListEl.replaceChildren();
      } else {
        logEventsListEl.hidden = false;
        logEventsListEl.replaceChildren(
          ...events.map((evt) => {
            const li = doc.createElement("li");
            li.className = "log-event-item";
            li.dataset.eventType = evt.event || "unknown";

            const typeSpan = doc.createElement("span");
            typeSpan.className = "log-event-type";
            typeSpan.textContent = evt.event || "event";

            const detailSpan = doc.createElement("span");
            detailSpan.className = "log-event-detail";
            const metaParts = [
              evt.revisionId || "",
              evt.saveSlot ? `Save ${evt.saveSlot}` : "",
              evt.detail || "",
            ].filter(Boolean);
            detailSpan.textContent = metaParts.join(" · ") || "(no detail)";

            li.appendChild(typeSpan);
            li.appendChild(detailSpan);
            return li;
          }),
        );
      }
    }

    if (logFormErrorEl) {
      if (state.logFormError) {
        logFormErrorEl.textContent = state.logFormError;
        logFormErrorEl.hidden = false;
      } else {
        logFormErrorEl.textContent = "";
        logFormErrorEl.hidden = true;
      }
    }

    const savedList = Array.isArray(state.logSavedResults) ? state.logSavedResults : [];
    if (logSavedCountEl) {
      logSavedCountEl.textContent = String(savedList.length);
    }
    if (logSavedEmptyEl) {
      logSavedEmptyEl.hidden = savedList.length > 0;
    }
    if (logSavedResultsListEl) {
      if (savedList.length === 0) {
        logSavedResultsListEl.hidden = true;
        logSavedResultsListEl.replaceChildren();
      } else {
        logSavedResultsListEl.hidden = false;
        const newestFirst = [...savedList].reverse();
        logSavedResultsListEl.replaceChildren(
          ...newestFirst.map((report) => {
            const li = doc.createElement("li");
            li.className = "log-saved-item";
            li.dataset.scenarioStatus = report.status || "blocked";
            li.dataset.revisionId = report.revisionId || "";
            li.dataset.saveSlot = String(report.saveSlot ?? "");

            const top = doc.createElement("div");
            top.className = "log-saved-item-top";

            const statusBadge = doc.createElement("span");
            statusBadge.className = "phase-pill";
            statusBadge.dataset.scenarioStatus = report.status || "blocked";
            statusBadge.textContent = report.status || "blocked";

            const meta = doc.createElement("span");
            meta.className = "log-saved-meta";
            const metaText = [
              report.revisionId || "",
              report.saveSlot ? `Save File ${report.saveSlot}` : "",
              report.recordedAt ? formatTimestampShort(report.recordedAt) : "",
            ]
              .filter(Boolean)
              .join(" · ");
            meta.textContent = metaText;

            top.appendChild(statusBadge);
            top.appendChild(meta);
            li.appendChild(top);

            if (report.observedResult) {
              const observed = doc.createElement("p");
              observed.className = "log-saved-observed";
              observed.textContent = report.observedResult;
              li.appendChild(observed);
            }

            if (report.truncatedError) {
              const errPre = doc.createElement("pre");
              errPre.className = "code-box validation-errors-box log-saved-error";
              errPre.textContent = report.truncatedError;
              li.appendChild(errPre);
            }

            return li;
          }),
        );
      }
    }
  }

  function loadSavedScenarioResultsForRevision(draftId, revisionId, itemId, loadToken) {
    if (!draftId || !revisionId || !api || typeof api.inspectLogScenario !== "function") {
      return Promise.resolve(null);
    }
    return Promise.resolve(
      api.inspectLogScenario({
        draftId,
        revisionId,
        itemId,
        savedOnly: true,
      }),
    )
      .then((res) => {
        if (loadToken !== revisionLoadToken || !res || res.ok === false) return res || null;
        if (Array.isArray(res.savedResults)) {
          state.logSavedResults = res.savedResults;
          renderLogScenario();
        }
        return res;
      })
      .catch(() => null);
  }

  async function scanIsaacLog(overrides = {}) {
    if (state.logScanning) return null;
    state.logScanning = true;
    state.logError = "";
    renderLogScenario();

    const payload = {
      draftId: overrides.draftId !== undefined ? overrides.draftId : state.selectedDraftId,
      revisionId:
        overrides.revisionId !== undefined ? overrides.revisionId : state.viewingRevisionId,
      itemId: overrides.itemId !== undefined ? overrides.itemId : getActiveItemId(),
      ...(overrides.logPath ? { logPath: overrides.logPath } : {}),
    };

    try {
      if (!api || typeof api.inspectLogScenario !== "function") {
        throw new Error(
          "Workbench log scenario IPC (window.workbenchApi.inspectLogScenario) is unavailable.",
        );
      }
      const result = await api.inspectLogScenario(payload);
      if (!result || result.ok === false) {
        state.logError = result?.error || "Failed to inspect Isaac log.txt.";
        return result || null;
      }

      state.logScanResult = result;
      state.logSavedResults = Array.isArray(result.savedResults) ? result.savedResults : [];
      state.logError = "";

      if (
        result.parsedStatus === "pass" ||
        result.parsedStatus === "fail" ||
        result.parsedStatus === "blocked"
      ) {
        state.logForm.status = result.parsedStatus;
        if (logStatusSelectEl) {
          logStatusSelectEl.value = result.parsedStatus;
        }
      }

      return result;
    } catch (error) {
      state.logError = stripIpcErrorPrefix(error, "Failed to scan Isaac log.txt.");
      return null;
    } finally {
      state.logScanning = false;
      renderLogScenario();
    }
  }

  async function recordLiveScenario(overrides = {}) {
    if (state.logRecording) return null;
    state.logFormError = "";

    const draftId = overrides.draftId !== undefined ? overrides.draftId : state.selectedDraftId;
    const revisionId =
      overrides.revisionId !== undefined ? overrides.revisionId : state.viewingRevisionId;
    if (!draftId || !revisionId) {
      state.logFormError = "Save or select a draft revision before recording live acceptance.";
      renderLogScenario();
      return null;
    }

    const rawSlot =
      overrides.saveSlot !== undefined
        ? Number(overrides.saveSlot)
        : Number(logSaveSlotSelectEl?.value ?? state.logForm.saveSlot);
    if (rawSlot === 1) {
      state.logFormError =
        "Save File 1 is strictly forbidden for live testing. Use Save File 2 or 3 only.";
      renderLogScenario();
      return null;
    }
    if (rawSlot !== 2 && rawSlot !== 3) {
      state.logFormError = "Live acceptance testing is restricted strictly to Save File 2 or 3.";
      renderLogScenario();
      return null;
    }

    const status =
      overrides.status !== undefined
        ? overrides.status
        : logStatusSelectEl?.value || state.logForm.status || "blocked";
    const observedResult =
      overrides.observedResult !== undefined
        ? String(overrides.observedResult)
        : String(logObservedResultEl?.value ?? state.logForm.observedResult ?? "");

    const viewingRev = state.revisions.find((rev) => rev.revisionId === revisionId) || null;
    const specScenario =
      viewingRev?.spec?.testScenario || state.inspectedPackage?.spec?.testScenario || null;

    const payload = {
      draftId,
      revisionId,
      itemId: overrides.itemId !== undefined ? overrides.itemId : getActiveItemId(),
      status,
      saveSlot: rawSlot,
      scenario: specScenario
        ? {
            setup: specScenario.setup || "",
            action: specScenario.action || "",
            expected: specScenario.expected || "",
          }
        : undefined,
      expectedResult: overrides.expectedResult ?? specScenario?.expected ?? "",
      observedResult,
      gameVersion: overrides.gameVersion ?? state.logScanResult?.gameVersion ?? null,
      repentogonVersion:
        overrides.repentogonVersion ?? state.logScanResult?.repentogonVersion ?? null,
      truncatedError:
        overrides.truncatedError !== undefined
          ? overrides.truncatedError
          : state.logScanResult?.truncatedError ?? null,
      structuredEvents:
        overrides.structuredEvents ?? state.logScanResult?.structuredEvents ?? [],
    };

    state.logRecording = true;
    renderLogScenario();

    try {
      if (!api || typeof api.recordScenarioResult !== "function") {
        throw new Error(
          "Workbench scenario recording IPC (window.workbenchApi.recordScenarioResult) is unavailable.",
        );
      }
      const result = await api.recordScenarioResult(payload);
      if (!result || result.ok === false) {
        state.logFormError = result?.error || "Failed to record scenario result.";
        return result || null;
      }

      state.logSavedResults = Array.isArray(result.savedResults)
        ? result.savedResults
        : result.report
          ? [...state.logSavedResults, result.report]
          : state.logSavedResults;
      state.logFormError = "";
      state.logForm.observedResult = "";
      if (logObservedResultEl) {
        logObservedResultEl.value = "";
      }
      return result;
    } catch (error) {
      state.logFormError = stripIpcErrorPrefix(error, "Failed to record live scenario result.");
      return null;
    } finally {
      state.logRecording = false;
      renderLogScenario();
    }
  }

  function loadRevisionIntoEditor(revision, { packageView = null } = {}) {
    const loadToken = ++revisionLoadToken;
    state.viewingRevisionId = revision.revisionId;
    const snapshot = {
      title: revision.title ?? "",
      prompt: revision.prompt ?? "",
      refinement: revision.refinement ?? "",
      quality: Number.isInteger(revision.quality) ? revision.quality : 3,
      itemType: revision.itemType === "active" ? "active" : "passive",
      notes: revision.notes ?? "",
    };
    state.loadedRevisionSnapshot = { ...snapshot };
    state.editor = { ...snapshot };

    const revCustomTears =
      typeof revision.spec?.hasCustomTears === "boolean"
        ? revision.spec.hasCustomTears
        : typeof revision.artifacts?.hasCustomTears === "boolean"
          ? revision.artifacts.hasCustomTears
          : false;
    state.hasCustomTears = revCustomTears;
    if (customTearsEl) {
      customTearsEl.checked = revCustomTears;
    }

    state.generatedArt = null;
    state.artError = "";
    syncEditorInputsFromState();
    renderRevisionsPane();
    renderRevisionContext();
    resetLogScenarioStateForRevision();
    void loadSavedScenarioResultsForRevision(
      state.selectedDraftId,
      revision.revisionId,
      revision.spec?.itemId || packageView?.itemId || null,
      loadToken,
    );

    if (revision.packagePath) {
      const authoritativeReview =
        revision.reviewState ?? packageView?.reviewState ?? null;
      state.validationReport = revision.validationReport ?? packageView?.validation ?? null;
      state.validationError = "";

      if (packageView) {
        applyPackageViewToState(packageView, { reviewStateOverride: authoritativeReview });
        renderValidationStatus();
        renderArtStatus();
        renderPreview();
        return Promise.resolve(packageView);
      }

      state.reviewState = authoritativeReview;
      state.humanReviewChecked = Boolean(authoritativeReview?.approved === true);
      state.codeEditor = {
        specText: revision.spec ? JSON.stringify(revision.spec, null, 2) : "{}",
        luaText: state.codeEditor.luaText || DEFAULT_EMPTY_LUA,
        xmlText: state.codeEditor.xmlText || buildPendingXml(state.editor),
      };
      state.codeDirty = false;
      state.luaDirtySinceReview = false;
      syncCodeEditorsFromState();
      renderReviewStatus();
      renderValidationStatus();
      renderArtStatus();
      renderPreview();

      if (api && typeof api.inspectPackage === "function") {
        return Promise.resolve(api.inspectPackage(revision.packagePath))
          .then((inspected) => {
            if (loadToken !== revisionLoadToken || !inspected) return inspected || null;
            if (inspected.validation) {
              state.validationReport = inspected.validation;
            }
            applyPackageViewToState(inspected, {
              reviewStateOverride: revision.reviewState ?? inspected.reviewState ?? null,
            });
            renderValidationStatus();
            renderArtStatus();
            renderPreview();
            return inspected;
          })
          .catch(() => null);
      }
      return Promise.resolve(null);
    }

    state.validationReport = null;
    state.validationError = "";
    applyPackageViewToState(null);
    renderValidationStatus();
    renderArtStatus();
    renderPreview();
    return Promise.resolve(null);
  }

  function selectRevision(revisionId) {
    const found = state.revisions.find((rev) => rev.revisionId === revisionId);
    if (!found) return Promise.resolve(null);
    state.draftActionError = "";
    renderDraftActionError();
    return loadRevisionIntoEditor(found);
  }

  function startNewDraft() {
    revisionLoadToken += 1;
    state.selectedDraftId = null;
    state.selectedDraft = null;
    state.revisions = [];
    state.viewingRevisionId = null;
    state.loadedRevisionSnapshot = null;
    state.draftActionError = "";
    state.editor = createEmptyEditor();
    state.hasCustomTears = false;
    if (customTearsEl) customTearsEl.checked = false;
    state.generatedArt = null;
    state.artError = "";
    state.validationReport = null;
    state.validationError = "";
    syncEditorInputsFromState();
    applyPackageViewToState(null);
    renderDraftActionError();
    renderDraftsPane();
    renderRevisionContext();
    renderValidationStatus();
    renderArtStatus();
    renderPreview();
    resetLogScenarioStateForRevision();
    if (titleEl && typeof titleEl.focus === "function") {
      titleEl.focus();
    }
  }

  async function selectDraft(draftId, { revisionId = null, packageView = null } = {}) {
    if (!api || typeof api.getDraft !== "function") {
      state.draftActionError = "Workbench draft store IPC (window.workbenchApi.getDraft) is unavailable.";
      renderDraftActionError();
      return null;
    }

    try {
      const result = await api.getDraft(draftId);
      state.selectedDraftId = result.draft.draftId;
      state.selectedDraft = result.draft;
      state.revisions = Array.isArray(result.revisions) ? result.revisions : [];
      state.draftActionError = "";
      renderDraftActionError();

      const targetRevision =
        (revisionId && state.revisions.find((rev) => rev.revisionId === revisionId)) ||
        state.revisions[state.revisions.length - 1];

      if (targetRevision) {
        await loadRevisionIntoEditor(targetRevision, { packageView });
      }
      renderDraftsPane();
      return result;
    } catch (error) {
      state.draftActionError = stripIpcErrorPrefix(error, `Failed to load draft "${draftId}".`);
      renderDraftActionError();
      return null;
    }
  }

  async function loadDrafts({ preserveSelection = true } = {}) {
    state.draftsStatus = "loading";
    state.draftsError = "";
    renderDraftsPane();

    try {
      if (!api || typeof api.listDrafts !== "function") {
        throw new Error("Workbench draft store IPC (window.workbenchApi.listDrafts) is unavailable.");
      }
      const drafts = await api.listDrafts();
      state.drafts = Array.isArray(drafts) ? drafts : [];
      state.draftsStatus = state.drafts.length > 0 ? "ready" : "empty";
      state.draftsError = "";

      if (
        preserveSelection &&
        state.selectedDraftId &&
        !state.drafts.some((d) => (d.draftId || d.id) === state.selectedDraftId)
      ) {
        state.selectedDraftId = null;
        state.selectedDraft = null;
        state.revisions = [];
        state.viewingRevisionId = null;
        state.loadedRevisionSnapshot = null;
      }
    } catch (error) {
      state.drafts = [];
      state.draftsStatus = "error";
      state.draftsError = stripIpcErrorPrefix(error, "Failed to read local drafts.");
    } finally {
      if (draftsPaneEl) {
        draftsPaneEl.dataset.draftsLoaded = "true";
      }
      renderDraftsPane();
      renderRevisionContext();
    }
  }

  async function saveCurrentDraft() {
    if (state.savingDraft) return null;
    state.savingDraft = true;
    state.draftActionError = "";
    renderDraftActionError();
    renderRevisionContext();

    const payload = {
      title: state.editor.title,
      prompt: state.editor.prompt,
      refinement: state.editor.refinement,
      quality: state.editor.quality,
      itemType: state.editor.itemType,
      notes: state.editor.notes,
    };

    try {
      let saved;
      if (!state.selectedDraftId) {
        if (!api || typeof api.createDraft !== "function") {
          throw new Error("Workbench draft store IPC (window.workbenchApi.createDraft) is unavailable.");
        }
        saved = await api.createDraft(payload);
      } else {
        if (!api || typeof api.saveRevision !== "function") {
          throw new Error("Workbench draft store IPC (window.workbenchApi.saveRevision) is unavailable.");
        }
        saved = await api.saveRevision(state.selectedDraftId, {
          ...payload,
          parentRevisionId: state.viewingRevisionId || state.selectedDraft?.latestRevisionId,
        });
      }

      const targetDraftId = saved.draft.draftId;
      const targetRevisionId = saved.revision.revisionId;

      await loadDrafts({ preserveSelection: false });
      await selectDraft(targetDraftId, { revisionId: targetRevisionId });
      return saved;
    } catch (error) {
      state.draftActionError = stripIpcErrorPrefix(error, "Failed to save draft revision.");
      renderDraftActionError();
      return null;
    } finally {
      state.savingDraft = false;
      renderRevisionContext();
    }
  }

  function setQuality(value) {
    state.editor.quality = value;
    for (const btn of qualityButtons) {
      const active = Number(btn.dataset.quality) === value;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
    }
    renderRevisionContext();
    renderPreview();
  }

  function setItemType(value) {
    state.editor.itemType = value === "active" ? "active" : "passive";
    for (const btn of itemTypeButtons) {
      const active = btn.dataset.itemType === state.editor.itemType;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
    }
    renderRevisionContext();
    renderPreview();
  }

  function setActiveTab(tabName) {
    state.activeTab = tabName;
    for (const btn of tabButtons) {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    for (const panel of tabPanels) {
      const active = panel.dataset.tabPanel === tabName;
      panel.classList.toggle("is-active", active);
      panel.hidden = !active;
    }
  }

  function getViewingRevision() {
    if (!state.viewingRevisionId) return null;
    return state.revisions.find((rev) => rev.revisionId === state.viewingRevisionId) || null;
  }

  async function inspectPackage(packageDir = undefined) {
    if (!api || typeof api.inspectPackage !== "function") {
      return null;
    }
    try {
      const inspected = await api.inspectPackage(packageDir);
      if (inspected) {
        const viewingRev = getViewingRevision();
        const matchesViewing =
          Boolean(viewingRev?.packagePath) &&
          inspected.packageDir === viewingRev.packagePath;
        applyPackageViewToState(inspected, {
          reviewStateOverride: matchesViewing
            ? viewingRev.reviewState ?? inspected.reviewState ?? null
            : inspected.reviewState ?? null,
        });
        if (inspected.validation && !state.validationReport) {
          state.validationReport = inspected.validation;
        }
      }
      renderPreview();
      renderValidationStatus();
      renderReviewStatus();
      return inspected;
    } catch {
      return null;
    }
  }

  async function validatePackage(packageDir = undefined) {
    if (state.validating) return null;
    state.validating = true;
    state.validationError = "";
    renderValidationStatus();

    const viewingRev = getViewingRevision();
    const targetPkg =
      packageDir !== undefined
        ? packageDir
        : viewingRev?.packagePath ?? state.inspectedPackage?.packageDir;

    try {
      const hasValidate = Boolean(api && typeof api.validatePackage === "function");
      const hasInspect = Boolean(api && typeof api.inspectPackage === "function");
      if (!hasValidate && !hasInspect) {
        throw new Error(
          "Workbench validation IPC (window.workbenchApi.validatePackage) is unavailable.",
        );
      }

      let report = null;
      if (hasValidate) {
        report = await api.validatePackage(targetPkg);
      }
      if (hasInspect) {
        const inspected = await api.inspectPackage(targetPkg);
        if (inspected) {
          const matchesViewing =
            Boolean(viewingRev?.packagePath) &&
            inspected.packageDir === viewingRev.packagePath;
          applyPackageViewToState(inspected, {
            reviewStateOverride: matchesViewing
              ? viewingRev.reviewState ?? inspected.reviewState ?? null
              : inspected.reviewState ?? null,
          });
          if (!report && inspected.validation) {
            report = inspected.validation;
          }
        }
      }

      state.validationReport = report;
      state.validationError = "";
      renderPreview();
      return report;
    } catch (error) {
      state.validationReport = null;
      state.validationError = stripIpcErrorPrefix(error, "Offline package validation failed.");
      return null;
    } finally {
      state.validating = false;
      renderValidationStatus();
      renderReviewStatus();
    }
  }

  async function authorCurrentItem(overrides = {}) {
    if (state.authoring || state.savingEdits) return null;
    state.authoring = true;
    state.draftActionError = "";
    renderDraftActionError();
    renderReviewStatus();

    const payload = {
      draftId: overrides.draftId ?? state.selectedDraftId ?? undefined,
      parentRevisionId:
        overrides.parentRevisionId ??
        state.viewingRevisionId ??
        state.selectedDraft?.latestRevisionId ??
        undefined,
      title: overrides.title ?? state.editor.title,
      prompt: overrides.prompt ?? state.editor.prompt,
      refinement: overrides.refinement ?? state.editor.refinement,
      quality: overrides.quality ?? state.editor.quality,
      itemType: overrides.itemType ?? state.editor.itemType,
      hasCustomTears:
        overrides.hasCustomTears !== undefined
          ? Boolean(overrides.hasCustomTears)
          : Boolean(state.hasCustomTears),
      notes: overrides.notes ?? state.editor.notes,
      providerMode: overrides.providerMode ?? state.authorMode ?? "template",
      artBackend: overrides.artBackend ?? state.artBackend ?? "placeholder",
    };

    try {
      if (!api || typeof api.authorItem !== "function") {
        throw new Error(
          "Workbench authoring IPC (window.workbenchApi.authorItem) is unavailable.",
        );
      }
      const result = await api.authorItem(payload);
      if (!result || result.ok === false) {
        state.draftActionError =
          result?.error || `Item authoring failed (${payload.providerMode}).`;
        renderDraftActionError();
        return result || null;
      }

      const targetDraftId = result.draft.draftId;
      const targetRevisionId = result.revision.revisionId;
      await loadDrafts({ preserveSelection: false });
      await selectDraft(targetDraftId, {
        revisionId: targetRevisionId,
        packageView: result.packageView || null,
      });
      void refreshStatus({ force: true });
      return result;
    } catch (error) {
      state.draftActionError = stripIpcErrorPrefix(error, "Failed to author item revision.");
      renderDraftActionError();
      return null;
    } finally {
      state.authoring = false;
      renderReviewStatus();
    }
  }

  async function saveAuthoredEdits(overrides = {}) {
    if (state.savingEdits || state.authoring) return null;
    state.draftActionError = "";
    renderDraftActionError();

    const specSource = overrides.spec ?? state.codeEditor.specText;
    let parsedSpec = specSource;
    if (typeof specSource === "string") {
      try {
        parsedSpec = JSON.parse(specSource);
      } catch (error) {
        state.draftActionError = `Spec JSON error: ${error?.message || String(error)}`;
        renderDraftActionError();
        return null;
      }
    }
    if (!parsedSpec || typeof parsedSpec !== "object" || Array.isArray(parsedSpec)) {
      state.draftActionError = "Spec must be a valid JSON object before saving edited revision.";
      renderDraftActionError();
      return null;
    }

    state.savingEdits = true;
    renderReviewStatus();

    const viewingRev = getViewingRevision();
    const payload = {
      draftId: overrides.draftId ?? state.selectedDraftId ?? undefined,
      parentRevisionId:
        overrides.parentRevisionId ??
        state.viewingRevisionId ??
        state.selectedDraft?.latestRevisionId ??
        undefined,
      sourcePackageDir:
        overrides.sourcePackageDir ??
        viewingRev?.packagePath ??
        state.inspectedPackage?.packageDir ??
        undefined,
      title: overrides.title ?? state.editor.title,
      prompt: overrides.prompt ?? state.editor.prompt,
      refinement: overrides.refinement ?? state.editor.refinement,
      quality: overrides.quality ?? state.editor.quality,
      itemType: overrides.itemType ?? state.editor.itemType,
      notes: overrides.notes ?? state.editor.notes,
      spec: parsedSpec,
      xml: overrides.xml ?? state.codeEditor.xmlText,
      lua: overrides.lua ?? state.codeEditor.luaText,
      reviewedByHuman:
        overrides.reviewedByHuman !== undefined
          ? Boolean(overrides.reviewedByHuman)
          : Boolean(state.humanReviewChecked),
      previousReviewState: viewingRev?.reviewState ?? state.reviewState ?? null,
    };

    try {
      if (!api || typeof api.saveAuthoredEdits !== "function") {
        throw new Error(
          "Workbench edit IPC (window.workbenchApi.saveAuthoredEdits) is unavailable.",
        );
      }
      const result = await api.saveAuthoredEdits(payload);
      if (!result || result.ok === false) {
        state.draftActionError =
          result?.error || "Failed to save edited item revision.";
        renderDraftActionError();
        return result || null;
      }

      const targetDraftId = result.draft.draftId;
      const targetRevisionId = result.revision.revisionId;
      await loadDrafts({ preserveSelection: false });
      await selectDraft(targetDraftId, {
        revisionId: targetRevisionId,
        packageView: result.packageView || null,
      });
      void refreshStatus({ force: true });
      return result;
    } catch (error) {
      state.draftActionError = stripIpcErrorPrefix(error, "Failed to save edited revision.");
      renderDraftActionError();
      return null;
    } finally {
      state.savingEdits = false;
      renderReviewStatus();
    }
  }

  function renderSessionFeedback() {
    const fb = state.sessionFeedback;
    const tone = fb?.tone || "idle";

    if (syncBtn) syncBtn.disabled = state.sessionBusy;
    if (reloadBtn) reloadBtn.disabled = state.sessionBusy;
    if (launchBtn) launchBtn.disabled = state.sessionBusy;
    if (openLogBtn) openLogBtn.disabled = state.sessionBusy;

    if (sessionFeedbackPanelEl) {
      sessionFeedbackPanelEl.dataset.sessionTone = tone;
    }
    if (sessionFeedbackTitleEl) {
      sessionFeedbackTitleEl.textContent = fb?.title || "Sync, Reload & Session Guidance";
    }
    if (sessionFeedbackBadgeEl) {
      sessionFeedbackBadgeEl.dataset.sessionTone = tone;
      sessionFeedbackBadgeEl.textContent = fb?.badgeText || "Ready";
    }
    if (sessionFeedbackMessageEl) {
      sessionFeedbackMessageEl.textContent =
        fb?.message ||
        "Click Sync to copy validated allowlisted files, Reload for luamod / restart steps, Launch to start REPENTOGON, or Open log to inspect log.txt.";
    }

    if (reloadCommandBoxEl && reloadCommandTextEl) {
      const cmd = typeof fb?.reloadCommand === "string" && fb.reloadCommand.trim() ? fb.reloadCommand.trim() : "";
      if (cmd) {
        reloadCommandTextEl.textContent = cmd;
        reloadCommandBoxEl.hidden = false;
      } else {
        reloadCommandTextEl.textContent = "";
        reloadCommandBoxEl.hidden = true;
      }
    }

    if (sessionStepsListEl) {
      const steps = Array.isArray(fb?.steps) ? fb.steps.filter(Boolean) : [];
      if (steps.length > 0) {
        sessionStepsListEl.hidden = false;
        sessionStepsListEl.replaceChildren(
          ...steps.map((step) => {
            const li = doc.createElement("li");
            li.textContent = step;
            return li;
          }),
        );
      } else {
        sessionStepsListEl.hidden = true;
        sessionStepsListEl.replaceChildren();
      }
    }

    if (sessionFilesListEl) {
      const files = Array.isArray(fb?.files) ? fb.files.filter(Boolean) : [];
      if (files.length > 0) {
        sessionFilesListEl.hidden = false;
        sessionFilesListEl.replaceChildren(
          ...files.map((file) => {
            const li = doc.createElement("li");
            li.className = "session-file-item";
            li.textContent = file;
            return li;
          }),
        );
      } else {
        sessionFilesListEl.hidden = true;
        sessionFilesListEl.replaceChildren();
      }
    }

    if (sessionSaveSafetyEl) {
      sessionSaveSafetyEl.textContent = fb?.saveSafetyNote || DEFAULT_SAVE_SAFETY_NOTE;
    }
  }

  function setSessionFeedback(feedback) {
    state.sessionFeedback = feedback;
    renderSessionFeedback();
  }

  async function syncPackage(packageDir = undefined) {
    if (state.sessionBusy) return null;
    state.sessionBusy = true;
    setSessionFeedback({
      tone: "running",
      badgeText: "Syncing…",
      title: "Syncing custom item package",
      message: "Validating package offline and checking Isaac process state…",
      reloadCommand: "",
      steps: [],
      files: [],
      saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
    });

    try {
      if (!api || typeof api.syncPackage !== "function") {
        throw new Error("Workbench sync IPC (window.workbenchApi.syncPackage) is unavailable.");
      }
      const viewingRev = getViewingRevision();
      const targetPkg =
        packageDir ?? viewingRev?.packagePath ?? state.inspectedPackage?.packageDir;
      let syncArg = targetPkg;
      if (viewingRev?.packagePath && targetPkg === viewingRev.packagePath) {
        syncArg = {
          packageDir: targetPkg,
          draftId: state.selectedDraftId,
          revisionId: viewingRev.revisionId,
          reviewState: viewingRev.reviewState ?? state.reviewState ?? null,
        };
      } else if (state.inspectedPackage && !state.inspectedPackage.isSample && targetPkg) {
        syncArg = {
          packageDir: targetPkg,
          reviewState: state.reviewState ?? null,
        };
      }
      const result = await api.syncPackage(syncArg);

      if (result?.validation) {
        state.validationReport = result.validation;
        state.validationError = "";
        renderValidationStatus();
      }

      if (result?.ok) {
        const isLuaOnly = result.status === "synced-lua-only";
        const isUpToDate = result.status === "up-to-date";
        setSessionFeedback({
          tone: "ok",
          badgeText: isLuaOnly ? "Lua synced" : isUpToDate ? "Up to date" : "Synced",
          title: isLuaOnly
            ? "Lua-only sync complete — ready for luamod"
            : isUpToDate
              ? "Installed mod already up to date"
              : "Allowlisted package files synced",
          message: result.message || "Package synced.",
          reloadCommand: result.reloadCommand || result.plan?.reloadCommand || "",
          steps: result.guidance?.steps || [],
          files: Array.isArray(result.copied) ? result.copied : [],
          saveSafetyNote: result.guidance?.saveSafetyNote || DEFAULT_SAVE_SAFETY_NOTE,
        });
      } else if (result?.status === "review-required") {
        setSessionFeedback({
          tone: "warn",
          badgeText: "Review required",
          title: "Human Lua review required before sync",
          message:
            result.message ||
            "Review and approve the item Lua before syncing to Isaac.",
          reloadCommand: "",
          steps: [
            "Inspect the Spec, Lua, and XML tabs in the right pane.",
            'Check "I have reviewed this Lua and spec" and click Save edited revision.',
            "Click Sync again once the approved revision is saved.",
          ],
          files: [],
          saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
        });
      } else if (result?.status === "restart-required") {
        setSessionFeedback({
          tone: "warn",
          badgeText: "Restart required",
          title: "Close Isaac before syncing XML / art changes",
          message:
            result.message ||
            "Close Isaac before syncing XML/art/new collectible changes, then sync and launch.",
          reloadCommand: result.reloadCommand || result.plan?.reloadCommand || "",
          steps: result.guidance?.steps || [],
          files: Array.isArray(result.plan?.changedFiles)
            ? result.plan.changedFiles.map((f) => `${f.reason}: ${f.targetRelative}`)
            : [],
          saveSafetyNote: result.guidance?.saveSafetyNote || DEFAULT_SAVE_SAFETY_NOTE,
        });
      } else {
        setSessionFeedback({
          tone: "error",
          badgeText: result?.status === "validation-failed" ? "Validation failed" : "Sync blocked",
          title:
            result?.status === "validation-failed"
              ? "Sync rejected by offline validator"
              : "Mod sync did not complete",
          message: result?.message || "Sync failed.",
          reloadCommand: result?.reloadCommand || "",
          steps: result?.guidance?.steps || [],
          files: [],
          saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
        });
      }

      return result;
    } catch (error) {
      setSessionFeedback({
        tone: "error",
        badgeText: "Error",
        title: "Mod sync error",
        message: stripIpcErrorPrefix(error, "Failed to sync item package."),
        reloadCommand: "",
        steps: [],
        files: [],
        saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
      });
      return null;
    } finally {
      state.sessionBusy = false;
      renderSessionFeedback();
      await refreshStatus({ force: true });
    }
  }

  async function loadReloadGuidance(packageDir = undefined) {
    if (state.sessionBusy) return null;
    state.sessionBusy = true;
    setSessionFeedback({
      tone: "running",
      badgeText: "Checking…",
      title: "Checking reload & restart guidance",
      message: "Inspecting Isaac process state and installed mod diff…",
      reloadCommand: "",
      steps: [],
      files: [],
      saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
    });

    try {
      if (!api || typeof api.getReloadGuidance !== "function") {
        throw new Error(
          "Workbench reload guidance IPC (window.workbenchApi.getReloadGuidance) is unavailable.",
        );
      }
      const targetPkg = packageDir ?? state.inspectedPackage?.packageDir;
      const result = await api.getReloadGuidance(targetPkg);
      const guidance = result?.guidance || null;
      const impact = result?.plan?.impact || guidance?.impact || "none";
      const tone =
        impact === "restart-required"
          ? "warn"
          : impact === "lua-only"
            ? "ok"
            : "idle";
      const badgeText =
        guidance?.action === "restart"
          ? "Restart required"
          : guidance?.action === "luamod"
            ? "luamod ready"
            : "Launch ready";

      setSessionFeedback({
        tone,
        badgeText,
        title: guidance?.title || "Reload Guidance",
        message: guidance?.summary || result?.plan?.message || "Inspect steps below.",
        reloadCommand: guidance?.reloadCommand || result?.plan?.reloadCommand || "",
        steps: Array.isArray(guidance?.steps) ? guidance.steps : [],
        files: Array.isArray(result?.plan?.changedFiles)
          ? result.plan.changedFiles.map((f) => `${f.reason}: ${f.targetRelative}`)
          : [],
        saveSafetyNote: guidance?.saveSafetyNote || DEFAULT_SAVE_SAFETY_NOTE,
      });
      return result;
    } catch (error) {
      setSessionFeedback({
        tone: "error",
        badgeText: "Error",
        title: "Reload guidance unavailable",
        message: stripIpcErrorPrefix(error, "Failed to compute reload guidance."),
        reloadCommand: "",
        steps: [],
        files: [],
        saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
      });
      return null;
    } finally {
      state.sessionBusy = false;
      renderSessionFeedback();
      await refreshStatus({ force: true });
    }
  }

  async function launchRepentogon() {
    if (state.sessionBusy) return null;
    state.sessionBusy = true;
    setSessionFeedback({
      tone: "running",
      badgeText: "Launching…",
      title: "Starting REPENTOGON launcher",
      message: "Checking running processes and installed REPENTOGON launcher path…",
      reloadCommand: state.sessionFeedback?.reloadCommand || "",
      steps: [],
      files: [],
      saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
    });

    try {
      if (!api || typeof api.launchRepentogon !== "function") {
        throw new Error(
          "Workbench launch IPC (window.workbenchApi.launchRepentogon) is unavailable.",
        );
      }
      const result = await api.launchRepentogon();
      if (result?.ok) {
        const pidLabel = result.pid ? ` (PID ${result.pid})` : "";
        setSessionFeedback({
          tone: "ok",
          badgeText: `Launched${pidLabel}`,
          title: "REPENTOGON launcher started",
          message:
            result.message ||
            "Launched REPENTOGON launcher. Select Save File 2 or 3 in game — never use Save File 1.",
          reloadCommand: state.statusSnapshot?.sync?.reloadCommand || state.sessionFeedback?.reloadCommand || "",
          steps: [
            "Start Isaac from the REPENTOGON launcher window.",
            "Select Save File 2 or 3 in game (never Save File 1).",
            "Keep the workbench open side-by-side for Lua-only sync and luamod reloads.",
          ],
          files: [],
          saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
        });
      } else {
        const isWarn =
          result?.status === "already-running" || result?.status === "missing-prerequisite";
        setSessionFeedback({
          tone: isWarn ? "warn" : "error",
          badgeText:
            result?.status === "already-running"
              ? "Already running"
              : result?.status === "missing-prerequisite"
                ? "Launcher missing"
                : "Launch failed",
          title:
            result?.status === "already-running"
              ? "Isaac or launcher is already running"
              : result?.status === "missing-prerequisite"
                ? "REPENTOGON launcher prerequisite missing"
                : "Could not launch REPENTOGON",
          message: result?.message || "REPENTOGON launcher could not be started.",
          reloadCommand: state.statusSnapshot?.sync?.reloadCommand || state.sessionFeedback?.reloadCommand || "",
          steps: [],
          files: [],
          saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
        });
      }
      return result;
    } catch (error) {
      setSessionFeedback({
        tone: "error",
        badgeText: "Error",
        title: "Launch error",
        message: stripIpcErrorPrefix(error, "Failed to start REPENTOGON launcher."),
        reloadCommand: "",
        steps: [],
        files: [],
        saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
      });
      return null;
    } finally {
      state.sessionBusy = false;
      renderSessionFeedback();
      await refreshStatus({ force: true });
    }
  }

  async function openIsaacLog() {
    if (state.sessionBusy) return null;
    state.sessionBusy = true;
    renderSessionFeedback();

    try {
      if (!api || typeof api.openLog !== "function") {
        throw new Error("Workbench log IPC (window.workbenchApi.openLog) is unavailable.");
      }
      const result = await api.openLog();
      if (result?.ok) {
        setSessionFeedback({
          tone: "ok",
          badgeText: "Log opened",
          title: "Opened Binding of Isaac log.txt",
          message: result.message || `Opened ${result.logPath || "log.txt"}.`,
          reloadCommand: state.sessionFeedback?.reloadCommand || "",
          steps: state.sessionFeedback?.steps || [],
          files: [],
          saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
        });
      } else {
        setSessionFeedback({
          tone: result?.status === "missing-log" ? "warn" : "error",
          badgeText: result?.status === "missing-log" ? "Log missing" : "Open failed",
          title: "Could not open Isaac log.txt",
          message: result?.message || "Isaac log file is not available.",
          reloadCommand: state.sessionFeedback?.reloadCommand || "",
          steps: [],
          files: [],
          saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
        });
      }
      return result;
    } catch (error) {
      setSessionFeedback({
        tone: "error",
        badgeText: "Error",
        title: "Log open error",
        message: stripIpcErrorPrefix(error, "Failed to open Isaac log.txt."),
        reloadCommand: state.sessionFeedback?.reloadCommand || "",
        steps: [],
        files: [],
        saveSafetyNote: DEFAULT_SAVE_SAFETY_NOTE,
      });
      return null;
    } finally {
      state.sessionBusy = false;
      renderSessionFeedback();
    }
  }

  async function copyReloadCommand() {
    const cmd = reloadCommandTextEl?.textContent?.trim() || state.sessionFeedback?.reloadCommand || "";
    if (!cmd) return false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cmd);
      }
      if (copyReloadCmdBtn) {
        copyReloadCmdBtn.textContent = "Copied";
        setTimeout(() => {
          if (copyReloadCmdBtn) copyReloadCmdBtn.textContent = "Copy";
        }, 1500);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function generateArt(overrides = {}) {
    if (state.artGenerating) return null;
    state.artGenerating = true;
    state.artError = "";
    renderArtStatus();

    const payload = {
      name: overrides.name ?? derivePreviewTitle(state.editor.title, state.editor.prompt),
      prompt: overrides.prompt ?? state.editor.prompt,
      itemType: overrides.itemType ?? state.editor.itemType,
      quality: overrides.quality ?? state.editor.quality,
      hasCustomTears:
        overrides.hasCustomTears !== undefined
          ? Boolean(overrides.hasCustomTears)
          : Boolean(state.hasCustomTears),
      backend: overrides.backend ?? state.artBackend ?? "placeholder",
      seed: overrides.seed ?? state.viewingRevisionId ?? "",
    };

    try {
      if (!api || typeof api.generateArt !== "function") {
        throw new Error(
          "Workbench art IPC (window.workbenchApi.generateArt) is unavailable.",
        );
      }
      const result = await api.generateArt(payload);
      if (!result || result.ok === false) {
        state.artError =
          result?.error || `Art generation failed for backend "${payload.backend}".`;
        return result || null;
      }
      state.generatedArt = result;
      state.artError = "";
      renderPackagePreview();
      return result;
    } catch (error) {
      state.artError = stripIpcErrorPrefix(error, "Failed to generate item art.");
      return null;
    } finally {
      state.artGenerating = false;
      renderArtStatus();
    }
  }

  let statusInFlightPromise = null;
  async function refreshStatus({ force = false } = {}) {
    if (statusInFlightPromise) {
      if (!force) return statusInFlightPromise;
      await statusInFlightPromise;
    }
    const run = (async () => {
      refreshStatusBtn.disabled = true;
      try {
        if (!api || typeof api.getStatus !== "function") {
          throw new Error("Workbench IPC bridge (window.workbenchApi) is unavailable.");
        }
        state.statusSnapshot = await api.getStatus(state.inspectedPackage?.packageDir);
        state.statusError = "";
      } catch (error) {
        state.statusSnapshot = null;
        state.statusError = stripIpcErrorPrefix(error, "Failed to query workbench status.");
      } finally {
        renderStatus();
        refreshStatusBtn.disabled = false;
        statusInFlightPromise = null;
      }
    })();
    statusInFlightPromise = run;
    return run;
  }

  if (titleEl) {
    titleEl.addEventListener("input", () => {
      state.editor.title = titleEl.value;
      renderRevisionContext();
      renderPreview();
    });
  }

  promptEl.addEventListener("input", () => {
    state.editor.prompt = promptEl.value;
    renderRevisionContext();
    renderPreview();
  });

  refinementEl.addEventListener("input", () => {
    state.editor.refinement = refinementEl.value;
    renderRevisionContext();
    renderPreview();
  });

  if (notesEl) {
    notesEl.addEventListener("input", () => {
      state.editor.notes = notesEl.value;
      renderRevisionContext();
      renderPreview();
    });
  }

  if (customTearsEl) {
    customTearsEl.checked = state.hasCustomTears;
    customTearsEl.addEventListener("change", () => {
      state.hasCustomTears = Boolean(customTearsEl.checked);
      renderArtStatus();
      renderPackagePreview();
    });
  }

  if (artBackendSelectEl) {
    artBackendSelectEl.value = state.artBackend;
    artBackendSelectEl.addEventListener("change", () => {
      state.artBackend = artBackendSelectEl.value || "placeholder";
      renderArtStatus();
    });
  }

  if (authorModeSelectEl) {
    authorModeSelectEl.value = state.authorMode;
    authorModeSelectEl.addEventListener("change", () => {
      state.authorMode = authorModeSelectEl.value || "template";
    });
  }

  if (generateArtBtn) {
    generateArtBtn.addEventListener("click", () => {
      void generateArt();
    });
  }

  if (generateBtn) {
    generateBtn.addEventListener("click", () => {
      void authorCurrentItem();
    });
  }

  if (specEditorEl) {
    specEditorEl.addEventListener("input", () => {
      state.codeEditor.specText = specEditorEl.value;
      state.codeDirty = true;
    });
  }

  if (luaCodeBoxEl) {
    luaCodeBoxEl.addEventListener("input", () => {
      state.codeEditor.luaText = luaCodeBoxEl.value;
      state.codeDirty = true;
      state.luaDirtySinceReview = true;
      state.humanReviewChecked = false;
      if (humanReviewCheckboxEl) {
        humanReviewCheckboxEl.checked = false;
      }
      renderReviewStatus();
    });
  }

  if (xmlSummaryBoxEl) {
    xmlSummaryBoxEl.addEventListener("input", () => {
      state.codeEditor.xmlText = xmlSummaryBoxEl.value;
      state.codeDirty = true;
    });
  }

  if (humanReviewCheckboxEl) {
    humanReviewCheckboxEl.checked = Boolean(state.humanReviewChecked);
    humanReviewCheckboxEl.addEventListener("change", () => {
      state.humanReviewChecked = Boolean(humanReviewCheckboxEl.checked);
      renderReviewStatus();
    });
  }

  if (saveEditsBtn) {
    saveEditsBtn.addEventListener("click", () => {
      void saveAuthoredEdits();
    });
  }

  for (const btn of qualityButtons) {
    btn.addEventListener("click", () => setQuality(Number(btn.dataset.quality)));
  }

  for (const btn of itemTypeButtons) {
    btn.addEventListener("click", () => setItemType(btn.dataset.itemType));
  }

  for (const btn of tabButtons) {
    btn.addEventListener("click", () => setActiveTab(btn.dataset.tab));
  }

  refreshStatusBtn.addEventListener("click", () => {
    void refreshStatus();
  });

  if (saveDraftBtn) {
    saveDraftBtn.addEventListener("click", () => {
      void saveCurrentDraft();
    });
  }

  if (validateBtn) {
    validateBtn.addEventListener("click", () => {
      void validatePackage();
    });
  }

  if (syncBtn) {
    syncBtn.addEventListener("click", () => {
      void syncPackage();
    });
  }

  if (reloadBtn) {
    reloadBtn.addEventListener("click", () => {
      void loadReloadGuidance();
    });
  }

  if (launchBtn) {
    launchBtn.addEventListener("click", () => {
      void launchRepentogon();
    });
  }

  if (openLogBtn) {
    openLogBtn.addEventListener("click", () => {
      void openIsaacLog();
    });
  }

  if (copyReloadCmdBtn) {
    copyReloadCmdBtn.addEventListener("click", () => {
      void copyReloadCommand();
    });
  }

  if (newDraftBtn) {
    newDraftBtn.addEventListener("click", () => {
      startNewDraft();
    });
  }

  if (emptyNewDraftBtn) {
    emptyNewDraftBtn.addEventListener("click", () => {
      startNewDraft();
    });
  }

  if (jumpLatestBtn) {
    jumpLatestBtn.addEventListener("click", () => {
      if (state.selectedDraft?.latestRevisionId) {
        selectRevision(state.selectedDraft.latestRevisionId);
      }
    });
  }

  draftsRetryBtn.addEventListener("click", () => {
    void loadDrafts();
  });

  if (scanLogScenarioBtn) {
    scanLogScenarioBtn.addEventListener("click", () => {
      void scanIsaacLog();
    });
  }

  if (recordScenarioBtn) {
    recordScenarioBtn.addEventListener("click", () => {
      void recordLiveScenario();
    });
  }

  if (logSaveSlotSelectEl) {
    logSaveSlotSelectEl.value = String(state.logForm.saveSlot);
    logSaveSlotSelectEl.addEventListener("change", () => {
      const val = Number(logSaveSlotSelectEl.value);
      state.logForm.saveSlot = val === 3 ? 3 : 2;
    });
  }

  if (logStatusSelectEl) {
    logStatusSelectEl.value = state.logForm.status;
    logStatusSelectEl.addEventListener("change", () => {
      state.logForm.status = logStatusSelectEl.value || "blocked";
    });
  }

  if (logObservedResultEl) {
    logObservedResultEl.addEventListener("input", () => {
      state.logForm.observedResult = logObservedResultEl.value;
    });
  }

  syncEditorInputsFromState();
  syncCodeEditorsFromState();
  renderDraftActionError();
  renderRevisionContext();
  renderValidationStatus();
  renderReviewStatus();
  renderArtStatus();
  renderSessionFeedback();
  renderLogScenario();
  renderPreview();
  void loadDrafts();
  void refreshStatus();
  void inspectPackage();

  const pollTimer =
    pollIntervalMs > 0
      ? setInterval(() => {
          void refreshStatus();
        }, pollIntervalMs)
      : null;

  return {
    state,
    refreshStatus,
    loadDrafts,
    selectDraft,
    selectRevision,
    startNewDraft,
    saveCurrentDraft,
    authorCurrentItem,
    saveAuthoredEdits,
    validatePackage,
    inspectPackage,
    syncPackage,
    loadReloadGuidance,
    launchRepentogon,
    openIsaacLog,
    copyReloadCommand,
    generateArt,
    scanIsaacLog,
    recordLiveScenario,
    setDraftsState({ status, drafts = [], error = "" }) {
      state.draftsStatus = status;
      state.drafts = drafts;
      state.draftsError = error;
      renderDraftsPane();
    },
    destroy() {
      if (pollTimer !== null) clearInterval(pollTimer);
    },
  };
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.__workbenchErrors = [];
  window.addEventListener("error", (event) => {
    window.__workbenchErrors.push(event.message || String(event.error || "Unknown renderer error"));
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    window.__workbenchErrors.push(reason?.message || String(reason || "Unhandled rejection"));
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      window.__workbenchController = mountWorkbench();
    });
  } else {
    window.__workbenchController = mountWorkbench();
  }
}
