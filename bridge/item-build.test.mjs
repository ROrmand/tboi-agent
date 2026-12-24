import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildChatPackage } from "./item-build.mjs";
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

test("custom tears use the packaged atlas and animation", async (t) => {
  const options = await fixture(t, {
    itemType: "passive", effect: "stat_up", gameplaySummary: "Damage up.",
    charges: 0, hasCustomTears: true, artNeeds: ["pedestal", "tear"],
  });
  const result = await buildChatPackage(options);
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
  await assert.rejects(buildChatPackage(options), { code: "VALIDATION_FAILED" });
  assert.equal(calls, 3);
});
