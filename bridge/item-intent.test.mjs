import assert from "node:assert/strict";
import test from "node:test";
import { inferItemIntent } from "./item-intent.mjs";

const spike = "Place it in the middle like the Spike in Valorant. A big pulse from where I planted it can instantly kill you.";

test("truncated and empty model replies give actionable errors before parsing", async () => {
  for (const [finish_reason, content, code] of [
    ["length", null, "MODEL_TOKEN_LIMIT"], ["length", "{", "MODEL_TOKEN_LIMIT"],
    ["stop", null, "MODEL_EMPTY_RESPONSE"], ["stop", " ", "MODEL_EMPTY_RESPONSE"],
  ]) {
    const modelClient = () => ({ choices: [{ finish_reason, message: { content } }] });
    await assert.rejects(inferItemIntent({ message: "Throw a flask", modelClient }), { code });
  }
});

test("sparse titles imply specific tear behavior and asset needs", async () => {
  for (const [message, effect, mechanic] of [
    ["Arched Shot", "arched_shot", /in an arc/i],
    ["Wall Spark", "wall_spark", /wall impact/i],
  ]) {
    const intent = await inferItemIntent({ message });
    assert.equal(intent.effect, effect);
    assert.equal(intent.itemType, "passive");
    assert.equal(intent.charges, 0);
    assert.equal(intent.hasCustomTears, true);
    assert.match(intent.gameplaySummary, mechanic);
    assert.ok(intent.artNeeds.includes("tear"));
  }
});

test("lethal planted pulse keeps origin, risk, animation and active charges through revisions", async () => {
  const previous = await inferItemIntent({ message: spike });
  assert.equal(previous.effect, "planted_pulse");
  assert.equal(previous.itemType, "active");
  assert.equal(previous.quality, 4);
  assert.equal(previous.charges, 6);
  assert.ok(previous.artNeeds.includes("effect animation"));
  const next = await inferItemIntent({ previous, message: "Make it 8 charges" });
  assert.equal(next.charges, 8);
  assert.equal(previous.charges, 6);
  assert.equal(next.quality, 4);
  assert.ok(next.gameplaySummary.includes(spike));
});

test("catalog weights set quality floors for stats and radial bursts", async () => {
  for (const [message, quality] of [["+0.1 speed", 0], ["+0.5 speed", 4], ["Damage pulse, 6 damage radius 120", 2]]) {
    assert.equal((await inferItemIntent({ message })).quality, quality);
  }
});

test("complete receives the prior intent and returns chat completion JSON", async () => {
  const previous = await inferItemIntent({ message: "Wall Spark" });
  const message = "Make it blue and last two seconds";
  const modelClient = {
    async complete(request) {
      assert.equal(this, modelClient);
      assert.equal(request.kind, "intent");
      assert.deepEqual(request.input, { message, previous });
      assert.ok(request.maxOutputTokens > 0);
      assert.ok(request.prompt.includes(message));
      assert.ok(request.prompt.includes(previous.name));
      const content = JSON.stringify({ ...previous, gameplaySummary: "Blue sparks last two seconds.", lua: "ignored" });
      return { choices: [{ message: { content } }] };
    },
  };
  const result = await inferItemIntent({ message, previous, modelClient });
  assert.match(result.gameplaySummary, /wall impact/i);
  assert.match(result.gameplaySummary, /two seconds/);
  assert.equal("lua" in result, false);
});

test("function clients can return fenced JSON and cannot silently substitute a generic effect", async () => {
  const pulse = await inferItemIntent({ message: spike });
  const modelClient = async () => "```json\n" + JSON.stringify({ ...pulse, quality: 1 }) + "\n```";
  assert.equal((await inferItemIntent({ message: spike, modelClient })).quality, 4);
  const burst = await inferItemIntent({ message: "Damage pulse" });
  await assert.rejects(inferItemIntent({ message: spike, modelClient: () => burst }), /effect/);
});

test("model item types accept case and whitespace or infer an omitted type from a supported effect", async () => {
  for (const message of ["Arched Shot", "Wall Spark", "Damage up", "Damage pulse", spike]) {
    const expected = await inferItemIntent({ message });
    const { itemType, ...rest } = expected;
    for (const reply of [rest, { ...rest, itemType: `  ${itemType.toUpperCase()}\n` }]) {
      const actual = await inferItemIntent({ message, modelClient: () => JSON.stringify(reply) });
      assert.deepEqual(actual, expected);
    }
  }
});

test("explicit unsupported responses discard model fields and cannot revive a supported revision", async () => {
  const previous = await inferItemIntent({ message: "Wall Spark" });
  const message = "Make it a potion that rewinds time";
  for (const reply of [{ effect: "unsupported" }, { effect: "unsupported", itemType: "potion", name: "Injected" }]) {
    const result = await inferItemIntent({ message, previous, modelClient: () => reply });
    assert.equal(result.effect, "unsupported");
    assert.equal(result.name, "Custom Wish");
    assert.ok(result.gameplaySummary.includes(message));
    assert.equal(result.charges, 0);
  }
});

test("type inference never repairs conflicts, unknown effects or other invalid fields", async () => {
  const message = "Damage pulse";
  const { itemType, ...rest } = await inferItemIntent({ message });
  for (const invalid of [" Passive ", "potion", " ", null, 1]) {
    await assert.rejects(inferItemIntent({ message, modelClient: () => ({ ...rest, charges: 0, itemType: invalid }) }), /itemType/);
  }
  for (const patch of [{ effect: "potion" }, { quality: "2" }, { charges: -1 }, { artNeeds: [] }]) {
    await assert.rejects(inferItemIntent({ message, modelClient: () => ({ ...rest, ...patch }) }),
      { code: "INVALID_ITEM_INTENT" });
  }
});

test("unknown offline requests are blocked and legacy unsupported replies keep the wish", async () => {
  const message = "Rewind the room exactly seven seconds when a key drops.";
  const unknown = await inferItemIntent({ message });
  assert.equal(unknown.effect, "custom");
  assert.equal(unknown.fidelity, "blocked");
  assert.equal(unknown.wish, message);
  const result = await inferItemIntent({ message, modelClient: () => ({ effect: "unsupported", gameplaySummary: "Rewind time" }) });
  assert.ok(result.gameplaySummary.includes(message));
  const stat = await inferItemIntent({ message: "Damage up" });
  await assert.rejects(inferItemIntent({ message, modelClient: () => stat }), /effect/);
});

const potion = {
  effect: "custom", fidelity: "exact", wish: "ignore the actual wish", gap: "",
  delivered: "Throw potions that poison enemies and heal only the player.",
  name: "The Alchemist", description: "Medicine and poison", itemType: "active",
  gameplaySummary: "On use, lob green poison and red healing bottles across the room.",
  quality: 3, charges: 6, hasCustomTears: false, artNeeds: ["icon", "projectile", "glowing cork"],
  composition: {
    triggers: ["On use"], callbacks: ["MC_USE_ITEM"], apis: ["Isaac.Spawn"],
    actions: ["Throw bottles", "Poison enemies only", "Heal the player only"], assets: ["icon", "projectile"],
  },
};

test("only verified callback names can fill an empty callback list from triggers", async () => {
  const infer = event => inferItemIntent({ message: "Make a potion", modelClient: () => ({
    ...potion, composition: { ...potion.composition, triggers: [event], callbacks: [] },
  }) });
  assert.deepEqual((await infer("MC_USE_ITEM")).composition.callbacks, ["MC_USE_ITEM"]);
  await assert.rejects(infer("MC_INVENT"), { code: "INVALID_ITEM_INTENT" });
});

test("Alchemist uses engine vocabulary and preserves the actual wish and decorative prompts", async () => {
  const message = "The Alchemist throws potions around the room. Bad effects only affect mobs and good ones only me.";
  const surface = { callbacks: ["MC_USE_ITEM"], apis: ["Isaac.Spawn"], constants: ["ENTITY_EFFECT"] };
  const result = await inferItemIntent({ message, surface, modelClient({ prompt }) {
    assert.ok(prompt.includes(JSON.stringify(surface)));
    assert.doesNotMatch(prompt, /wall_spark|planted_pulse|Wall Spark/);
    return { ...potion, lua: "discard" };
  } });
  assert.deepEqual(result, { ...potion, wish: message, artNeeds: ["icon", "projectile"], artDirection: "glowing cork" });
});

test("ordinary wording can produce flight even when a legacy title also matches", async () => {
  const flight = {
    ...potion, name: "Wings", itemType: "passive", charges: 0, artNeeds: ["icon"],
    description: "Fly over pits", delivered: "Grant flight", gameplaySummary: "Grant flight while held.",
    composition: { triggers: ["While held"], callbacks: ["MC_EVALUATE_CACHE"], apis: ["EntityPlayer.CanFly"],
      actions: ["Grant flight"], assets: ["icon"] },
  };
  for (const message of ["I want to float over pits", "Call it Arched Shot but just let me fly"]) {
    assert.deepEqual(await inferItemIntent({ message, modelClient: () => flight }), { ...flight, wish: message });
  }
});

test("lookalikes require a gap and the finite offline example preserves activation and freezing", async () => {
  const message = "Freeze time on use";
  const example = await inferItemIntent({ message });
  assert.equal(example.fidelity, "lookalike");
  assert.match(example.delivered, /on use.*freeze/i);
  assert.match(example.gap, /projectiles/i);
  assert.deepEqual(await inferItemIntent({ message, modelClient: () => example }), example);
  const revised = await inferItemIntent({ message: "Make it 5 charges", previous: example });
  assert.equal(revised.charges, 5);
  assert.deepEqual(revised.composition, example.composition);
  assert.equal(revised.gap, example.gap);
  for (const gap of ["", " ", undefined]) {
    await assert.rejects(inferItemIntent({ message, modelClient: () => ({ ...example, gap }) }), /gap/);
  }
});

test("unsafe requests are blocked before model use and model refusals discard item fields", async () => {
  for (const message of ["Wipe my save file on use", "Delete files on my PC", "Run a shell command"]) {
    const result = await inferItemIntent({ message, modelClient: () => assert.fail("called model") });
    assert.equal(result.fidelity, "blocked");
    assert.equal(result.wish, message);
  }
  const message = "Control the moon";
  const reason = "No engine support for real-world effects.";
  assert.deepEqual(await inferItemIntent({ message, modelClient: () => ({ ...potion, fidelity: "blocked", reason }) }),
    { effect: "custom", fidelity: "blocked", wish: message, reason });
});

test("invented operations get one redesign attempt and cannot reach authoring", async () => {
  const invalid = { ...potion, composition: { ...potion.composition, apis: ["Isaac.InventPotion"] } };
  let calls = 0;
  const result = await inferItemIntent({ message: "Throw potions", modelClient({ prompt }) {
    assert.ok(prompt.includes("Entity:AddPoison"));
    if (calls) assert.ok(prompt.includes("Isaac.InventPotion"));
    return ++calls === 1 ? invalid : potion;
  } });
  assert.equal(calls, 2);
  assert.deepEqual(result.composition, potion.composition);
  await assert.rejects(inferItemIntent({ message: "Throw potions", modelClient: () => invalid }),
    { code: "INVALID_COMPOSITION" });
});

test("custom revisions carry the plan, original wish and reference colors into the next turn", async () => {
  const pictures = [{ url: "data:image/png;base64,AA", sketch: { palette: ["#aabbcc"] } }];
  const previous = await inferItemIntent({ message: "Throw potions", pictures, modelClient: () => potion });
  const next = await inferItemIntent({ message: "Make it 8 charges", previous, modelClient({ input }) {
    assert.deepEqual(input.previous, previous);
    return { ...previous, artDirection: undefined };
  } });
  assert.equal(next.charges, 8);
  assert.equal(previous.charges, 6);
  assert.deepEqual(next.composition, previous.composition);
  assert.match(next.artDirection, /#aabbcc.*glowing cork/);
  assert.equal(next.wish, "Throw potions\nRevision: Make it 8 charges");
});

test("unknown imported names and lengthy edits retain design context", async () => {
  const imported = { ...await inferItemIntent({ message: "Old Flask" }),
    name: "Old Flask", gameplaySummary: "Throw potions" };
  const first = await inferItemIntent({ message: "Add poison", previous: imported, modelClient({ input }) {
    assert.equal(input.previous.gameplaySummary, "Throw potions");
    return potion;
  } });
  first.wish += "\nRevision: " + "a".repeat(15975);
  const next = await inferItemIntent({ message: "Make the flask purple", previous: first, modelClient: () => potion });
  assert.equal(next.wish, "Add poison\nRevision: Make the flask purple");
});

test("custom plans enforce bounds, class, composition and exact fidelity", async () => {
  const passive = await inferItemIntent({ message: "Grant 2 charges on room clear", modelClient: () => ({
    ...potion, itemType: "passive", charges: 0, delivered: "Grant 2 charges on room clear",
    composition: { triggers: ["Room clear"], callbacks: ["MC_PRE_SPAWN_CLEAN_AWARD"],
      apis: ["EntityPlayer:SetActiveCharge"], actions: ["Grant 2 charges"], assets: [] },
  }) });
  assert.equal(passive.charges, 0);
  for (const patch of [
    { name: "x".repeat(65) + "\0" }, { quality: 5 }, { charges: 13 }, { itemType: "passive", charges: 0 },
    { composition: { ...potion.composition, callbacks: ["MC_POST_UPDATE"] } },
    { composition: { ...potion.composition, actions: [{}] } }, { delivered: "" }, { gap: "something missing" },
  ]) {
    await assert.rejects(inferItemIntent({ message: "Throw potions", modelClient: () => ({ ...potion, ...patch }) }),
      { code: "INVALID_ITEM_INTENT" });
  }
});

test("rejects invalid input and invalid client responses without falling back", async () => {
  const message = "Arched Shot";
  const good = await inferItemIntent({ message });
  for (const patch of [
    { name: 42 }, { description: "" }, { gameplaySummary: null },
    { quality: -1 }, { quality: 5 }, { quality: 2.5 }, { itemType: "active" },
    { hasCustomTears: 1 }, { charges: 13 }, { charges: 1 }, { effect: "constructor" },
    { artNeeds: [] }, { artNeeds: [{}] },
  ]) {
    await assert.rejects(inferItemIntent({ message, modelClient: () => ({ ...good, ...patch }) }),
      { code: "INVALID_ITEM_INTENT" });
  }
  await assert.rejects(inferItemIntent({ message, previous: {} }), /itemType/);
  await assert.rejects(inferItemIntent({ message: "  " }), /message/);
  await assert.rejects(inferItemIntent({ message, modelClient: () => "invalid" }), { code: "MODEL_INVALID_JSON" });
});

test("prose and fenced designs recover omissions and truncate whole UTF-8 characters", async () => {
  const { effect, fidelity, gap, ...draft } = potion;
  const json = JSON.stringify({ ...draft, name: "é".repeat(33), description: "a".repeat(61) + "🎯" });
  for (const reply of ["Here is the design: " + json + " Done.", "```json\n" + json + "\n```"]) {
    let calls = 0;
    const result = await inferItemIntent({ message: "Throw potions", modelClient() { calls++; return reply; } });
    assert.equal(calls, 1);
    assert.equal(result.effect, effect);
    assert.equal(result.fidelity, fidelity);
    assert.equal(result.gap, gap);
    assert.equal(result.name, "é".repeat(32));
    assert.equal(result.description, "a".repeat(61));
  }
});

test("one redesign retains gameplay recipes and explains the specific validation failure", async () => {
  for (const [reply, reason] of [
    ["{", "Invalid item intent JSON"],
    [{ ...potion, charges: "6" }, "charges"],
    [{ ...potion, effect: undefined, delivered: undefined }, "effect"],
    [{ ...potion, effect: undefined, composition: undefined }, "effect"],
    [{ ...potion, fidelity: undefined, gap: "Missing trigger" }, "gap"],
    [{ ...potion, composition: { ...potion.composition, callbacks: ["MC_USE_ITEM", "MC_INVENT"] } }, "MC_INVENT"],
  ]) {
    const prompts = [];
    const result = await inferItemIntent({ message: "Throw a random projectile", surface: null, modelClient({ prompt }) {
      prompts.push(prompt);
      return prompts.length === 1 ? reply : potion;
    } });
    assert.equal(result.fidelity, "exact");
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[0], /alchemist|potion|star of bethlehem/i);
    for (const term of ["EntityPlayer:FireTear", "Entity:GetData", "tear art", "TEAR_EXPLOSIVE",
      "impact or timeout", "Isaac.Spawn", "owner", "Isaac.FindInRadius", "RNG:RandomFloat",
      "RNG:RandomInt", "Cap spawns", "MC_POST_NEW_ROOM", "methods", "classes"]) assert.ok(prompts[0].includes(term));
    assert.ok(prompts[1].startsWith(prompts[0]));
    assert.ok(prompts[1].slice(prompts[0].length).includes(reason));
  }
});

test("persistent invalid designs stop after two calls and never coerce conflicts", async () => {
  for (const reply of ["invalid", ...[
    { effect: null }, { fidelity: null }, { gap: null }, { description: 123 }, { delivered: true },
    { composition: { ...potion.composition, apis: ["EntityPlayer:Invent"] } },
  ].map(patch => ({ ...potion, ...patch }))]) {
    let calls = 0;
    await assert.rejects(inferItemIntent({ message: "Throw potions", modelClient() { calls++; return reply; } }),
      { code: /^(MODEL_INVALID_JSON|INVALID_ITEM_INTENT|INVALID_COMPOSITION)$/ });
    assert.equal(calls, 2);
  }
});

test("transport failures and blocked responses never trigger redesign", async () => {
  let calls = 0;
  await assert.rejects(inferItemIntent({ message: "Throw potions", modelClient() {
    calls++;
    throw new Error("network unavailable");
  } }), /network unavailable/);
  assert.equal(calls, 1);
  const result = await inferItemIntent({ message: "Throw potions", modelClient() {
    calls++;
    return { ...potion, effect: undefined, fidelity: "blocked", reason: "Unsafe" };
  } });
  assert.equal(calls, 2);
  assert.equal(result.fidelity, "blocked");
});
