import assert from "node:assert/strict";
import test from "node:test";
import { validateLuaSyntax } from "./item-validate.mjs";
import { generateHandler, handlerHash, validateHandler } from "./plan-handlers.mjs";

function fixture(...apis) {
  const effect = { id: "prize", kind: "custom_lua", params: { summary: "Grant a prize", apis } };
  const plan = {
    parts: [
      { id: "wheel", clips: [{ id: "spin" }] },
      { id: "ball", clips: [{ id: "bounce" }] },
    ],
    sequences: [{ bindings: [{ cue: "stop", effect: effect.id }],
      decisions: [{ outcomes: [{ id: "red" }, { id: "black" }] }] }],
    effects: [effect],
  };
  return { plan, effect };
}

const coins = "EntityPlayer:AddCoins";
const grant = "player:AddCoins(1)";
const helpers = `play("wheel", 'spin'); spawn("ball", position)`;

test("hand-written handlers fit the compiler function boundary and compile as Lua", async () => {
  for (const [body, options] of [
    [helpers, fixture()],
    [`local bonus = rng:RandomInt(3) + 1
      if outcome == "red" and player:GetNumCoins() < 90 then
        player:AddCoins(bonus)
      elseif rng:RandomFloat() <= 0.5 then
        player:AddBlueFlies(2, position, nil)
      else
        ${helpers}
      end`, fixture(coins, "EntityPlayer:GetNumCoins", "EntityPlayer:AddBlueFlies", "RNG:RandomInt", "RNG:RandomFloat")],
    [`if player.Luck >= 1 then
        if position.X > 0 then player:AddMaxHearts(2, true) end
      else player:AddBlueSpider(position) end`,
    fixture("EntityPlayer.Luck", "Vector.X", "EntityPlayer:AddMaxHearts", "EntityPlayer:AddBlueSpider")],
  ]) {
    assert.equal(validateHandler(body, options), body);
    const source = `return function(player, position, rng, outcome, play, spawn)\n${body}\nend`;
    assert.equal((await validateLuaSyntax(source)).valid, true);
  }
});

test("helpers require literal references, exact arguments and known outcomes", () => {
  for (const body of [
    'play("unknown", "spin")', 'play("ball", "spin")', 'play("wheel", outcome)',
    'play("wheel", "sp" .. "in")', 'play("wheel", "spin", true)', 'play("wheel")',
    'spawn("missing", position)', 'spawn("ball", player)', 'spawn("ball", position.X)',
    'spawn("ball", position, position)', 'spawn("ball")', 'spawn(outcome, position)',
    'if outcome == "other" then spawn("ball", position) end',
  ]) assert.throws(() => validateHandler(body, fixture()), /Custom Lua handler/, body);
});

test("only declared, used and supported APIs with the right receivers and arguments pass", () => {
  assert.throws(() => validateHandler(grant, fixture()), /undeclared.*AddCoins/);
  assert.throws(() => validateHandler(helpers, fixture(coins)), /unused.*AddCoins/);
  assert.throws(() => validateHandler("if player.Luck > 0 then " + grant + " end", fixture(coins)), /undeclared.*Luck/);
  assert.throws(() => validateHandler("player:AddCoins(rng:RandomInt(2))", fixture(coins)), /undeclared.*RandomInt/);
  for (const api of ["EntityPlayer:SaveData", "Sprite:Load", "Sprite:ReplaceSpritesheet", "Mod:AddCallback",
    "Isaac.ExecuteCommand", "os.execute", "Entity:GetData", "player:AddCoins", "constructor"]) {
    assert.throws(() => validateHandler(helpers, fixture(api)), /unsupported API/, api);
  }
  for (const body of ["player.AddCoins(1)", "rng:AddCoins(1)", "other:AddCoins(1)", "player:AddCoins()",
    "player:AddCoins(1, 2)", "player:AddCoins(player)", "player:AddCoins('abc')", "player:AddCoins(player:AddCoins(1))",
    "local f = player.AddCoins; f(1)", "local n = rng:RandomFloat(); player:AddCoins(n)"]) {
    assert.throws(() => validateHandler(body, fixture(coins)), /Custom Lua handler/, body);
  }
  assert.throws(() => validateHandler("player:AddCoins(rng:RandomInt(0))", fixture(coins, "RNG:RandomInt")), /bound/);
  assert.throws(() => validateHandler("player:AddBlueFlies(999, position, nil)", fixture("EntityPlayer:AddBlueFlies")), /count/);
});

test("no wrapper escapes, indirect calls, callback registration, loads or loops", () => {
  for (const tail of [
    "end", "end function escape() end do", "function f() end", "return player", "return function() end",
    "mod:AddCallback(ModCallbacks.MC_POST_UPDATE, function() end)", "player:AddCallback(1, play)",
    "RegisterMod('other', 1)", "_ENV = {}", "local _ENV = player", "local player = 1",
    'player["AddCoins"](1)', "(play)('wheel','spin')", "player:AddCoins(1)()", "player:AddCoins{}",
    "player.Damage = 100", "player:GetData().f = play", "local n = 1; n = 2", "load('x')()",
    'Sprite():Load("gfx/path.anm2", true)', 'play("wheel", "gfx/path.anm2")',
    String.raw`play("wheel", "sp\105n")`, 'play("wheel", [[spin]])', 'require "os"', "io.open('x')",
    "while true do end", "repeat until false", "for i=1,100 do end", "::again:: goto again",
    "--[[", "--", "-- end\nend", "\0end", "\u00a0end", "player:AddCoins(1--2\n)",
  ]) assert.throws(() => validateHandler(grant + "\n" + tail, fixture(coins)), /Custom Lua handler/, tail);
});

test("malformed, oversized and out-of-scope bodies fail closed", () => {
  for (const body of [null, {}, "", " ", "local x = 1", "local end = 1; " + grant, grant + " !",
    "if 1 == 1then " + grant + " end", "if 1 == 1 then " + grant, "if 1 == 1 then local x = 1 end player:AddCoins(x)",
    "player:AddCoins(1e999)", "player:AddCoins(1.2.3)", "player:AddCoins(1+)", grant + " ".repeat(4096),
    "if 1 == 1 then ".repeat(9) + grant + " end".repeat(9), grant.repeat(33), grant.repeat(120)]) {
    assert.throws(() => validateHandler(body, fixture(coins)), /Custom Lua handler/);
  }
});

test("generation passes only handler inputs and validates the model response as data", async () => {
  const options = fixture(coins);
  options.plan.layout = { wheel: [10, 20] };
  const body = await generateHandler({ ...options, maxOutputTokens: 321, modelClient(request) {
    assert.equal(request.kind, "handler");
    assert.equal(request.maxOutputTokens, 321);
    assert.match(request.prompt, /player:AddCoins/);
    assert.match(request.prompt, /spin/);
    assert.ok(!request.prompt.includes("layout"));
    return { choices: [{ message: { content: JSON.stringify({ lua: grant }) } }] };
  } });
  assert.equal(body, grant);
  assert.equal(await generateHandler({ ...options, modelClient: { complete: () => ({ body: grant }) } }), grant);
  for (const response of [undefined, {}, { lua: 3 }, { lua: grant + "\nend" }, "while true do end",
    { choices: [{ finish_reason: "length", message: { content: grant } }] }]) {
    await assert.rejects(generateHandler({ ...options, modelClient: () => response }));
  }
  await assert.rejects(generateHandler({ ...fixture("Sprite:Load"), modelClient: () => assert.fail() }), /unsupported API/);
});

test("hash tracks the handler brief and references independently of layout and frame art", () => {
  const options = fixture(coins, "RNG:RandomInt");
  const hash = handlerHash(options);
  assert.match(hash, /^[a-f0-9]{64}$/);
  options.plan.layout = { wheel: [1, 2] };
  options.plan.parts[0].clips[0].frames = [{ ref: 1, delay: 2 }];
  options.effect.params.apis.reverse();
  assert.equal(handlerHash(options), hash);
  for (const modify of [
    ({ effect }) => { effect.params.summary += "!"; },
    ({ effect }) => { effect.params.apis.pop(); },
    ({ plan }) => { plan.parts[0].clips[0].id = "flash"; },
    ({ plan }) => { plan.sequences[0].decisions[0].outcomes[0].id = "green"; },
  ]) {
    const copy = structuredClone(options);
    modify(copy);
    assert.notEqual(handlerHash(copy), hash);
  }
});
