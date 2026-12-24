import assert from "node:assert/strict";
import test from "node:test";
import { LuaFactory } from "wasmoon";
import { buildAssetNotes } from "./asset-notes.mjs";

test("no additional assets leave authoring notes unchanged", () => {
  assert.equal(buildAssetNotes("ember_charm", []), "");
  assert.equal(buildAssetNotes("ember_charm"), "");
});

test("only declared visuals enter notes, without prompts or package paths", () => {
  const notes = buildAssetNotes("wall_spark", [{ assetClass: "effect", prompt: "private" }]);
  assert.equal(notes, buildAssetNotes("wall_spark", [{ id: "effect", anm2: "effects/effect.anm2" }]));
  assert.doesNotMatch(notes, /private|projectile|placed_object|effects\/effect\.anm2/);
  assert.match(notes, /Load once/);
  assert.match(notes, /despawn or room exit/);
  assert.match(notes, /sprite:IsFinished\("Play"\)/);
});

test("unsafe item names and unknown classes cannot enter Lua", () => {
  assert.throws(() => buildAssetNotes("../bad", [{ id: "effect" }]), { code: "INVALID_ITEM_ID" });
  for (const id of ["../effect", "constructor", "unlisted"]) {
    assert.throws(() => buildAssetNotes("wall_spark", [{ id }]), /Unsupported/);
  }
});

test("Lua can load each installed ANM2 and play its named clips", async (t) => {
  const lua = await new LuaFactory().createEngine();
  t.after(() => lua.global.close());
  const assets = ["projectile", "placed_object", "effect"].map((assetClass) => ({ assetClass }));
  const calls = buildAssetNotes("test_item", assets).split("\n").filter((line) => line.startsWith("sprite:"));
  const result = await lua.doString(`
    local sprite, log = {}, {}
    function sprite:Load(path, graphics)
      assert(graphics == true)
      table.insert(log, path)
    end
    function sprite:Play(clip, force)
      assert(force == true)
      table.insert(log, clip)
    end
    ${calls.join("\n")}
    return table.concat(log, " ")
  `);
  assert.equal(result, [
    "gfx/effects/custom/test_item/projectile.anm2 Idle",
    "gfx/effects/custom/test_item/placed_object.anm2 Idle Arm",
    "gfx/effects/custom/test_item/effect.anm2 Play",
  ].join(" "));
});
