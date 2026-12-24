import test from "node:test";
import assert from "node:assert/strict";
import { ENGINE_SURFACE, engineBrief, validateComposition } from "./engine-surface.mjs";

const composition = {
  triggers: ["after the third orbit"],
  callbacks: ["MC_USE_ITEM", "MC_POST_PROJECTILE_UPDATE"],
  apis: ["Isaac.Spawn", "Entity:ToProjectile", "EntityProjectile:Deflect", "Vector"],
  actions: ["bend the nearest projectile toward its source"],
  assets: ["icon", "projectile"],
};

test("normalizes a copy and keeps custom triggers and actions", () => {
  const input = { ...composition, extra: true, assets: [" icon ", "projectile", "icon"] };
  assert.deepEqual(validateComposition(input), composition);
  assert.equal(input.assets.length, 3);
});

test("requires bounded nonempty arrays of bounded nonblank strings", () => {
  for (const input of [undefined, null, [], "item", {}]) {
    assert.throws(() => validateComposition(input), /composition/);
  }
  for (const field of Object.keys(composition)) {
    const entry = composition[field][0];
    for (const value of [undefined, entry, [], [" "], [42], [null], [{}], Array(2),
      ["a".repeat(241)], Array(100).fill(entry)]) {
      assert.throws(() => validateComposition({ ...composition, [field]: value }), new RegExp(field));
    }
  }
});

test("rejects invented, misqualified and out-of-scope names", () => {
  for (const [field, names] of Object.entries({
    callbacks: ["MC_INVENT", "ModCallbacks.MC_USE_ITEM", "MC_POST_SAVESLOT_LOAD"],
    apis: ["Isaac.Invent", "EntityPlayer:CanFly", "Entity.AddPoison", "Room:DestroyGrid",
      "Isaac.ExecuteCommand", "Mod:SaveData", "NebiusBridge.Poll", "os.execute", "EntityType.ENTITY_TEAR"],
    assets: ["sprite", "../icon"],
  })) {
    for (const name of names) {
      assert.throws(() => validateComposition({ ...composition, [field]: [name] }), new RegExp(field));
    }
  }
});

test("surface has unique immutable entries and supports mechanics across engine systems", () => {
  for (const names of Object.values(ENGINE_SURFACE)) {
    assert.equal(new Set(names).size, names.length);
    assert.ok(Object.isFrozen(names));
  }
  const input = {
    ...composition,
    callbacks: ["MC_EVALUATE_CACHE", "MC_FAMILIAR_UPDATE", "MC_POST_NEW_ROOM", "MC_POST_GRID_ENTITY_DOOR_UPDATE"],
    apis: ["Game", "EntityRef", "EntityPlayer:AddHearts", "Entity:AddPoison", "Entity:TakeDamage",
      "EntityPlayer.CanFly", "Sprite:Load", "Sprite:Play", "EntityFamiliar:FollowParent", "EntityPickup:Morph",
      "EntityNPC:GetPlayerTarget", "Room:GetDoor", "GridEntityDoor:IsOpen", "EntityTear:AddTearFlags"],
    assets: ["icon", "tear", "projectile", "placed_object", "effect"],
  };
  assert.deepEqual(validateComposition(input), input);
  for (const name of ["EntityType.ENTITY_TEAR", "CacheFlag.CACHE_FLYING"]) {
    assert.ok(ENGINE_SURFACE.constants.includes(name));
  }
});

test("author brief lists selected callbacks and APIs and validates before formatting", () => {
  const brief = engineBrief(composition);
  for (const name of [...composition.callbacks, ...composition.apis]) assert.ok(brief.includes(name));
  assert.ok(brief.includes("ProjectileFlags.CANT_HIT_PLAYER"));
  assert.ok(!brief.includes("CacheFlag.CACHE_FLYING"));
  assert.ok(engineBrief({ ...composition, callbacks: ["MC_EVALUATE_CACHE"] }).includes("CacheFlag.CACHE_FLYING"));
  assert.doesNotMatch(brief, /MC_EVALUATE_CACHE|EntityPlayer:AddCoins/);
  assert.throws(() => engineBrief({ ...composition, apis: ["Isaac.Invent"] }), /Isaac.Invent/);
});
