import assert from "node:assert/strict";
import test from "node:test";
import { planStoryboard, stagePrompt } from "./storyboard.mjs";
import { inferItemIntent } from "./item-intent.mjs";
import { buildAssetNotes } from "./asset-notes.mjs";
import { assertCustomEffect } from "./item-custom-effect.mjs";
import { ENGINE_SURFACE } from "./engine-surface.mjs";

const intent = {
  name: "Fuse", description: "Green bomb", quality: 2, charges: 5, itemType: "active",
  effect: "custom", fidelity: "exact", gap: "", delivered: "Launch an explosive tear.",
  gameplaySummary: "A green bomb explodes and leaves a pool of green creep.",
  artDirection: "#66cc44 burning bomb", hasCustomTears: true,
  artNeeds: ["icon", "placed_object", "effect", "tear"],
  composition: {
    triggers: ["use"], callbacks: ["MC_USE_ITEM"], apis: ["Isaac.Spawn"],
    actions: ["launch"], assets: ["icon", "tear", "effect", "placed_object"],
  },
};

test("legacy bomb plan separates subjects, preserves palette and dries the pool last", () => {
  const stages = planStoryboard(intent);
  assert.deepEqual(stages.map(s => [s.motion, s.clip]), [
    ["fuse", "RegularTear6"], ["blast", "Play"], ["puddle", "Idle"], ["puddle", "Arm"],
  ]);
  assert.deepEqual(planStoryboard(intent, stages), stages);
  for (const stage of stages.slice(1)) {
    const prompt = stagePrompt(intent, stage);
    assert.doesNotMatch(prompt, /bomb|fuse/i);
    assert.match(prompt, /#66cc44/);
  }
  const notes = buildAssetNotes("fuse", [{ assetClass: "placed_object", motion: "puddle" }]);
  assert.match(notes, /24 ticks remain/);
  assert.doesNotMatch(notes, /armed/);
});

test("model storyboard survives edits without duplicating derived clips", async () => {
  const storyboard = planStoryboard(intent).slice(0, 3).map(({ clip, ...s }) => s);
  const original = await inferItemIntent({ message: "Launch a bomb", modelClient: () => ({ ...intent, storyboard }) });
  const revision = await inferItemIntent({ message: "Change the explosion to a splash", previous: original,
    modelClient({ input }) {
      assert.deepEqual(input.previous.storyboard, storyboard);
      return { ...intent, storyboard: storyboard.map(s => s.asset === "effect"
        ? { ...s, motion: "splash", description: "Liquid droplets" } : s) };
    } });
  assert.deepEqual(revision.storyboard.map(s => s.motion), ["fuse", "splash", "puddle", "puddle"]);
});

test("reject missing, mismatched, reordered or extra stages before art generation", () => {
  const [a, b, c] = planStoryboard(intent);
  for (const invalid of [[a, b], [a, a, c], [b, a, c], [a, c, b], [a, b, c, b],
    [a, { ...b, motion: "fuse" }, c], [a, { ...b, end: "" }, c], [a, null, c]]) {
    assert.throws(() => planStoryboard(intent, invalid), { code: "INVALID_ITEM_INTENT" });
  }
});

test("puddle Lua must contain a drying transition and cleanup in reachable code", () => {
  const check = (transition, cleanup) => assertCustomEffect({
    surface: ENGINE_SURFACE,
    spec: { itemId: "pool", requiredApis: ["Isaac.Spawn"], effectAssets: [{ id: "placed_object" }] },
    intent: { ...intent, hasCustomTears: false, storyboard: [{ motion: "puddle" }],
      composition: { ...intent.composition, assets: ["placed_object"] } },
    source: `local Item = { id = "pool" }
      function Item.register(mod, collectibleId)
        mod:AddCallback(ModCallbacks.MC_USE_ITEM, function(_, id, rng, player)
          local pool = Isaac.Spawn(EntityType.ENTITY_EFFECT, EffectVariant.PLAYER_CREEP_GREEN, 0, player.Position, Vector.Zero, player):ToEffect()
          local sprite = pool:GetSprite()
          sprite:Load("gfx/effects/custom/pool/placed_object.anm2", true)
          sprite:Play("Idle", true)
          pool:SetRadii(1, 2)
          ${cleanup}
        end)
        mod:AddCallback(ModCallbacks.MC_POST_EFFECT_UPDATE, function(_, pool)
          if pool.FrameCount == 276 then
            local sprite = pool:GetSprite()
            ${transition}
          end
        end)
      end
      return Item`,
  });
  const play = 'sprite:Play("Arm", true)';
  assert.throws(() => check("-- " + play, "pool:SetTimeout(300)"), /play Arm/);
  assert.throws(() => check(play, ""), /expire the pool/);
  check(play, "pool:SetTimeout(300)");
});
