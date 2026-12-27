import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LuaFactory } from "wasmoon";
import { buildChatPackage } from "../bridge/item-build.mjs";
import { assertItemEffect } from "../bridge/item-effect.mjs";
import { installChatItem } from "../bridge/item-install.mjs";
import { inferItemIntent } from "../bridge/item-intent.mjs";
import { createItemLibrary } from "../bridge/item-library.mjs";
import { createItemChat } from "./item-chat.mjs";

const flaskLua = `local Item = { id = "field_kit" }
function Item.register(mod, collectibleId)
  mod:AddCallback(ModCallbacks.MC_USE_ITEM, function(_, usedId, rng, player)
    if usedId ~= collectibleId then return end
    local flask = player:FireTear(player.Position, player:GetAimDirection() * 6, false, false, false)
    flask:GetData().fieldKit = true
    local sprite = flask:GetSprite()
    sprite:Load("gfx/effects/custom/field_kit/projectile.anm2", true)
    sprite:Play("Idle", true)
    return { Discharge = true, ShowAnim = true }
  end, collectibleId)
  mod:AddCallback(ModCallbacks.MC_POST_TEAR_UPDATE, function(_, tear)
    local data = tear:GetData()
    if not data.fieldKit or tear.FrameCount < 8 then return end
    data.fieldKit = nil
    local owner = tear.SpawnerEntity and tear.SpawnerEntity:ToPlayer()
    if owner then
      local nearby = Isaac.FindInRadius(tear.Position, 60, EntityPartition.ENEMY)
      for _, enemy in ipairs(nearby) do
        if enemy:IsVulnerableEnemy() then enemy:AddPoison(EntityRef(owner), 60, 2) end
      end
      if owner.Position:Distance(tear.Position) <= 60 then owner:AddHearts(1) end
    end
    tear:Remove()
  end)
end
return Item`;

// Only execute hand-written fixtures against mocks. Model responses stay data.
test("flask fixture separates poison and healing, waits eight frames and splashes once", async (t) => {
  const vm = await new LuaFactory().createEngine();
  t.after(() => vm.global.close());
  await vm.doString(`
    ModCallbacks = { MC_USE_ITEM = 1, MC_POST_TEAR_UPDATE = 2 }
    EntityPartition = { ENEMY = 3 }
    local item = (function() ${flaskLua} end)()
    local mod, player, enemy, sprite = {}, { Position = {} }, {}, {}
    local hits, heals, distance, flask = 0, 0, 60
    function mod:AddCallback(event, fn) self[event] = fn end
    function player:GetAimDirection() return 1 end
    function player:ToPlayer() return self end
    function player:FireTear()
      flask = { SpawnerEntity = self, FrameCount = 7, Position = {}, data = {} }
      function flask:GetData() return self.data end
      function flask:GetSprite() return sprite end
      function flask:Remove() self.removed = true end
      return flask
    end
    function sprite:Load(file) assert(file:match("/field_kit/projectile.anm2$")) end
    function sprite:Play(clip) assert(clip == "Idle") end
    function player.Position:Distance() return distance end
    function player:AddHearts(n) heals = heals + n end
    function enemy:IsVulnerableEnemy() return true end
    function enemy:AddPoison(ref) assert(ref == player) hits = hits + 1 end
    function EntityRef(owner) return owner end
    Isaac = { FindInRadius = function(_, r, partition)
      assert(r == 60 and partition == EntityPartition.ENEMY)
      return {enemy}
    end }
    item.register(mod, 42)
    for i = 1, 2 do
      assert(mod[1](mod, 42, nil, player).Discharge)
      mod[2](mod, flask)
      assert(not flask.removed and hits == i - 1)
      flask.FrameCount = 8
      mod[2](mod, flask)
      mod[2](mod, flask)
      assert(flask.removed and hits == i and heals == 1)
      distance = 61
    end
  `);
});

test("a flask composition reaches model authoring, projectile packing and custom Lua checks", async (t) => {
  const packageDir = await mkdtemp(path.join(os.tmpdir(), "flask-art-"));
  t.after(() => rm(packageDir, { recursive: true, force: true }));
  const message = "Throw a flask that bursts after eight frames, poisoning enemies and healing its owner inside the splash.";
  const callbacks = ["MC_USE_ITEM", "MC_POST_TEAR_UPDATE"];
  const apis = ["EntityPlayer:FireTear", "Isaac.FindInRadius", "Entity:AddPoison", "EntityPlayer:AddHearts"];
  const modelClient = ({ kind, prompt }) => {
    if (kind === "intent") return {
      effect: "custom", fidelity: "exact", wish: message, gap: "",
      name: "Field Kit", description: "Stand in the splash", gameplaySummary: message, delivered: message,
      quality: 2, charges: 4, itemType: "active", hasCustomTears: false, artNeeds: ["icon", "projectile"],
      composition: {
        triggers: ["use", "flask timer"], callbacks, apis, assets: ["icon", "projectile"],
        actions: ["throw flask", "poison nearby enemies", "heal nearby owner"],
      },
    };
    assert.ok(prompt.includes("gfx/effects/custom/field_kit/projectile.anm2"));
    assert.ok(prompt.includes("Entity:AddPoison"));
    return {
      spec: { callbacksNeeded: callbacks, requiredApis: apis, tags: ["flask"],
        testScenario: { setup: "Lose one heart", action: "Throw flask", expected: "Heal inside splash" } },
      xml: "", lua: kind === "draft" ? flaskLua.replace("enemy:AddPoison", "enemy:InventPoison") : flaskLua,
    };
  };
  const intent = await inferItemIntent({ message, modelClient });
  const stages = [];
  const result = await buildChatPackage({ packageDir, itemId: "field_kit", intent, message, modelClient,
    onProgress: stage => stages.push(stage) });
  assert.equal(result.authoring.attempts, 2);
  assert.equal(stages.filter(stage => stage === "Packing projectile frames").length, 1);
  assert.equal(result.spec.effectAssets[0].id, "projectile");
  await assertItemEffect({ packageDir, intent });
});

const flight = {
  effect: "custom", fidelity: "exact", gap: "", wish: "Let me fly over pits.",
  name: "Cloud Steps", description: "Walk on air", itemType: "passive",
  gameplaySummary: "Fly over pits.", delivered: "Fly over pits.",
  charges: 0, quality: 2, hasCustomTears: false, artNeeds: ["icon"],
  composition: {
    triggers: ["evaluate flight"], callbacks: ["MC_EVALUATE_CACHE"],
    apis: ["EntityPlayer:HasCollectible", "EntityPlayer.CanFly"],
    actions: ["Grant flight to the holder"], assets: ["icon"],
  },
};

const flightLua = `local Item = { id = "cloud_steps" }
function Item.register(mod, collectibleId)
  mod:AddCallback(ModCallbacks.MC_EVALUATE_CACHE, function(_, player, flag)
    if flag == CacheFlag.CACHE_FLYING and player:HasCollectible(collectibleId) then
      player.CanFly = true
    end
  end)
end
return Item`;

test("flight fixture changes only the holder's flight cache", async (t) => {
  const vm = await new LuaFactory().createEngine();
  t.after(() => vm.global.close());
  await vm.doString(`
    ModCallbacks = { MC_EVALUATE_CACHE = 1 }
    CacheFlag = { CACHE_FLYING = 2 }
    local mod, player = {}, {}
    function mod:AddCallback(event, callback) assert(event == 1) self.callback = callback end
    function player:HasCollectible(id) return self.held == id end
    local item = (function() ${flightLua} end)()
    item.register(mod, 42)
    mod:callback(player, 2)
    assert(not player.CanFly)
    player.held = 42
    mod:callback(player, 3)
    assert(not player.CanFly)
    mod:callback(player, 2)
    assert(player.CanFly)
  `);
});

test("a novel mechanic passes Send, discloses a later approximation and survives a bad revision", async (t) => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "custom-mechanics-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const targetModDir = path.join(rootDir, "mod");
  await mkdir(path.join(targetModDir, "content"), { recursive: true });
  await writeFile(path.join(targetModDir, "main.lua"), 'local mod = RegisterMod("test", 1)\n');
  await writeFile(path.join(targetModDir, "content/items.xml"), "<items>\n</items>\n");
  const closed = () => ({ state: "closed", isaacRunning: false, targetModDir });
  let proposal = flight;
  let lua = flightLua;
  let repairs = 0;
  const chat = createItemChat({
    rootDir, library: createItemLibrary({ rootDir }), getSession: closed,
    infer: inferItemIntent, build: buildChatPackage, checkEffect: assertItemEffect,
    install: args => installChatItem(args, closed), getBackend: () => "placeholder",
    modelClient({ kind, input, maxOutputTokens }) {
      assert.equal(maxOutputTokens, proposal === flight ? 8192 : 12345);
      if (kind === "intent") {
        if (proposal !== flight) assert.equal(input.previous.composition.apis[1], "EntityPlayer.CanFly");
        return structuredClone(proposal);
      }
      if (kind === "repair") repairs++;
      return {
        spec: {
          tags: ["flight"], cacheFlags: ["flying"],
          callbacksNeeded: flight.composition.callbacks, requiredApis: flight.composition.apis,
          testScenario: { setup: "Take Cloud Steps", action: "Cross a pit", expected: "Fly over it" },
        }, xml: "", lua,
      };
    },
  });
  const first = await chat.send({ message: flight.wish });
  assert.equal(first.installed, false);
  assert.equal(first.intent.fidelity, "exact");
  const { itemId } = first;
  const installed = path.join(targetModDir, "custom_items", itemId, "item.lua");
  await assert.rejects(readFile(installed), { code: "ENOENT" });
  const result = await chat.send({ itemId, message: "Install package" });
  assert.equal(result.installed, true, result.messages.at(-1).content);
  assert.equal((await readFile(installed, "utf8")).trim(), flightLua);
  const gap = "Pits stay in the room. Other players still need their own way across.";
  proposal = { ...flight, wish: "Turn every pit into a permanent bridge for everyone.", fidelity: "lookalike", gap };
  const next = await chat.send({ itemId, message: proposal.wish, maxOutputTokens: 12345 });
  assert.equal(next.installed, false);
  assert.equal(next.messages.at(-1).content.split(gap).length, 2);
  assert.equal((await createItemLibrary({ rootDir }).get(itemId)).intent.gap, gap);
  lua = flightLua.replace("player.CanFly = true", "player:InventedPower()");
  const failed = await chat.send({ itemId, message: "Make the wings silver", maxOutputTokens: 12345 });
  assert.equal(failed.failed, true);
  assert.equal(repairs, 2);
  const reopened = await chat.open(itemId);
  assert.deepEqual(reopened.messages, failed.messages);
  assert.deepEqual(reopened.intent, next.intent);
  assert.equal(reopened.packageDir, next.packageDir);
  assert.equal((await readFile(installed, "utf8")).trim(), flightLua);
});
