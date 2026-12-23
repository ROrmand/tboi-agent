import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ALLOWED_SAVE_SLOTS,
  createScenarioStore,
  DEFAULT_MAX_ERROR_CHARS,
  inspectIsaacLogScenario,
  LogScenarioError,
  parseIsaacLog,
  SCHEMA_VERSION,
  tailIsaacLog,
  truncateGameError,
  validateSaveSlot,
  validateScenarioStatus,
} from "./log-scenarios.mjs";
import { createWorkbenchStore } from "./workbench-store.mjs";

const SAMPLE_MULTI_REV_LOG = [
  "[INFO] - timeBeginPeriod( 1 )",
  "[INFO] - Binding of Isaac: Repentance+ v1.9.7.12.J273",
  '[INFO] - [Lua] [NebiusBridge] state {"run":"run-1","save_slot":2,"repentogon_version":"v1.1.3"}',
  '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"wall_breaker","revisionId":"rev-0003","event":"loaded","detail":"Loaded rev-0003","timestamp":"2026-12-20T22:01:00.000Z"}',
  '[INFO] - [Lua] [TBOI_WORKBENCH] {"itemId":"wall_breaker","revisionId":"rev-0003","event":"triggered","detail":"Used active facing inner wall","timestamp":"2026-12-20T22:01:02.000Z"}',
  '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"wall_breaker","revisionId":"rev-0003","event":"assert_pass","detail":"Inner wall opened cleanly","saveSlot":2,"timestamp":"2026-12-20T22:01:03.000Z"}',
  '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"wall_breaker","revisionId":"rev-0004","event":"loaded","detail":"Loaded rev-0004 after luamod","timestamp":"2026-12-20T22:05:00.000Z"}',
  '[INFO] - [Lua] Error in "MC_USE_ITEM" call: ...mods/live_sprite_swap_demo/custom_items/wall_breaker/item.lua:42: attempt to index a nil value (local \'room\')',
  "stack traceback:",
  "\t...mods/live_sprite_swap_demo/custom_items/wall_breaker/item.lua:42: in function 'onUseItem'",
  "\t...mods/live_sprite_swap_demo/main.lua:188: in function <...main.lua:180>",
  "[INFO] - Normal subsequent game line that should not be in traceback",
].join("\n");

test("parseIsaacLog extracts game/REPENTOGON versions, structured events, and attributes Lua stack traces to the exact revision", () => {
  const rev4 = parseIsaacLog(SAMPLE_MULTI_REV_LOG, {
    itemId: "wall_breaker",
    revisionId: "rev-0004",
  });

  assert.equal(rev4.gameVersion, "Binding of Isaac: Repentance+ v1.9.7.12.J273");
  assert.equal(rev4.repentogonVersion, "v1.1.3");
  assert.equal(rev4.parsedStatus, "fail");
  assert.equal(rev4.structuredEvents.length, 1);
  assert.equal(rev4.structuredEvents[0].event, "loaded");
  assert.equal(rev4.structuredEvents[0].revisionId, "rev-0004");
  assert.equal(rev4.errors.length, 1);
  assert.equal(rev4.errors[0].revisionId, "rev-0004");
  assert.equal(rev4.errors[0].itemId, "wall_breaker");
  assert.match(rev4.errors[0].message, /attempt to index a nil value/);
  assert.equal(rev4.errors[0].stackLines.length, 3);
  assert.ok(rev4.truncatedError);
  assert.match(rev4.truncatedError, /wall_breaker @ rev-0004/);
  assert.match(rev4.truncatedError, /stack traceback:/);
  assert.doesNotMatch(rev4.truncatedError, /Normal subsequent game line/);

  // rev-0003 passed cleanly and MUST NOT inherit rev-0004's Lua error.
  const rev3 = parseIsaacLog(SAMPLE_MULTI_REV_LOG, {
    itemId: "wall_breaker",
    revisionId: "rev-0003",
  });
  assert.equal(rev3.parsedStatus, "pass");
  assert.equal(rev3.errors.length, 0);
  assert.equal(rev3.truncatedError, null);
  assert.equal(rev3.structuredEvents.length, 3);
  assert.deepEqual(
    rev3.structuredEvents.map((e) => e.event),
    ["loaded", "triggered", "assert_pass"],
  );

  // Unseen rev-0005 is blocked (never loaded in log.txt).
  const rev5 = parseIsaacLog(SAMPLE_MULTI_REV_LOG, {
    itemId: "wall_breaker",
    revisionId: "rev-0005",
  });
  assert.equal(rev5.parsedStatus, "blocked");
  assert.equal(rev5.errors.length, 0);
  assert.equal(rev5.truncatedError, null);
});

test("parseIsaacLog handles text REPENTOGON markers, ERR: lines, luamod errors, and malformed JSON safely", () => {
  const log = [
    "[INFO] - Binding of Isaac: Repentance+ v1.9.7.12.J273",
    "[INFO] - REPENTOGON v1.1.4-beta initialized",
    "[INFO] - [Lua] [WORKBENCH_SCENARIO] {not valid json",
    '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"arc_bow","revisionId":"rev-0002","event":"loaded"}',
    "[INFO] - ERR: luamod failed for custom_items/arc_bow/item.lua:19: syntax error near 'end'",
  ].join("\n");

  const parsed = parseIsaacLog(log, { itemId: "arc_bow", revisionId: "rev-0002" });
  assert.equal(parsed.repentogonVersion, "v1.1.4-beta");
  assert.equal(parsed.parseWarnings.length, 1);
  assert.equal(parsed.parsedStatus, "fail");
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.truncatedError, /luamod failed/);
});

test("truncateGameError enforces maxErrorChars deterministically and associates error with revisionId", () => {
  const longStack = Array.from(
    { length: 40 },
    (_, idx) => `\t...mods/live_sprite_swap_demo/custom_items/wall_breaker/item.lua:${10 + idx}: in function 'step_${idx}'`,
  );
  const errors = [
    {
      lineNumber: 88,
      revisionId: "rev-0004",
      itemId: "wall_breaker",
      message: 'Error in "MC_USE_ITEM" call: attempt to index a nil value (local "grid")',
      stackLines: ["stack traceback:", ...longStack],
    },
  ];

  const truncated240a = truncateGameError(errors, {
    maxErrorChars: 240,
    revisionId: "rev-0004",
    itemId: "wall_breaker",
  });
  const truncated240b = truncateGameError(errors, {
    maxErrorChars: 240,
    revisionId: "rev-0004",
    itemId: "wall_breaker",
  });

  assert.equal(truncated240a, truncated240b, "truncation must be deterministic");
  assert.ok(truncated240a.length <= 240, `expected <= 240 chars, got ${truncated240a.length}`);
  assert.match(truncated240a, /wall_breaker @ rev-0004/);
  assert.match(truncated240a, /\.\.\. \[truncated\]$/);

  const defaultTruncated = truncateGameError(errors, {
    revisionId: "rev-0004",
    itemId: "wall_breaker",
  });
  assert.ok(defaultTruncated.length <= DEFAULT_MAX_ERROR_CHARS);
  assert.match(defaultTruncated, /\.\.\. \[truncated\]$/);
});

test("classification rules: Lua error overrides pass, assert_fail fails, Ack() never counts as pass, Save File 1 pass is blocked", () => {
  // 1. Ack() alone never counts as pass
  const ackOnlyLog = [
    "[INFO] - Binding of Isaac: Repentance+ v1.9.7.12.J273",
    '[INFO] - [Lua] [NebiusBridge] ack {"id":"job-1","ok":true}',
    "[INFO] - [Lua] Ack() receipt confirmed for job-1",
  ].join("\n");
  const ackParsed = parseIsaacLog(ackOnlyLog, { itemId: "ember_charm", revisionId: "rev-0001" });
  assert.equal(ackParsed.parsedStatus, "blocked");
  assert.match(ackParsed.parsedReason, /Ack\(\)/);

  // 2. Lua error overrides assert_pass on same revision
  const passThenErrorLog = [
    '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"ember_charm","revisionId":"rev-0002","event":"assert_pass","detail":"Damage boosted","saveSlot":2}',
    '[INFO] - [Lua] Error in "MC_POST_UPDATE" call: ...custom_items/ember_charm/item.lua:12: attempt to call a nil value',
  ].join("\n");
  const overrideParsed = parseIsaacLog(passThenErrorLog, {
    itemId: "ember_charm",
    revisionId: "rev-0002",
  });
  assert.equal(overrideParsed.parsedStatus, "fail");
  assert.ok(overrideParsed.truncatedError);

  // 3. assert_fail triggers fail with truncatedError
  const assertFailLog = [
    '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"ember_charm","revisionId":"rev-0002","event":"assert_fail","detail":"Expected +0.5 damage, got +0.0"}',
  ].join("\n");
  const failParsed = parseIsaacLog(assertFailLog, {
    itemId: "ember_charm",
    revisionId: "rev-0002",
  });
  assert.equal(failParsed.parsedStatus, "fail");
  assert.match(failParsed.truncatedError, /Expected \+0\.5 damage/);

  // 4. loaded/equipped alone -> blocked (awaiting assert_pass or human confirmation)
  const loadedOnlyLog = [
    '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"ember_charm","revisionId":"rev-0002","event":"loaded"}',
    '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"ember_charm","revisionId":"rev-0002","event":"equipped"}',
  ].join("\n");
  assert.equal(
    parseIsaacLog(loadedOnlyLog, { itemId: "ember_charm", revisionId: "rev-0002" }).parsedStatus,
    "blocked",
  );

  // 5. assert_pass claiming Save File 1 -> blocked for save safety
  const slot1PassLog = [
    '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"ember_charm","revisionId":"rev-0002","event":"assert_pass","saveSlot":1}',
  ].join("\n");
  const slot1Parsed = parseIsaacLog(slot1PassLog, {
    itemId: "ember_charm",
    revisionId: "rev-0002",
  });
  assert.equal(slot1Parsed.parsedStatus, "blocked");
  assert.match(slot1Parsed.parsedReason, /Save File 1/i);
});

test("tailIsaacLog handles missing log safely and bounds reads with header version fallback", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-log-tail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const missingPath = path.join(dir, "does-not-exist-log.txt");
  const missingTail = await tailIsaacLog(missingPath);
  assert.equal(missingTail.exists, false);
  assert.equal(missingTail.content, "");

  const missingInspection = await inspectIsaacLogScenario({
    draftId: "draft-missing",
    revisionId: "rev-0001",
    itemId: "ember_charm",
    logPath: missingPath,
    scenariosDir: path.join(dir, "scenarios"),
  });
  assert.equal(missingInspection.logExists, false);
  assert.equal(missingInspection.parsedStatus, "blocked");
  assert.deepEqual(missingInspection.savedResults, []);

  // Large log exceeding maxBytes still recovers game version from header + event from tail.
  const largeLogPath = path.join(dir, "large-log.txt");
  const filler = "[INFO] - filler tick line for log size padding\n".repeat(200);
  const largeContent = [
    "[INFO] - Binding of Isaac: Repentance+ v1.9.7.12.J273",
    '[INFO] - [Lua] [NebiusBridge] state {"repentogon_version":"v1.1.3"}',
    filler,
    '[INFO] - [Lua] [WORKBENCH_SCENARIO] {"itemId":"ember_charm","revisionId":"rev-0001","event":"assert_pass","saveSlot":3}',
  ].join("\n");
  await writeFile(largeLogPath, largeContent, "utf8");

  const boundedTail = await tailIsaacLog(largeLogPath, { maxBytes: 512 });
  assert.equal(boundedTail.exists, true);
  assert.equal(boundedTail.truncated, true);
  assert.ok(boundedTail.bytesRead <= 512);

  const inspectedLarge = await inspectIsaacLogScenario({
    draftId: "draft-large",
    revisionId: "rev-0001",
    itemId: "ember_charm",
    logPath: largeLogPath,
    scenariosDir: path.join(dir, "scenarios"),
    maxBytes: 512,
  });
  assert.equal(inspectedLarge.logExists, true);
  assert.equal(inspectedLarge.logTruncated, true);
  assert.equal(inspectedLarge.gameVersion, "Binding of Isaac: Repentance+ v1.9.7.12.J273");
  assert.equal(inspectedLarge.repentogonVersion, "v1.1.3");
  assert.equal(inspectedLarge.parsedStatus, "pass");
});

test("saveSlot validation strictly permits Save File 2 or 3 and rejects Save File 1", () => {
  assert.deepEqual(ALLOWED_SAVE_SLOTS, [2, 3]);
  assert.equal(validateSaveSlot(2), 2);
  assert.equal(validateSaveSlot(3), 3);
  assert.equal(validateSaveSlot("2"), 2);
  assert.equal(validateSaveSlot("3"), 3);

  assert.throws(
    () => validateSaveSlot(1),
    (err) => err instanceof LogScenarioError && err.code === "SAVE_SLOT_1_FORBIDDEN",
  );
  assert.throws(
    () => validateSaveSlot("1"),
    (err) => err instanceof LogScenarioError && err.code === "SAVE_SLOT_1_FORBIDDEN",
  );
  for (const invalid of [0, 4, -1, null, undefined, "two", 2.5]) {
    assert.throws(
      () => validateSaveSlot(invalid),
      (err) => err instanceof LogScenarioError && err.code === "INVALID_SAVE_SLOT",
    );
  }

  for (const validStatus of ["pass", "fail", "blocked"]) {
    assert.equal(validateScenarioStatus(validStatus), validStatus);
  }
  assert.throws(
    () => validateScenarioStatus("ack"),
    (err) => err instanceof LogScenarioError && err.code === "INVALID_STATUS",
  );
});

test("scenario ledger persists Section 7.4 reports per (draftId, revisionId) without mutating immutable rev-NNNN.json", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tboi-scenario-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const draftsDir = path.join(dir, "drafts");
  const wbStore = createWorkbenchStore({ baseDir: draftsDir });
  const created = await wbStore.createDraft({
    draftId: "draft-wall-test",
    title: "Wall Breaker",
    prompt: "Breaks an interior room wall.",
    refinement: "6 charges.",
    quality: 4,
    itemType: "active",
    notes: "Live test on Save File 2",
  });
  const rev1Path = path.join(draftsDir, "draft-wall-test", "revisions", "rev-0001.json");
  const rev1RawBefore = await readFile(rev1Path, "utf8");

  const scenarioStore = createScenarioStore({
    draftsDir,
    now: () => new Date("2026-12-20T22:30:00.000Z"),
  });

  // Save File 1 must be rejected at persistence boundary.
  await assert.rejects(
    () =>
      scenarioStore.recordScenarioResult({
        draftId: created.draft.draftId,
        revisionId: "rev-0001",
        itemId: "wall_breaker",
        status: "pass",
        saveSlot: 1,
        observedResult: "Attempted Save File 1",
      }),
    (err) => err instanceof LogScenarioError && err.code === "SAVE_SLOT_1_FORBIDDEN",
  );

  // Record a fail report on Save File 2.
  const failSaved = await scenarioStore.recordScenarioResult({
    draftId: created.draft.draftId,
    revisionId: "rev-0001",
    itemId: "wall_breaker",
    status: "fail",
    saveSlot: 2,
    gameVersion: "Binding of Isaac: Repentance+ v1.9.7.12.J273",
    repentogonVersion: "v1.1.3",
    scenario: {
      setup: "Start disposable run on Save File 2.",
      action: "Face inner rock wall and press Space.",
      expected: "Wall tile breaks and charge is consumed.",
    },
    observedResult: "Lua threw nil room error on MC_USE_ITEM.",
    structuredEvents: [
      {
        tag: "WORKBENCH_SCENARIO",
        itemId: "wall_breaker",
        revisionId: "rev-0001",
        event: "loaded",
        detail: "Loaded",
      },
    ],
    truncatedError: 'Game error (wall_breaker @ rev-0001): attempt to index a nil value',
  });

  assert.equal(failSaved.report.schemaVersion, SCHEMA_VERSION);
  assert.equal(failSaved.report.draftId, "draft-wall-test");
  assert.equal(failSaved.report.revisionId, "rev-0001");
  assert.equal(failSaved.report.itemId, "wall_breaker");
  assert.equal(failSaved.report.status, "fail");
  assert.equal(failSaved.report.saveSlot, 2);
  assert.equal(failSaved.report.gameVersion, "Binding of Isaac: Repentance+ v1.9.7.12.J273");
  assert.equal(failSaved.report.repentogonVersion, "v1.1.3");
  assert.equal(failSaved.report.scenario.expected, "Wall tile breaks and charge is consumed.");
  assert.equal(failSaved.report.observedResult, "Lua threw nil room error on MC_USE_ITEM.");
  assert.equal(failSaved.report.structuredEvents.length, 1);
  assert.match(failSaved.report.truncatedError, /attempt to index a nil value/);
  assert.equal(failSaved.report.recordedAt, "2026-12-20T22:30:00.000Z");

  // Ledger path is outside draftsDir (<draftsDir>/../scenarios/<draftId>/<revisionId>.json)
  assert.equal(
    failSaved.ledgerPath,
    path.join(dir, "scenarios", "draft-wall-test", "rev-0001.json"),
  );

  // Record a second report on Save File 3; both reports are retained in order.
  const passSaved = await scenarioStore.recordScenarioResult({
    draftId: created.draft.draftId,
    revisionId: "rev-0001",
    itemId: "wall_breaker",
    status: "pass",
    saveSlot: 3,
    expectedResult: "Wall opens cleanly.",
    observedResult: "Confirmed collision & Continue on Save File 3.",
  });
  assert.equal(passSaved.savedResults.length, 2);
  assert.equal(passSaved.latest.status, "pass");
  assert.equal(passSaved.latest.saveSlot, 3);
  assert.equal(passSaved.latest.scenario.expected, "Wall opens cleanly.");

  // Immutable revision file MUST remain byte-for-byte unchanged & pass hash check!
  const rev1RawAfter = await readFile(rev1Path, "utf8");
  assert.equal(rev1RawAfter, rev1RawBefore);
  const reloadedRev1 = await wbStore.getRevision("draft-wall-test", "rev-0001");
  assert.equal(reloadedRev1.contentHash, created.revision.contentHash);
});
