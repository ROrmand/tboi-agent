import assert from "node:assert/strict";
import test from "node:test";
import { LuaFactory } from "wasmoon";
import casino from "../content-contract/plans/casino-wheel.json" with { type: "json" };
import { compilePlan } from "./plan-compiler.mjs";
import { evaluateTimeline } from "./plan-timeline.mjs";
import { checkForbiddenLuaPatterns, validateLuaSyntax } from "./item-validate.mjs";

const itemId = "casino_wheel";
const factory = new LuaFactory();
const engine = `
local callbacks, draws, loads, frame = {}, {}, 0, 0
local mod = {}
ModCallbacks = setmetatable({}, { __index = function(_, name) return name end })
function mod:AddCallback(event, fn, filter)
  assert(not callbacks[event])
  if event == "MC_USE_ITEM" then assert(filter == 42) end
  callbacks[event] = fn
end
local function update()
  frame = frame + 1
  callbacks.MC_POST_UPDATE()
end
local function render()
  draws = {}
  callbacks.MC_POST_RENDER()
  return draws
end
function Vector(x, y)
  return setmetatable({ X = x, Y = y }, { __add = function(a,b) return Vector(a.X+b.X, a.Y+b.Y) end })
end
function Color(r,g,b,a) return { A = a } end
function GetPtrHash(player) return player.id end
function EntityRef(entity) return { Entity = entity } end
function Sprite()
  return {
    Load = function(self, path, graphics)
      assert(graphics)
      self.id = assert(path:match("^gfx/effects/custom/casino_wheel/parts/(%w[%w_]*)%.anm2$"))
      loads = loads + 1
    end,
    SetFrame = function(self, clip, tick) self.clip, self.tick = clip, tick end,
    Render = function(self, pos)
      assert(self.Scale.X == self.Scale.Y)
      draws[#draws+1] = { id = self.id, clip = self.clip, tick = self.tick,
        x = pos.X, y = pos.Y, rotation = self.Rotation, scale = self.Scale.X, opacity = self.Color.A }
    end,
  }
end
local rng = { roll = 0, calls = 0 }
function rng:RandomFloat() self.calls = self.calls + 1 return self.roll end
CacheFlag = { CACHE_DAMAGE = 1, CACHE_SPEED = 16 }
local function makePlayer(id, owned)
  return {
    id = id, owned = owned, Position = Vector(0, 0), coins = 0, keys = 0, bombs = 0, hearts = 0,
    Damage = 3, MoveSpeed = 1, flags = {},
    Exists = function(self) return not self.gone end,
    HasCollectible = function(self, id) return self.owned and id == 42 end,
    GetCollectibleRNG = function(self, id) assert(id == 42) return rng end,
    ToPlayer = function(self) return self end,
    ToTear = function() return nil end,
    AddCoins = function(self, amount) self.coins = self.coins + amount end,
    AddKeys = function(self, amount) self.keys = self.keys + amount end,
    AddBombs = function(self, amount) self.bombs = self.bombs + amount end,
    AddHearts = function(self, amount) self.hearts = self.hearts + amount end,
    AddCacheFlags = function(self, flag) self.flags[flag] = true end,
    EvaluateItems = function(self)
      for flag in pairs(self.flags) do
        if flag == 1 then self.Damage = 3 else self.MoveSpeed = 1 end
        callbacks.MC_EVALUATE_CACHE(nil, self, flag)
      end
      self.flags = {}
    end,
  }
end
local player, other = makePlayer(1, true), makePlayer(2, false)
function Game()
  return { GetFrameCount = function() return frame end, GetNumPlayers = function() return 2 end }
end
Isaac = { GetPlayer = function(i) return i == 0 and player or other end, WorldToScreen = function(pos) return pos end }
local function tear(owner, seed)
  return { SpawnerEntity = owner, InitSeed = seed, Position = Vector(3, 4),
    ToTear = function(self) return self end, ToPlayer = function() return nil end }
end
local enemy = { IsEnemy = function() return true end, Position = Vector(11, 12) }
local function use()
  return callbacks.MC_USE_ITEM(nil, 42, rng, player)
end
`;

// Only checked-in, hand-written fixtures are executed. Never accept model or project input here.
async function runFixture(plan, script, handlers = {}) {
  const { lua, callbacksNeeded } = compilePlan(plan, { itemId, handlers });
  const vm = await factory.createEngine();
  try {
    return await vm.doString(`${engine}
local item = (function()
${lua}
end)()
assert(item.id == "casino_wheel")
item.register(mod, 42)
for _, name in ipairs({${callbacksNeeded.map(name => JSON.stringify(name)).join(",")}}) do
  assert(callbacks[name], name)
end
${script}`);
  } finally {
    vm.global.close();
  }
}

test("sample is valid package Lua and only playback data enters the module", async () => {
  const plan = structuredClone(casino);
  const compiled = compilePlan(plan, { itemId });
  assert.deepEqual(compiled.cacheFlags, ["damage"]);
  assert.deepEqual(checkForbiddenLuaPatterns(compiled.lua), []);
  assert.equal((await validateLuaSyntax(compiled.lua)).valid, true);
  plan.item.name = '"]]; error("text")';
  plan.parts[0].description = "a new wheel";
  plan.layout.wheel = [2, 3];
  assert.deepEqual(compilePlan(plan, { itemId }), compiled);
  assert.throws(() => compilePlan(plan, { itemId: "../bad" }));
  plan.sequences[0].duration = 301;
  assert.throws(() => compilePlan(plan, { itemId }));
});

function assertDraws(plan, actual, expected) {
  assert.equal(Object.keys(actual).length, expected.length);
  for (const [i, part] of expected.entries()) {
    const sprite = actual[i];
    assert.equal(sprite.id, part.id);
    assert.equal(sprite.clip, part.clip);
    for (const field of ["x", "y", "rotation", "scale", "opacity"]) {
      assert.ok(Math.abs(sprite[field] - part[field]) < 1e-8, `${part.id} ${field} at ${sprite.tick}`);
    }
    const { frames } = plan.parts.find(p => p.id === part.id).clips.find(c => c.id === part.clip);
    const cells = frames.flatMap((f, index) => Array(f.delay).fill(index));
    assert.equal(cells[sprite.tick], part.frame);
  }
}

test("all casino outcomes match the evaluator through the last tick, including unbound cues", async () => {
  const plan = structuredClone(casino);
  // Give every cue an observable marker, without changing the visual tracks.
  plan.effects.push({ id: "marker", kind: "give_pickup", params: { pickup: "key", amount: 1 } });
  const seq = plan.sequences[0];
  for (const { id } of seq.cues) seq.bindings.push({ cue: id, effect: "marker" });
  for (const [payout, roll] of [["red", 0.49], ["black", 0.5], ["green", 0.9]]) {
    const rows = await runFixture(plan, `
      rng.roll = ${roll}
      assert(use().Discharge)
      callbacks.MC_POST_UPDATE()
      local rows = {}
      for tick = 0, 79 do
        rows[#rows+1] = { parts = render(), keys = player.keys, damage = player.Damage,
          coins = player.coins, hearts = player.hearts }
        render()
        update()
      end
      assert(loads == 3 and rng.calls == 1)
      callbacks.MC_POST_NEW_ROOM()
      assert(player.Damage == 3)
      return rows`);
    let markers = 0;
    const effects = new Set();
    for (const [tick, row] of rows.entries()) {
      const state = evaluateTimeline(plan, tick, { outcomes: { payout } });
      assertDraws(plan, row.parts, state.parts);
      markers += state.cues.length;
      for (const effect of state.effects) effects.add(effect);
      assert.equal(row.keys, markers);
      assert.equal(row.damage, effects.has("damage_boost") ? 4.5 : 3);
      assert.equal(row.coins, effects.has("coins") ? 3 : 0);
      assert.equal(row.hearts, effects.has("heal") ? 2 : 0);
    }
  }
});

test("ownership, eight-run limit, room cancellation and finish_now do not repeat payouts", async () => {
  await runFixture(casino, `
    assert(not callbacks.MC_USE_ITEM(nil, 41, rng, player))
    assert(not callbacks.MC_USE_ITEM(nil, 42, rng, other))
    for i=1,12 do use() end
    assert(#render() == 16 and rng.calls == 8)
    callbacks.MC_POST_NEW_ROOM()
    assert(#render() == 0)
    for i=1,80 do update() end
    assert(player.Damage == 3)
    use()
    player.gone = true
    update()
    player.gone = false
    assert(#render() == 0)`);
  const plan = structuredClone(casino);
  plan.sequences[0].onInterrupt = "finish_now";
  await runFixture(plan, `
    rng.roll = 0.6
    use()
    callbacks.MC_POST_NEW_ROOM()
    assert(player.coins == 3 and #render() == 0)
    use()
    for i=1,60 do update() end
    callbacks.MC_POST_NEW_ROOM()
    callbacks.MC_POST_NEW_ROOM()
    assert(player.coins == 6 and #render() == 0)`);
});

test("sparse keyframes, clip delays, parent translation and follow-ups track the evaluator", async () => {
  const plan = structuredClone(casino);
  const [wheel, ball] = plan.parts;
  plan.parts = [ball, wheel];
  delete wheel.slots;
  wheel.clips[1].frames = [{ ref: 2, delay: 2 }, { ref: 0, delay: 1 }, { ref: 2, delay: 3 }];
  wheel.clips[0].frames = [{ ref: 0, delay: 1 }, { ref: 1, delay: 2 }];
  plan.effects = [];
  plan.sequences = [{
    id: "show", trigger: "on_use", duration: 20, onInterrupt: "cancel", decisions: [],
    tracks: [
      { part: "ball", clip: "idle", start: 1, end: 11, orbit: { radius: 10, turns: 1 } },
      { part: "wheel", clip: "spin", start: 1, keyframes: [
        { tick: 3, offset: [12, 21], scale: 0.5 }, { tick: 6, rotation: 90, opacity: 0.25 },
        { tick: 9, offset: [6, 4], scale: 1.5, opacity: 1, easing: "ease_out" },
      ] },
    ],
    cues: [{ id: "stop", tick: 11 }], bindings: [{ cue: "stop", part: "wheel", clip: "idle" }],
  }];
  const rows = await runFixture(plan, `
    use()
    local rows = {}
    for i=0,20 do rows[i+1] = render() update() end
    return rows`);
  for (const [tick, row] of rows.entries()) assertDraws(plan, row, evaluateTimeline(plan, tick).parts);
});

function sequence(id, trigger, effect, tick = 0) {
  const cue = id + "_cue";
  return {
    id, trigger, duration: 4, onInterrupt: "cancel", tracks: [], decisions: [],
    cues: [tick === "impact" ? { id: cue, event: "impact" } : { id: cue, tick }],
    bindings: [{ cue, effect }],
  };
}

function passive(sequences, effects) {
  return { ...casino, item: { ...casino.item, type: "passive", charges: 0 }, parts: [], sequences, effects };
}

test("fire, impact, hit and kill use owned sources and the correct event position", async () => {
  const plan = passive([
    sequence("shot", "on_fire", "blast", "impact"), sequence("hit", "on_hit", "bombs"),
    sequence("kill", "on_kill", "keys"),
  ], [
    { id: "blast", kind: "damage_radius", params: { radius: 32, damage: 8 } },
    { id: "bombs", kind: "give_pickup", params: { pickup: "bomb", amount: 1 } },
    { id: "keys", kind: "give_pickup", params: { pickup: "key", amount: 1 } },
  ]);
  plan.parts = [{ ...casino.parts[0], role: "projectile" }];
  delete plan.parts[0].slots;
  plan.sequences[0].tracks.push({
    part: "wheel", clip: "spin", start: 0, keyframes: [{ tick: 0 }, { tick: 4, offset: [12, 16] }],
  });
  plan.sequences[0].bindings.push({ cue: "shot_cue", part: "wheel", clip: "idle" });
  await runFixture(plan, `
    EntityPartition = { ENEMY = 8 }
    local hits = 0
    function enemy:IsVulnerableEnemy() return true end
    function enemy:TakeDamage(amount, flags, source)
      assert(amount == 8 and source.Entity == player)
      hits = hits + 1
      callbacks.MC_POST_ENTITY_KILL(nil, enemy, source)
    end
    function Isaac.FindInRadius(pos, radius, partition)
      assert(pos == enemy.Position and radius == 32 and partition == 8)
      return {enemy, { IsVulnerableEnemy = function() return false end }}
    end
    local shot, foreign = tear(player, 1), tear(other, 2)
    local fire, hit, kill = callbacks.MC_POST_FIRE_TEAR, callbacks.MC_POST_ENTITY_TAKE_DMG, callbacks.MC_POST_ENTITY_KILL
    fire(nil, foreign)
    fire(nil, shot)
    update()
    local parts = render()
    assert(#parts == 1 and parts[1].x == 6 and parts[1].y == 8)
    hit(nil, enemy, 1, 0, EntityRef(foreign))
    hit(nil, enemy, 1, 0, EntityRef(player))
    assert(player.bombs == 0 and hits == 0)
    hit(nil, enemy, 1, 0, EntityRef(tear(player, 3)))
    assert(player.bombs == 1 and hits == 0)
    hit(nil, enemy, 1, 0, EntityRef(player), 0, EntityRef(shot))
    hit(nil, enemy, 1, 0, EntityRef(shot))
    assert(player.bombs == 3 and hits == 1 and render()[1].clip == "idle")
    kill(nil, enemy, EntityRef(foreign))
    kill(nil, enemy, nil)
    assert(player.keys == 0)
    kill(nil, enemy, EntityRef(player))
    kill(nil, enemy, EntityRef(shot))
    assert(player.keys == 2)
    for i=1,4 do update() end
    assert(#render() == 0)`);
});

test("room effects are per owner, stack until room change and include all statuses", async () => {
  const enter = sequence("enter", "on_room_enter", "speed");
  const clear = sequence("clear", "on_room_clear", "speed");
  const statuses = ["freeze", "slow", "poison"];
  for (const effect of statuses) clear.bindings.push({ cue: "clear_cue", effect });
  const plan = passive([enter, clear], [
    { id: "speed", kind: "stat_boost", params: { stat: "speed", amount: 0.25 } },
    ...statuses.map(status => ({ id: status, kind: "status_radius", params: { status, duration: 30, radius: 40 } })),
  ]);
  const { cacheFlags, callbacksNeeded } = compilePlan(plan, { itemId });
  assert.deepEqual(cacheFlags, ["speed"]);
  assert.ok(!callbacksNeeded.includes("MC_USE_ITEM") && !callbacksNeeded.includes("MC_POST_RENDER"));
  await runFixture(plan, `
    local count = 0
    EntityPartition = { ENEMY = 8 }
    function Isaac.FindInRadius(pos, radius, partition)
      assert(pos == player.Position and radius == 40 and partition == 8)
      return {enemy}
    end
    function enemy:IsVulnerableEnemy() return true end
    function enemy:AddFreeze(source, duration)
      assert(source.Entity == player and duration == 30)
      count = count + 1
    end
    function enemy:AddSlowing(source, duration, scale, tint)
      assert(scale == 0.5 and tint.A == 1)
      self:AddFreeze(source, duration)
    end
    function enemy:AddPoison(source, duration, amount)
      assert(amount > 0)
      self:AddFreeze(source, duration)
    end
    callbacks.MC_POST_NEW_ROOM()
    assert(player.MoveSpeed == 1.25 and other.MoveSpeed == 1)
    callbacks.MC_PRE_SPAWN_CLEAN_AWARD()
    assert(player.MoveSpeed == 1.5 and count == 3)
    player.owned = false
    callbacks.MC_POST_NEW_ROOM()
    assert(player.MoveSpeed == 1)`);
});

test("custom handlers require validation and receive context and bounded visual helpers", async () => {
  const plan = structuredClone(casino);
  plan.effects.push({ id: "bonus", kind: "custom_lua", params: {
    summary: "Award a key and show the flash", apis: ["EntityPlayer:AddKeys", "RNG:RandomInt"],
  } });
  plan.sequences[0].bindings.push({ cue: "spin_start", outcome: "red", effect: "bonus" });
  assert.throws(() => compilePlan(plan, { itemId }), /bonus/);
  assert.throws(() => compilePlan(plan, { itemId, handlers: { bonus: "mod:AddCallback()" } }));
  const handlers = { bonus: `if outcome == "red" then
    player:AddKeys(1 + rng:RandomInt(2))
    play("wheel", "idle")
    spawn("payout_flash", position)
  end` };
  assert.ok(compilePlan(plan, { itemId, handlers }).requiredApis.includes("EntityPlayer:AddKeys"));
  await runFixture(plan, `
    function rng:RandomInt(limit) assert(limit == 2) return 1 end
    player.Position = Vector(30, 40)
    use()
    player.Position = Vector(50, 60)
    local parts = render()
    assert(player.keys == 2 and #parts == 3)
    assert(parts[1].clip == "idle" and parts[1].x == 50 and parts[2].y == 36)
    assert(parts[3].x == 30 and parts[3].y == 40 and parts[3].clip == "red")
    callbacks.MC_POST_NEW_ROOM()
    assert(#render() == 0)`, handlers);
});
