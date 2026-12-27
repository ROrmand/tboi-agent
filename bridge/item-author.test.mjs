import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { syncWorkbenchPackage } from "./isaac-session.mjs";
import {
  authorItemPackage,
  createAuthorProvider,
  createHttpModelComplete,
  isReviewApprovedForPackage,
  ItemAuthorError,
  saveEditedItemPackage,
} from "./item-author.mjs";
import { computeBufferHash } from "./item-package.mjs";
import { validateItemPackage } from "./item-validate.mjs";
import { createWorkbenchStore } from "./workbench-store.mjs";

test("intent requests require a strict schema while chat uses plain text and authoring keeps JSON", async () => {
  const metrics = [];
  const complete = createHttpModelComplete({
    onMetrics: entry => metrics.push(entry),
    apiKey: "offline-test", env: {},
    fetchImpl: async (_, { body }) => ({ ok: true, json: async () => JSON.parse(body) }),
  });
  const intent = await complete({ kind: "intent", prompt: "Design" });
  assert.deepEqual(intent.chat_template_kwargs, { enable_thinking: false });
  assert.equal(intent.response_format.type, "json_schema");
  const { strict, schema } = intent.response_format.json_schema;
  assert.equal(strict, true);
  for (const object of [schema, schema.properties.composition]) {
    assert.equal(object.additionalProperties, false);
    assert.deepEqual(object.required, Object.keys(object.properties));
  }
  for (const field of ["effect", "fidelity", "delivered", "composition", "reason", "name",
    "description", "gameplaySummary", "itemType", "quality", "hasCustomTears", "charges", "artNeeds"]) {
    assert.ok(schema.required.includes(field));
  }
  assert.ok(schema.properties.fidelity.enum.includes("blocked"));
  assert.deepEqual(schema.properties.composition.required, ["triggers", "callbacks", "apis", "actions", "assets"]);
  const author = await complete({ kind: "author", prompt: "Author" });
  assert.deepEqual(author.response_format, { type: "json_object" });
  for (const kind of ["draft", "repair"]) {
    const body = await complete({ kind, localXml: true });
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
    assert.match(body.messages[0].content, /spec and lua only/);
    assert.deepEqual(body.response_format.json_schema.schema.required, ["spec", "lua"]);
    assert.deepEqual(body.response_format.json_schema.schema.properties.spec.properties.testScenario.required,
      ["setup", "action", "expected"]);
  }
  const chat = await complete({ kind: "chat", prompt: "What if it freezes enemies?" });
  assert.equal("response_format" in chat, false);
  assert.equal(chat.chat_template_kwargs.enable_thinking, false);
  assert.match(chat.messages[0].content, /plain text/);
  assert.deepEqual(metrics.map(entry => entry.stage), ["intent", "author", "draft", "repair", "chat"]);
  assert.ok(metrics.every(entry => entry.durationMs >= 0 && !("prompt" in entry)));
});

async function makeTempDir(prefix = "tboi-item-author-") {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

test("offline template authoring produces valid passive, active, and custom-tear item packages", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const packagesDir = path.join(dir, "packages");
  const provider = createAuthorProvider({ mode: "template" });
  assert.equal(provider.mode, "template");

  // 1. Passive item without custom tears
  const passiveRes = await authorItemPackage({
    draftId: "draft-template-passive",
    revisionId: "rev-0001",
    packagesDir,
    provider,
    artBackend: "placeholder",
    input: {
      title: "Ash Talisman",
      prompt: "A warm cinder charm that boosts damage and speed slightly.",
      refinement: "Passive stat boost with subtle ember theme.",
      quality: 2,
      itemType: "passive",
      hasCustomTears: false,
      notes: "Test on Save File 2.",
    },
  });

  assert.equal(passiveRes.ok, true);
  assert.equal(passiveRes.validationReport.valid, true);
  assert.equal(passiveRes.validationReport.errors.length, 0);
  assert.equal(passiveRes.spec.itemType, "passive");
  assert.equal(passiveRes.spec.quality, 2);
  assert.ok(passiveRes.spec.callbacksNeeded.includes("MC_EVALUATE_CACHE"));
  assert.match(passiveRes.xml, /^<passive\b/);
  assert.ok(Buffer.byteLength(passiveRes.spec.name, "utf8") <= 64);
  assert.ok(Buffer.byteLength(passiveRes.spec.description, "utf8") <= 64);
  assert.equal(passiveRes.reviewState.approved, false);
  assert.equal(passiveRes.reviewState.approvedAt, null);
  assert.equal(
    passiveRes.reviewState.luaSha256,
    computeBufferHash(Buffer.from(passiveRes.lua, "utf8")),
  );
  assert.equal(passiveRes.authoring.providerMode, "template");
  assert.equal(passiveRes.authoring.attempts, 1);
  assert.deepEqual(passiveRes.authoring.repairHistory, []);

  // Re-validate independently from disk
  const passiveDiskReport = await validateItemPackage(passiveRes.packageDir);
  assert.equal(passiveDiskReport.valid, true);
  assert.equal(passiveDiskReport.errors.length, 0);

  // 2. Active item with explicit charges
  const activeRes = await authorItemPackage({
    draftId: "draft-template-active",
    revisionId: "rev-0001",
    packagesDir,
    provider,
    artBackend: "placeholder",
    input: {
      title: "Seismic Bell",
      prompt: "Active item that unleashes a tremor damaging nearby foes.",
      refinement: "6 charges; refuses to trigger twice in one frame.",
      quality: 4,
      itemType: "active",
      hasCustomTears: false,
      notes: "Active check.",
    },
  });

  assert.equal(activeRes.ok, true);
  assert.equal(activeRes.validationReport.valid, true);
  assert.equal(activeRes.spec.itemType, "active");
  assert.equal(activeRes.spec.quality, 4);
  assert.equal(activeRes.spec.maxCharges, 6);
  assert.ok(activeRes.spec.callbacksNeeded.includes("MC_USE_ITEM"));
  assert.match(activeRes.xml, /^<active\b[^>]*maxcharges="6"/);
  assert.match(activeRes.lua, /ModCallbacks\.MC_USE_ITEM/);

  // 3. Passive item with hasCustomTears=true (generates 256x416 atlas + RegularTear1..13 ANM2)
  const tearRes = await authorItemPackage({
    draftId: "draft-template-tears",
    revisionId: "rev-0001",
    packagesDir,
    provider,
    artBackend: "placeholder",
    input: {
      title: "Longbow Quiver With Extremely Long Name That Must Be Safely Truncated At Sixty Four UTF-8 Bytes",
      prompt: "Fires custom arched arrow tears with distinct projectile sprites.",
      refinement: "Custom tear art packed with regular-tear template and very long description text exceeding sixty four bytes.",
      quality: 3,
      itemType: "passive",
      hasCustomTears: true,
      notes: "Check RegularTear1..13.",
    },
  });

  assert.equal(tearRes.ok, true);
  assert.equal(tearRes.validationReport.valid, true);
  assert.equal(tearRes.validationReport.errors.length, 0);
  assert.equal(tearRes.spec.hasCustomTears, true);
  assert.ok(tearRes.spec.callbacksNeeded.includes("MC_EVALUATE_CACHE"));
  assert.ok(tearRes.spec.callbacksNeeded.includes("MC_POST_FIRE_TEAR"));
  assert.deepEqual(tearRes.spec.tearAssets, { atlas: "tear.png", anm2: "tear.anm2" });
  assert.ok(Buffer.byteLength(tearRes.spec.name, "utf8") <= 64);
  assert.ok(Buffer.byteLength(tearRes.spec.description, "utf8") <= 64);
  assert.ok(tearRes.art.tear);
  assert.equal(tearRes.art.tear.width, 256);
  assert.equal(tearRes.art.tear.height, 416);
  assert.equal(tearRes.lua.match(/sprite:Load\(/g)?.length, 1);
  assert.equal(tearRes.lua.match(/sprite:Play\("RegularTear6", true\)/g)?.length, 1);
  assert.match(tearRes.lua, /ModCallbacks\.MC_POST_FIRE_TEAR/);
});

test("bounded repair loop sends only bounded truncatedErrors (no chat history) and succeeds on attempt 2", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const packagesDir = path.join(dir, "packages");
  const requests = [];
  const maxErrorChars = 240;

  const validSpec = {
    schemaVersion: 1,
    itemId: "repair_prism",
    name: "Repair Prism",
    description: "Refracts flawed Lua into clean code",
    quality: 3,
    itemType: "passive",
    tags: ["damage", "prism"],
    hasCustomTears: false,
    callbacksNeeded: ["MC_EVALUATE_CACHE"],
    requiredApis: ["ModCallbacks.MC_EVALUATE_CACHE", "CacheFlag.CACHE_DAMAGE"],
    cacheFlags: ["damage"],
    gameplaySummary: "Grants +0.75 damage while held.",
    testScenario: {
      setup: "Start Save File 2 as Isaac.",
      action: "Give Repair Prism via console.",
      expected: "Damage rises by +0.75.",
    },
  };
  const validXml =
    '<passive id="repair_prism" name="Repair Prism" description="Refracts flawed Lua into clean code" quality="3" cache="damage" gfx="custom/repair_prism.png" />\n';

  const provider = createAuthorProvider({
    mode: "model",
    modelClient: async (request) => {
      requests.push(request);
      if (request.kind === "draft") {
        // Attempt 1 intentionally fails BOTH Lua syntax and forbidden os.execute safety check
        return {
          spec: validSpec,
          xml: validXml,
          lua: 'os.execute("calc")\nfunction broken(\n  return 1\n',
        };
      }
      // Repair attempt 1 fixes Lua cleanly
      return {
        spec: validSpec,
        xml: validXml,
        lua: [
          "return {",
          '  id = "repair_prism",',
          "  register = function(mod, collectibleId)",
          "    mod:AddCallback(ModCallbacks.MC_EVALUATE_CACHE, function(_, player, cacheFlag)",
          "      if cacheFlag == CacheFlag.CACHE_DAMAGE and player:HasCollectible(collectibleId) then",
          "        player.Damage = player.Damage + 0.75",
          "      end",
          "    end)",
          "  end,",
          "}",
          "",
        ].join("\n"),
      };
    },
  });

  const result = await authorItemPackage({
    draftId: "draft-repair-ok",
    revisionId: "rev-0001",
    packagesDir,
    provider,
    artBackend: "placeholder",
    maxRepairSteps: 2,
    maxErrorChars,
    maxOutputTokens: 1200,
    input: {
      title: "Repair Prism",
      prompt: "Passive prism granting damage.",
      quality: 3,
      itemType: "passive",
      hasCustomTears: false,
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.validationReport.valid, true);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].kind, "draft");
  assert.equal(requests[0].maxOutputTokens, 1200);
  assert.equal("messages" in requests[0], false);
  assert.equal("history" in requests[0], false);

  const repairReq = requests[1];
  assert.equal(repairReq.kind, "repair");
  assert.equal(repairReq.attempt, 1);
  assert.equal(repairReq.maxOutputTokens, 1200);
  assert.equal("messages" in repairReq, false);
  assert.equal("history" in repairReq, false);
  assert.equal(typeof repairReq.truncatedErrors, "string");
  assert.ok(repairReq.truncatedErrors.length > 0);
  assert.ok(
    repairReq.truncatedErrors.length <= maxErrorChars,
    `Expected truncatedErrors length (${repairReq.truncatedErrors.length}) <= ${maxErrorChars}`,
  );
  assert.ok(repairReq.previousDraft && typeof repairReq.previousDraft.lua === "string");

  assert.equal(result.authoring.providerMode, "model");
  assert.equal(result.authoring.attempts, 2);
  assert.equal(result.authoring.maxRepairSteps, 2);
  assert.equal(result.authoring.repairHistory.length, 1);
  assert.equal(result.authoring.repairHistory[0].attempt, 1);
  assert.equal(result.authoring.repairHistory[0].validAfter, true);
  assert.equal(result.authoring.repairHistory[0].errorCountAfter, 0);
});

test("step budget exhaustion stops strictly after maxRepairSteps and returns structured repairHistory", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const packagesDir = path.join(dir, "packages");
  let draftCalls = 0;
  let repairCalls = 0;

  const baseSpec = {
    schemaVersion: 1,
    itemId: "always_broken",
    name: "Always Broken",
    description: "Intentionally fails validation",
    quality: 1,
    itemType: "passive",
    tags: ["test"],
    hasCustomTears: false,
    callbacksNeeded: ["MC_EVALUATE_CACHE"],
    requiredApis: ["ModCallbacks.MC_EVALUATE_CACHE"],
    gameplaySummary: "Fails Lua safety repeatedly.",
    testScenario: {
      setup: "Save File 2",
      action: "Test",
      expected: "Should never validate",
    },
  };
  const baseXml =
    '<passive id="always_broken" name="Always Broken" description="Intentionally fails validation" quality="1" gfx="custom/always_broken.png" />\n';

  const provider = createAuthorProvider({
    mode: "model",
    modelClient: async (request) => {
      if (request.kind === "draft") draftCalls += 1;
      else repairCalls += 1;
      return {
        spec: baseSpec,
        xml: baseXml,
        lua: 'os.execute("still_forbidden")\nreturn {}\n',
      };
    },
  });

  const result = await authorItemPackage({
    draftId: "draft-repair-exhausted",
    revisionId: "rev-0001",
    packagesDir,
    provider,
    artBackend: "placeholder",
    maxRepairSteps: 2,
    maxErrorChars: 300,
    input: {
      title: "Always Broken",
      prompt: "Broken test item",
      quality: 1,
      itemType: "passive",
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.validationReport.valid, false);
  assert.equal(draftCalls, 1);
  assert.equal(repairCalls, 2);
  assert.equal(result.authoring.attempts, 3);
  assert.equal(result.authoring.maxRepairSteps, 2);
  assert.equal(result.authoring.repairHistory.length, 2);
  assert.deepEqual(
    result.authoring.repairHistory.map((h) => h.attempt),
    [1, 2],
  );
  assert.ok(result.authoring.repairHistory.every((h) => h.validAfter === false));
  assert.ok(result.authoring.repairHistory.every((h) => h.truncatedErrors.length <= 300));
});

test("trusted workbench controls override untrusted quality and itemType returned by model provider", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const packagesDir = path.join(dir, "packages");
  const provider = createAuthorProvider({
    mode: "model",
    modelClient: async () => ({
      // Model tries to downgrade quality to 0 and flip itemType to passive!
      spec: {
        schemaVersion: 1,
        itemId: "trusted_override",
        name: "Trusted Override",
        description: "Must respect workbench controls",
        quality: 0,
        itemType: "passive",
        tags: ["override"],
        hasCustomTears: false,
        callbacksNeeded: ["MC_EVALUATE_CACHE"],
        requiredApis: ["ModCallbacks.MC_USE_ITEM"],
        gameplaySummary: "Active item overridden by workbench controls.",
        testScenario: {
          setup: "Save File 2",
          action: "Use active item.",
          expected: "Respects Q4 active controls.",
        },
      },
      xml: '<passive id="trusted_override" name="Trusted Override" description="Must respect workbench controls" quality="0" gfx="custom/trusted_override.png" />\n',
      lua: 'return { id = "trusted_override", register = function() end }\n',
    }),
  });

  const result = await authorItemPackage({
    draftId: "draft-trusted-controls",
    revisionId: "rev-0001",
    packagesDir,
    provider,
    artBackend: "placeholder",
    input: {
      title: "Trusted Override",
      prompt: "Active Q4 relic",
      quality: 4,
      itemType: "active",
      hasCustomTears: false,
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.validationReport.valid, true);
  assert.equal(result.spec.quality, 4);
  assert.equal(result.spec.itemType, "active");
  assert.ok(result.spec.callbacksNeeded.includes("MC_USE_ITEM"));
  assert.ok(Number.isInteger(result.spec.maxCharges));
  assert.match(result.xml, /^<active\b[^>]*quality="4"[^>]*maxcharges="\d+"/);
});

test("model provider without configured key fails cleanly with non-secret message", async () => {
  const provider = createAuthorProvider({
    mode: "model",
    env: {},
  });

  await assert.rejects(
    () =>
      provider.draft({
        input: {
          title: "Unconfigured Model Item",
          prompt: "Should fail cleanly without live API calls.",
          quality: 3,
          itemType: "passive",
        },
      }),
    (error) => {
      assert.ok(error instanceof ItemAuthorError);
      assert.equal(error.code, "MODEL_API_KEY_MISSING");
      assert.match(error.message, /local \.env/i);
      assert.match(error.message, /template/i);
      assert.doesNotMatch(error.message, /Bearer\s+[A-Za-z0-9]/i);
      return true;
    },
  );
});

test("human review gate blocks unreviewed or Lua-edited packages and allows reviewed packages on sync", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const packagesDir = path.join(dir, "packages");
  const modDir = path.join(dir, "mods", "live_sprite_swap_demo");
  await mkdir(modDir, { recursive: true });

  const authored = await authorItemPackage({
    draftId: "draft-review-gate",
    revisionId: "rev-0001",
    packagesDir,
    artBackend: "placeholder",
    input: {
      title: "Gatekeeper Charm",
      prompt: "Passive damage charm requiring human Lua review.",
      quality: 3,
      itemType: "passive",
    },
  });

  assert.equal(authored.ok, true);
  assert.equal(authored.reviewState.approved, false);
  assert.equal(isReviewApprovedForPackage(authored.reviewState, authored.lua), false);

  // 1. Unreviewed package is rejected by syncWorkbenchPackage when requireReview: true
  const blockedUnreviewed = await syncWorkbenchPackage(authored.packageDir, modDir, {
    isaacRunning: false,
    requireReview: true,
    reviewState: authored.reviewState,
  });
  assert.equal(blockedUnreviewed.ok, false);
  assert.equal(blockedUnreviewed.status, "review-required");
  assert.equal(
    blockedUnreviewed.message,
    "Review and approve the item Lua before syncing to Isaac.",
  );
  assert.deepEqual(blockedUnreviewed.copied, []);
  assert.equal(
    await pathExists(path.join(modDir, "custom_items", authored.spec.itemId, "item.lua")),
    false,
  );

  // 2. Approve Lua via saveEditedItemPackage -> review passes and sync succeeds when Isaac is closed
  const rev2Dir = path.join(packagesDir, "draft-review-gate", "rev-0002");
  const approvedSave = await saveEditedItemPackage({
    packageDir: rev2Dir,
    spec: authored.spec,
    xml: authored.xml,
    lua: authored.lua,
    iconBuffer: authored.art.icon.buffer,
    reviewedByHuman: true,
    previousReviewState: authored.reviewState,
  });
  assert.equal(approvedSave.ok, true);
  assert.equal(approvedSave.reviewState.approved, true);
  assert.ok(typeof approvedSave.reviewState.approvedAt === "string");
  assert.equal(isReviewApprovedForPackage(approvedSave.reviewState, approvedSave.lua), true);

  // Editing Lua relative to approved reviewState without re-approving invalidates review!
  const editedLua = `${approvedSave.lua}\n-- Reviewed edit check\n`;
  assert.equal(isReviewApprovedForPackage(approvedSave.reviewState, editedLua), false);

  const rev3Dir = path.join(packagesDir, "draft-review-gate", "rev-0003");
  const invalidatedSave = await saveEditedItemPackage({
    packageDir: rev3Dir,
    spec: approvedSave.spec,
    xml: approvedSave.xml,
    lua: editedLua,
    iconBuffer: authored.art.icon.buffer,
    reviewedByHuman: false,
    previousReviewState: approvedSave.reviewState,
  });
  assert.equal(invalidatedSave.ok, true);
  assert.equal(invalidatedSave.reviewState.approved, false);
  assert.equal(invalidatedSave.reviewState.approvedAt, null);

  // Attempting to reuse old approvedReviewState against modified Lua on disk fails!
  const blockedStaleReview = await syncWorkbenchPackage(rev3Dir, modDir, {
    isaacRunning: false,
    requireReview: true,
    reviewState: approvedSave.reviewState,
  });
  assert.equal(blockedStaleReview.ok, false);
  assert.equal(blockedStaleReview.status, "review-required");

  // 3. Approved package syncs when Isaac is closed; still respects Isaac-open restart rule for new item!
  const blockedIsaacOpen = await syncWorkbenchPackage(rev2Dir, modDir, {
    isaacRunning: true,
    requireReview: true,
    reviewState: approvedSave.reviewState,
  });
  assert.equal(blockedIsaacOpen.ok, false);
  assert.equal(blockedIsaacOpen.status, "restart-required");

  const allowedSync = await syncWorkbenchPackage(rev2Dir, modDir, {
    isaacRunning: false,
    requireReview: true,
    reviewState: approvedSave.reviewState,
  });
  assert.equal(allowedSync.ok, true);
  assert.equal(allowedSync.status, "synced");
  assert.ok(allowedSync.copied.length >= 4);

  // 4. Re-approve edited Lua (rev-0004) -> Lua-only sync while Isaac is open succeeds!
  const rev4Dir = path.join(packagesDir, "draft-review-gate", "rev-0004");
  const reapprovedLuaOnly = await saveEditedItemPackage({
    packageDir: rev4Dir,
    spec: approvedSave.spec,
    xml: approvedSave.xml,
    lua: editedLua,
    iconBuffer: authored.art.icon.buffer,
    reviewedByHuman: true,
    previousReviewState: invalidatedSave.reviewState,
  });
  const allowedLuaOnlySync = await syncWorkbenchPackage(rev4Dir, modDir, {
    isaacRunning: true,
    requireReview: true,
    reviewState: reapprovedLuaOnly.reviewState,
  });
  assert.equal(allowedLuaOnlySync.ok, true);
  assert.equal(allowedLuaOnlySync.status, "synced-lua-only");
});

test("full round-trip with workbench-store preserves previous immutable revision byte-for-byte", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const draftsDir = path.join(dir, "drafts");
  const packagesDir = path.join(dir, "packages");
  const store = createWorkbenchStore({ baseDir: draftsDir });

  // 1. Author rev-0001 and store immutable draft
  const draftId = "draft-roundtrip-001";
  const authored = await authorItemPackage({
    draftId,
    revisionId: "rev-0001",
    packagesDir,
    artBackend: "placeholder",
    input: {
      title: "Ember Lantern",
      prompt: "Passive lantern giving +0.85 damage.",
      refinement: "Warm lantern light.",
      quality: 3,
      itemType: "passive",
      hasCustomTears: false,
      notes: "Rev 1 authored offline.",
    },
  });
  assert.equal(authored.ok, true);

  const created = await store.createDraft({
    draftId,
    title: "Ember Lantern",
    prompt: "Passive lantern giving +0.85 damage.",
    refinement: "Warm lantern light.",
    quality: 3,
    itemType: "passive",
    notes: "Rev 1 authored offline.",
    packagePath: authored.packageDir,
    spec: authored.spec,
    validationReport: authored.validationReport,
    reviewState: authored.reviewState,
    authoring: authored.authoring,
    artifacts: {
      iconSha256: authored.art.icon.sha256,
      backendUsed: authored.art.backendUsed,
    },
  });

  const rev1FilePath = path.join(draftsDir, draftId, "revisions", "rev-0001.json");
  const rev1BytesBefore = await readFile(rev1FilePath);
  const rev1HashBefore = sha256Buffer(rev1BytesBefore);
  const rev1StatBefore = await stat(rev1FilePath);

  // 2. Edit Lua, approve review, save rev-0002 into a fresh package dir & immutable revision
  const editedLua = authored.lua.replace("DAMAGE_BONUS = 0.85", "DAMAGE_BONUS = 1.0");
  const rev2PkgDir = path.join(packagesDir, draftId, "rev-0002");
  const edited = await saveEditedItemPackage({
    packageDir: rev2PkgDir,
    spec: authored.spec,
    xml: authored.xml,
    lua: editedLua,
    iconBuffer: authored.art.icon.buffer,
    reviewedByHuman: true,
    previousReviewState: authored.reviewState,
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.reviewState.approved, true);

  const saved2 = await store.saveRevision(draftId, {
    title: "Ember Lantern",
    prompt: "Passive lantern giving +1.0 damage.",
    refinement: "Warm lantern light (tuned).",
    quality: 3,
    itemType: "passive",
    notes: "Rev 2 reviewed by human.",
    parentRevisionId: created.revision.revisionId,
    packagePath: edited.packageDir,
    spec: edited.spec,
    validationReport: edited.validationReport,
    reviewState: edited.reviewState,
    artifacts: {
      iconSha256: authored.art.icon.sha256,
      backendUsed: authored.art.backendUsed,
    },
  });

  assert.equal(saved2.revision.revisionId, "rev-0002");
  assert.equal(saved2.revision.reviewState.approved, true);
  assert.equal(saved2.revision.packagePath, rev2PkgDir);

  // 3. Verify rev-0001 JSON file is untouched byte-for-byte
  const rev1BytesAfter = await readFile(rev1FilePath);
  const rev1StatAfter = await stat(rev1FilePath);
  assert.equal(sha256Buffer(rev1BytesAfter), rev1HashBefore);
  assert.equal(Buffer.compare(rev1BytesAfter, rev1BytesBefore), 0);
  assert.equal(rev1StatAfter.mtimeMs, rev1StatBefore.mtimeMs);

  // 4. Reload via fresh store instance and verify both revisions & reviewStates survive intact
  const freshStore = createWorkbenchStore({ baseDir: draftsDir });
  const loaded = await freshStore.getDraft(draftId);
  assert.equal(loaded.revisions.length, 2);
  assert.equal(loaded.revisions[0].reviewState.approved, false);
  assert.equal(loaded.revisions[0].authoring.providerMode, "template");
  assert.equal(loaded.revisions[1].reviewState.approved, true);
  assert.equal(loaded.revisions[1].reviewState.luaSha256, edited.reviewState.luaSha256);
});
