import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildChatPackage } from "./item-build.mjs";
import { assertItemEffect } from "./item-effect.mjs";
import { createAuthorProvider } from "./item-author.mjs";
import { readItemPackage } from "./item-package.mjs";

async function fixture(t, overrides = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "chat-build-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const intent = {
    name: "Echo", description: "One more pulse", gameplaySummary: "Damage nearby enemies on use.",
    quality: 4, itemType: "active", hasCustomTears: false, charges: 2,
    effect: "damage_pulse", artNeeds: ["icon"], ...overrides,
  };
  const draft = await createAuthorProvider().draft({
    input: { ...intent, title: intent.name, prompt: intent.gameplaySummary },
  });
  return {
    packageDir: path.join(root, "stage"), itemId: "echo", intent,
    message: "Make the pulse weaker at the outer edge.",
    modelClient: async () => draft, artBackend: "placeholder",
  };
}

test("chat uses model authoring and keeps inferred controls and specifics through repair", async (t) => {
  const options = await fixture(t);
  const draft = await options.modelClient();
  Object.assign(draft.spec, {
    name: "Wrong", description: "Wrong", quality: 0, maxCharges: 9,
    itemId: "wrong_id", hasCustomTears: true, gameplaySummary: "Wrong",
  });
  const stages = [];
  const result = await buildChatPackage({
    ...options,
    onProgress: (stage) => stages.push(stage),
    modelClient: { complete(request) {
      assert.ok(request.prompt.includes(options.message));
      assert.ok(request.prompt.includes(options.intent.gameplaySummary));
      return request.kind === "draft" ? { ...draft, lua: "function broken(" } : draft;
    } },
  });
  assert.deepEqual(stages, [
    "author", "art", "Generating item icon", "validate",
    "Repairing Lua and item data · attempt 1 of 2",
    "Rechecking the repaired package",
  ]);
  assert.equal(result.authoring.providerMode, "model");
  assert.equal(result.authoring.attempts, 2);
  assert.equal(result.validationReport.valid, true);
  assert.equal(result.reviewState.approved, false);
  const { spec, xml } = await readItemPackage(result.packageDir);
  for (const key of ["name", "description", "quality", "itemType", "hasCustomTears", "gameplaySummary"]) {
    assert.equal(spec[key], options.intent[key]);
  }
  assert.equal(spec.itemId, options.itemId);
  assert.equal(spec.maxCharges, 2);
  assert.match(xml, /maxcharges="2"/);
  assert.match(xml, /gfx="custom\/echo.png"/);
  await assert.rejects(buildChatPackage(options), { code: "STAGE_NOT_EMPTY" });
  const next = await buildChatPackage({ ...options, packageDir: options.packageDir + "-next" });
  assert.equal(next.draftId, result.draftId);
  assert.match(next.revisionId, /^rev-\d{4,}$/);
  assert.notEqual(next.revisionId, result.revisionId);
});

const potion = {
  effect: "custom", fidelity: "exact", wish: "A potion that trades a key for two bombs.",
  delivered: "Spend one key to gain two bombs.", gameplaySummary: "Trade a key for two bombs.",
  name: "Locksmith's Potion", description: "Explosive exchange",
  composition: {
    triggers: ["use"], callbacks: ["MC_USE_ITEM"],
    apis: ["EntityPlayer:GetNumKeys", "EntityPlayer:AddKeys", "EntityPlayer:AddBombs"],
    actions: ["consume key", "give bombs"], assets: [],
  },
};

test("custom potion keeps model Lua without imposing a pulse or stat bonus", async (t) => {
  const options = await fixture(t, potion);
  const draft = await options.modelClient();
  draft.spec.requiredApis = potion.composition.apis;
  draft.spec.tearAssets = { atlas: "../bad.png" };
  draft.spec.effectAssets = [{ id: "fake", atlas: "../bad.png" }];
  draft.lua = `local Item = { id = "echo" }
function Item.register(mod, collectibleId)
  mod:AddCallback(ModCallbacks.MC_USE_ITEM, function(_, usedId, rng, player)
    if usedId ~= collectibleId or player:GetNumKeys() < 1 then return false end
    player:AddKeys(-1)
    player:AddBombs(2)
    return true
  end, collectibleId)
end
return Item`;
  const result = await buildChatPackage({
    ...options, message: potion.wish,
    modelClient(request) {
      assert.ok(request.prompt.includes(potion.delivered));
      assert.doesNotMatch(request.prompt, /FindInRadius|MC_EVALUATE_CACHE/);
      return draft;
    },
  });
  assert.equal(result.lua, draft.lua);
  assert.deepEqual(result.spec.requiredApis, potion.composition.apis);
  assert.equal(result.spec.tearAssets, undefined);
  assert.equal(result.spec.effectAssets, undefined);
});

test("planted charge shares the repair budget and packed art across validation and composition errors", async (t) => {
  const options = await fixture(t, {
    ...potion, fidelity: "lookalike", wish: "Plant a remote charge.",
    delivered: "Plant a timed bomb.", gap: "Timer replaces the remote trigger.",
    name: "Charge", description: "Light the fuse", gameplaySummary: "Drop a timed bomb.",
    artNeeds: ["icon", "placed_object"],
    composition: { ...potion.composition, apis: ["Isaac.Spawn"], actions: ["plant bomb"], assets: ["placed_object"] },
  });
  const draft = await options.modelClient();
  draft.spec.requiredApis = ["Isaac.Spawn"];
  draft.spec.effectAssets = [{ id: "placed_object", atlas: "../fake.png" }];
  const lua = `local Item = { id = "echo" }
function Item.register(mod, collectibleId)
  mod:AddCallback(ModCallbacks.MC_USE_ITEM, function(_, usedId, rng, player)
    if usedId ~= collectibleId then return end
    local bomb = Isaac.Spawn(EntityType.ENTITY_BOMB, 0, 0, player.Position, Vector.Zero, player)
    local sprite = bomb:GetSprite()
    sprite:Load("gfx/effects/custom/echo/placed_object.anm2", true)
    sprite:Play("Idle", true)
    return true
  end, collectibleId)
end
return Item`;
  const stages = [];
  let checks = 0;
  const result = await buildChatPackage({
    ...options, message: options.intent.wish, engineNotes: "Guidance ".repeat(550) + "End of engine notes",
    onProgress: stage => stages.push(stage),
    modelClient(request) {
      assert.ok(request.prompt.includes("End of engine notes"));
      assert.ok(request.prompt.includes("gfx/effects/custom/echo/placed_object.anm2"));
      assert.ok(request.prompt.includes(options.intent.gap));
      if (request.kind === "draft") return { ...draft, lua: "function broken(" };
      if (request.attempt === 1) return { ...draft, lua: lua.replace('sprite:Play("Idle", true)', "") };
      assert.match(request.truncatedErrors, /Play Idle on placement/);
      return { ...draft, lua };
    },
    async checkComposition({ packageDir, intent }) {
      checks++;
      assert.equal(packageDir, options.packageDir);
      const { storyboard, ...original } = intent;
      assert.deepEqual(original, options.intent);
      assert.equal(storyboard[0].motion, "fuse");
      const packed = await readItemPackage(packageDir);
      assert.equal(packed.spec.effectAssets[0].atlas, "effects/placed_object.png");
      if (!packed.lua.includes('sprite:Play("Idle"')) throw new Error("Play Idle on placement");
    },
  });
  assert.equal(checks, 2);
  assert.equal(result.authoring.attempts, 3);
  assert.equal(result.lua, lua);
  assert.equal(stages.filter(stage => stage === "Generating item icon").length, 1);
  assert.equal(stages.filter(stage => stage === "Packing placed_object frames").length, 1);
  await assertItemEffect(options);
});

test("blocked and incomplete custom intents stop before authoring", async (t) => {
  const options = await fixture(t, potion);
  for (const change of [
    { fidelity: "blocked" }, { fidelity: "lookalike", gap: " " }, { delivered: "" },
    { composition: { ...potion.composition, actions: [42] } }, { composition: {} },
  ]) {
    await assert.rejects(buildChatPackage({
      ...options, intent: { ...options.intent, ...change }, modelClient: () => assert.fail(),
    }), { code: change.fidelity === "blocked" ? "UNSUPPORTED_EFFECT" : "INVALID_INPUT" });
  }
});

test("custom tears use the packaged atlas and animation", async (t) => {
  const options = await fixture(t, {
    itemType: "passive", effect: "stat_up", gameplaySummary: "Damage up.",
    charges: 0, hasCustomTears: true, artNeeds: ["pedestal", "tear"],
  });
  const draft = await options.modelClient();
  draft.spec.cacheFlags = ["CACHE_DAMAGE"];
  const result = await buildChatPackage(options);
  assert.match(result.xml, /cache="damage"/);
  assert.ok(result.art.tear.atlasBuffer.length);
  assert.ok(result.art.tear.anm2Xml);
  assert.equal(result.spec.maxCharges, undefined);
  assert.equal(result.validationReport.valid, true);
});

test("unsupported requests fail before authoring and invalid Lua exhausts bounded repairs", async (t) => {
  const options = await fixture(t);
  const draft = await options.modelClient();
  let calls = 0;
  options.modelClient = async () => {
    calls++;
    return { ...draft, lua: "function broken(" };
  };
  for (const [change, code] of [
    [{ effect: "unsupported" }, "UNSUPPORTED_EFFECT"],
    [{ artNeeds: ["icon", "planted_object"] }, "UNSUPPORTED_ART"],
    [{ charges: 13 }, "INVALID_INPUT"],
  ]) {
    await assert.rejects(buildChatPackage({ ...options, intent: { ...options.intent, ...change } }), { code });
  }
  assert.equal(calls, 0);
  let rejected;
  await assert.rejects(buildChatPackage({ ...options, onRejected: value => { rejected = value; } }), { code: "VALIDATION_FAILED" });
  assert.equal(calls, 3);
  const result = await buildChatPackage({ ...options, rejected, packageDir: options.packageDir + "-retry",
    modelClient(request) {
      assert.equal(request.kind, "repair");
      assert.equal(request.previousDraft.lua, "function broken(");
      assert.ok(request.truncatedErrors);
      return draft;
    } });
  assert.ok(result.ok);
});
