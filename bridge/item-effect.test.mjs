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
