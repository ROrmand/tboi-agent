import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAuthorProvider } from "./item-author.mjs";
import { assertItemEffect } from "./item-effect.mjs";

async function fixture(t) {
  const packageDir = await mkdtemp(path.join(os.tmpdir(), "item-effect-"));
  t.after(() => rm(packageDir, { recursive: true, force: true }));
  return async (lua, effect, itemType = "passive") => {
    if (lua) await writeFile(path.join(packageDir, "item.lua"), lua);
    return assertItemEffect({ packageDir, intent: { effect, itemType } });
  };
}

async function template(itemType, title) {
  const input = { title, itemType, prompt: "Boost damage", quality: 2, hasCustomTears: true };
  return (await createAuthorProvider().draft({ input })).lua;
}

const mismatch = /could not verify/i;

test("real template mechanics pass only for their matching intent", async (t) => {
  const check = await fixture(t);
  const passive = await template("passive", "Arched Shot");
  const active = await template("active", "Planted Pulse");
  await check(passive, "stat_up");
  await check(active, "damage_pulse", "active");
  await assert.rejects(check(passive, "arched_shot"), mismatch);
  await assert.rejects(check(await template("passive", "Wall Spark"), "wall_spark"), mismatch);
  await assert.rejects(check(active, "planted_pulse", "active"), mismatch);
  await assert.rejects(check(active, "stat_up", "active"), mismatch);
  await assert.rejects(check(passive, "unsupported"), mismatch);
  await assert.rejects(check(passive, "unknown"), mismatch);
});

test("ignores comments, strings, unused functions and unrelated callbacks", async (t) => {
  const check = await fixture(t);
  const passive = await template("passive", "Example");
  const stat = "player.Damage = player.Damage + DAMAGE_BONUS";
  for (const replacement of [
    "-- " + stat, "--[==[" + stat + "]==]", "local text = [=[" + stat + "]=]",
    'local text = "abc\\" ' + stat + '"', "local text = '" + stat + "'",
    "local function unused() " + stat + " end", "player.Damage = player.Damage + 0",
  ]) {
    await assert.rejects(check(passive.replace(stat, replacement), "stat_up"), mismatch);
  }
  await assert.rejects(check(passive.replace("MC_EVALUATE_CACHE", "MC_POST_UPDATE"), "stat_up"), mismatch);
  const active = await template("active", "Example");
  await assert.rejects(check(active.replace("entity:TakeDamage", "-- entity:TakeDamage"), "damage_pulse", "active"), mismatch);
});

test("tear mechanics must run on a tear in the appropriate callback", async (t) => {
  const check = await fixture(t);
  const lua = await template("passive", "Example");
  const arc = "tear.FallingSpeed = -8; tear.FallingAcceleration = 0.5";
  await check(lua.replace("local sprite", arc + "; local sprite"), "arched_shot");
  const wall = "if tear:CollidesWithGrid() then player:FireTechLaser(tear.Position, 0, tear.Velocity) end";
  const spark = lua.replace("local sprite", wall + " local sprite");
  await assert.rejects(check(spark, "wall_spark"), mismatch);
  await check(spark.replace("MC_POST_FIRE_TEAR", "MC_POST_TEAR_UPDATE"), "wall_spark");
});

test("a planted pulse must count down and damage from the stored point", async (t) => {
  const check = await fixture(t);
  const active = await template("active", "Example");
  const pulse = active.slice(active.indexOf("local nearby"), active.indexOf("    return { Discharge"));
  const planted = active.replace("function Item.register", "local origin, fuse\nfunction Item.register")
    .replace(pulse, "").replace("local origin = player.Position", "origin = player.Position; fuse = 60")
    .replace("function Item.register(mod, collectibleId)", `function Item.register(mod, collectibleId)
      mod:AddCallback(ModCallbacks.MC_POST_UPDATE, function(_)
        if fuse then
          fuse = fuse - 1
          if fuse == 0 then
            local player = Isaac.GetPlayer(0)
            ${pulse}
            fuse = nil
          end
        end
      end)`);
  await check(planted, "planted_pulse", "active");
  await assert.rejects(check(planted.replace("fuse - 1", "fuse"), "planted_pulse", "active"), mismatch);
  await assert.rejects(check(planted.replace("Radius(origin", "Radius(player.Position"), "planted_pulse", "active"), mismatch);
});

test("missing Lua reports a safe error without the package path", async (t) => {
  const check = await fixture(t);
  await assert.rejects(check(null, "stat_up"), { message: "Cannot read item.lua to verify the item effect." });
});

const surface = {
  callbacks: ["MC_USE_ITEM", "MC_EVALUATE_CACHE"],
  apis: ["Isaac.Spawn", "Entity:ToProjectile", "Entity:GetSprite", "EntityPlayer:AddHearts",
    "Entity:AddPoison", "Entity:TakeDamage", "EntityPlayer.CanFly", "EntityPlayer:HasCollectible",
    "Sprite:Load", "Sprite:Play", "Game", "Vector", "EntityRef", "Room:DestroyGrid", "Mod:SaveData"],
  constants: ["EntityType.ENTITY_TEAR", "CacheFlag.CACHE_FLYING"],
};

const potion = `local Item = {}
local PATH = "gfx/effects/custom/potion/projectile.anm2"
local function poison(enemy, player)
  enemy:AddPoison(EntityRef(player), 60, 2)
end
function Item.register(mod, id)
  mod:AddCallback(ModCallbacks.MC_USE_ITEM, function(_, usedId, rng, player)
    if usedId ~= id then return end
    local shot = Isaac.Spawn(EntityType.ENTITY_TEAR, 0, 0, player.Position, Vector(1, 0), player)
    local sprite = shot:GetSprite()
    sprite:Load(PATH, true)
    sprite:Play("Idle", true)
    player:AddHearts(1)
    poison(shot, player)
  end, id)
end
return Item`;

const composition = {
  callbacks: ["MC_USE_ITEM"], triggers: ["use"], actions: ["heal", "poison"],
  apis: ["Isaac.Spawn", "EntityPlayer:AddHearts", "Entity:AddPoison"], assets: ["projectile"],
};

async function customFixture(t) {
  const packageDir = await mkdtemp(path.join(os.tmpdir(), "custom-effect-"));
  t.after(() => rm(packageDir, { recursive: true, force: true }));
  return async (lua, changes = {}, spec = {}) => {
    const intent = { effect: "custom", fidelity: "exact", composition, itemType: "active", ...changes };
    await writeFile(path.join(packageDir, "item.lua"), lua);
    await writeFile(path.join(packageDir, "spec.json"), JSON.stringify({
      itemId: "potion", requiredApis: ["ModCallbacks.MC_USE_ITEM", "Sprite:Load", "Sprite:Play"],
      effectAssets: [{ id: "projectile" }], ...spec,
    }));
    return assertItemEffect({ packageDir, intent, surface });
  };
}

test("custom potion checks reachable helper calls, declarations and fidelity", async (t) => {
  const check = await customFixture(t);
  await check(potion);
  await check(potion, { fidelity: "lookalike", gap: "Uses tears instead of bottles" });
  await assert.rejects(check(potion, { fidelity: "lookalike", gap: " " }), /gap/);
  await assert.rejects(check(potion, { composition: { ...composition, actions: [] } }), /actions/);
  await assert.rejects(check(potion, {}, { requiredApis: ["Entity:TakeDamage"] }), /TakeDamage/);
  await assert.rejects(check(potion.replace(/Isaac\.Spawn\(.*\)/, "Isaac.Spawn")), /Isaac\.Spawn/);
  await assert.rejects(check(potion.replace("poison(shot, player)", "-- poison(shot, player)")), /AddPoison/);
  await assert.rejects(check(potion.replace("mod:AddCallback", "other:AddCallback")), /inline/);
  await assert.rejects(check(potion.replace("MC_USE_ITEM", "MC_FAKE")), /MC_FAKE/);
  await assert.rejects(check(potion.replace("MC_USE_ITEM", "MC_EVALUATE_CACHE")), /MC_USE_ITEM/);
});

test("custom flight accepts a cache write but rejects art-only and read-only callbacks", async (t) => {
  const check = await customFixture(t);
  const lua = `local Item = {}
    function Item.register(mod, id)
      mod:AddCallback(ModCallbacks.MC_EVALUATE_CACHE, function(_, player, flag)
        if flag == CacheFlag.CACHE_FLYING and player:HasCollectible(id) then
          player.CanFly = true
        end
      end)
    end
    return Item`;
  const intent = { itemType: "passive", composition: {
    callbacks: ["MC_EVALUATE_CACHE"], apis: ["EntityPlayer.CanFly"], actions: ["fly"],
    triggers: ["cache"], assets: [],
  } };
  const spec = { effectAssets: [], requiredApis: ["EntityPlayer:HasCollectible", "CacheFlag.CACHE_FLYING"] };
  await check(lua, intent, spec);
  await assert.rejects(check(lua.replace("player.CanFly = true", "local flying = player.CanFly"), intent, spec), /gameplay/);
  await assert.rejects(check(potion.replace("player:AddHearts(1)", "").replace("poison(shot, player)", ""),
    { composition: { ...composition, apis: ["Isaac.Spawn"] } }), /gameplay/);
});

test("custom Lua permits reads of declared local Item metadata only", async (t) => {
  const check = await customFixture(t);
  const lua = potion.replace("{}", '{ id = "potion", name = ITEM_NAME }')
    .replace("local shot", "local label = Item.id .. Item.name\n    local shot");
  await check(lua);
  await assert.rejects(check(lua, {}, { requiredApis: ["Item.id"] }), /unused API/);
  for (const invalid of [lua.replace("local Item", "Item"), lua.replace("name = ITEM_NAME", "nested = { name = ITEM_NAME }"),
    lua.replace("Item.id", "Isaac.id"), lua.replace("Item.id", "Item.fake"), lua.replace("Item.id", "Item.id()"),
    lua.replace("Item.id", "Item.SaveData()"), lua.replace("local label =", "Item.name =")]) {
    await assert.rejects(check(invalid), /unknown API|unsafe API/);
  }
});

test("custom Lua checks all calls, ignoring quoted and commented text", async (t) => {
  const check = await customFixture(t);
  const inject = (line) => potion.replace("local shot", line + "\n    local shot");
  await check(inject('local label = [==[os.execute("x")]==] --[=[mod:SaveData()]=]'));
  for (const line of ["Isaac.Fake()", "player:Fake()", "Fake()", "os.execute('x')",
    "mod:SaveData('x')", "local globals = _G", "room:DestroyGrid(0)", "require 'os'",
    "player.FakeStat = 1", "local save = mod['SaveData']",
    'Isaac["Fake"]()', "local bad = EntityType.ENTITY_FAKE"]) {
    await assert.rejects(check(inject(line)), /unknown|unsafe|indirect/);
  }
  for (const fake of ["-- player:AddHearts(1)", 'local s = "player:AddHearts(1)"']) {
    await assert.rejects(check(potion.replace("player:AddHearts(1)", fake)), /AddHearts/);
  }
});

test("custom animations require the installed path and matching playback", async (t) => {
  const check = await customFixture(t);
  for (const lua of [potion.replace("potion/", "wrong/"), potion.replace("Idle", "Play"),
    potion.replace("sprite:Play", "other:Play"), potion.replace("sprite:Load", "-- sprite:Load")]) {
    await assert.rejects(check(lua), /sprite|Load|play/);
  }
});
