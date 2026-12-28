import assert from "node:assert/strict";
import test from "node:test";
import sample from "../content-contract/plans/casino-wheel.json" with { type: "json" };
import { assertItemPlan, validateItemPlan } from "./item-plan.mjs";

function edit(change) {
  const plan = structuredClone(sample);
  change(plan, plan.sequences[0], plan.parts[0]);
  return plan;
}

function rejects(path, change, nodeId) {
  const plan = edit(change);
  const { valid, errors } = validateItemPlan(plan);
  assert.equal(valid, false, path);
  const issue = errors.find(error => error.path === path);
  assert.ok(issue?.message, `Expected an issue at ${path}, got ${JSON.stringify(errors)}`);
  if (nodeId) assert.equal(issue.nodeId, nodeId);
  assert.throws(() => assertItemPlan(plan), error => error.message.includes(errors[0].path));
}

test("casino sample validates without mutation and reports unbound marker cues", () => {
  const before = structuredClone(sample);
  const result = validateItemPlan(sample);
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings.map(w => w.nodeId), ["spin_start", "finished"]);
  assert.equal(assertItemPlan(sample), sample);
  assert.deepEqual(sample, before);
  const [spin] = sample.sequences;
  assert.deepEqual(spin.cues.map(cue => cue.tick), [0, 60, 78]);
  assert.equal(spin.duration, 78);
  assert.deepEqual(spin.decisions[0].outcomes.map(o => o.weight), [50, 40, 10]);
  assert.deepEqual(spin.tracks[0].keyframes[0].offset, [0, -48]);
  assert.equal(spin.tracks[1].orbit.radius, 24);
  for (const track of spin.tracks) assert.equal(track.keyframes.at(-1).tick, 60);
  for (const { id } of spin.decisions[0].outcomes) {
    const payout = spin.bindings.filter(b => b.cue === "ball_landed" && b.outcome === id);
    assert.ok(payout.some(b => b.part === "payout_flash" && b.clip === id));
    assert.ok(payout.some(b => b.effect));
  }
});

test("validation safely rejects malformed JSON shapes, unknown fields and missing requirements", () => {
  for (const input of [null, false, [], 1, "plan", undefined, new Date()]) {
    assert.equal(validateItemPlan(input).errors[0].path, "$");
  }
  rejects("schemaVersion", p => p.schemaVersion = "1");
  rejects("itemId", p => p.itemId = "external");
  rejects("layout", p => delete p.layout);
  rejects("style.palette[0]", p => p.style.palette[0] = "#ffff");
  rejects("style.description", p => p.style.description = " ");
  rejects("parts[1]", p => p.parts[1] = null);
  rejects("parts[0].clips[0].frames[0]", (p, s, w) => w.clips[0].frames = Array(1));
  rejects("parts[0].locked", (p, s, w) => w.locked = 0, "wheel");
  rejects("parts[0].source", (p, s, w) => w.source = "network");
  rejects("parts[0].clips[0].loop", (p, s, w) => delete w.clips[0].loop);
  rejects("sequences[0].onInterrupt", (p, s) => s.onInterrupt = "continue");
  rejects("sequences[0].bindings", (p, s) => s.bindings = {});
  rejects("sequences[0].tracks[0].code", (p, s) => s.tracks[0].code = "");
  rejects("layout.__proto__", p => p.layout = JSON.parse('{"__proto__":[1,2]}'));
  rejects("item.constructor", p => p.item.constructor = {});
});

test("item fields match package byte limits, quality, charges and trigger compatibility", () => {
  assertItemPlan(edit(p => p.item.name = "é".repeat(32)));
  rejects("item.name", p => p.item.name = "é".repeat(32) + "a");
  rejects("item.description", p => p.item.description = "🐈".repeat(17));
  rejects("item.name", p => p.item.name = "bad\0name");
  rejects("item.type", p => p.item.type = "trinket");
  rejects("item.quality", p => p.item.quality = 5);
  rejects("item.charges", p => p.item.charges = 13);
  rejects("item.charges", p => p.item.type = "passive");
  const passive = p => Object.assign(p.item, { type: "passive", charges: 0 });
  rejects("sequences[0].trigger", passive, "spin");
  for (const trigger of ["on_fire", "on_hit", "on_kill", "on_room_enter", "on_room_clear"]) {
    assertItemPlan(edit((p, s) => { passive(p); s.trigger = trigger; }));
  }
});

test("IDs are safe and globally unique except for part-local clip IDs", () => {
  for (const id of ["con", "prn", "lpt9", "com1", "aux", "nul", "constructor", "prototype",
    "9x", "Wheel", "a-b", "../x", "x".repeat(33), "save", "autosave_fx", "icon"]) {
    rejects("parts[0].id", (p, s, w) => w.id = id);
  }
  rejects("parts[0].clips[0].id", (p, s, w) => w.clips[0].id = "con");
  rejects("parts[0].clips[1].id", (p, s, w) => w.clips[1].id = "idle", "wheel");
  rejects("parts[1].id", p => p.parts[1].id = "wheel");
  rejects("sequences[0].id", (p, s) => s.id = "coins");
  rejects("sequences[0].decisions[0].id", (p, s) => s.decisions[0].id = "spin");
  rejects("sequences[0].decisions[0].outcomes[1].id", (p, s) => s.decisions[0].outcomes[1].id = "red");
  rejects("sequences[0].cues[0].id", (p, s) => s.cues[0].id = "green");
  assertItemPlan(edit((p, s, w) => w.clips[0].id = "save"));
});

test("part and timeline counts, dimensions, frame indices and delays are bounded", () => {
  rejects("parts", p => p.parts = Array(9).fill(p.parts[0]));
  rejects("parts[0].size[0]", (p, s, w) => w.size[0] = 7);
  rejects("parts[0].size[1]", (p, s, w) => w.size[1] = 129);
  rejects("parts[0].pivot[0]", (p, s, w) => w.pivot[0] = 65);
  rejects("parts[0].clips", (p, s, w) => w.clips = Array(7).fill(w.clips[0]));
  rejects("parts[0].clips[0].frames", (p, s, w) => w.clips[0].frames = Array(33).fill({ ref: 0, delay: 1 }));
  rejects("parts[0].clips[0].frames[0].ref", (p, s, w) => w.clips[0].frames[0].ref = 32);
  rejects("parts[0].clips[0].frames[0].delay", (p, s, w) => w.clips[0].frames[0].delay = 0);
  rejects("sequences", p => p.sequences = Array(5).fill(p.sequences[0]));
  rejects("sequences[0].duration", (p, s) => s.duration = 301);
  rejects("sequences[0].cues", (p, s) => s.cues = Array(17).fill(s.cues[0]));
  rejects("effects", p => p.effects = Array(17).fill(p.effects[0]));
});

test("atlas capacity uses whole cells and counts every repeated frame entry", () => {
  function fill(p, s, w) {
    w.size = [128, 128];
    for (const clip of w.clips) clip.frames = Array(32).fill({ ref: 31, delay: 1 });
  }
  assertItemPlan(edit(fill));
  rejects("parts[0].clips", (p, s, w) => {
    fill(p, s, w);
    w.size = [127, 127];
    w.clips.push({ id: "extra", loop: false, frames: [{ ref: 0, delay: 1 }] });
  }, "wheel");
});

test("parent links, slot keys and layout keys must resolve to appropriate nodes", () => {
  rejects("parts[1].parent", p => p.parts[1].parent = "missing", "ball");
  rejects("parts[1].parent", p => delete p.parts[1].parent);
  rejects("parts[1].parent", p => p.parts[1].parent = "ball");
  rejects("parts[0].parent", (p, s, w) => Object.assign(w, { role: "attached", parent: "ball" }));
  rejects("parts[0].parent", (p, s, w) => w.parent = "ball");
  rejects("parts[0].slots.blue", (p, s, w) => w.slots.blue = 90);
  rejects("parts[0].slots.red", (p, s, w) => w.slots.red = 360);
  rejects("layout.red", p => p.layout.red = [10, 20]);
  rejects("layout.ball[0]", p => p.layout.ball = [Infinity, 20]);
  assertItemPlan(edit(p => p.layout = { wheel: [0, 0], spin: [1, 2], payout: [3, 4], coins: [5, 6], finished: [7, 8] }));
});

test("cues require one valid event or an integer tick including the final tick", () => {
  rejects("sequences[0].cues[2].tick", (p, s) => s.cues[2].tick = 79, "finished");
  rejects("sequences[0].cues[0].tick", (p, s) => s.cues[0].tick = 1.5);
  rejects("sequences[0].cues[0]", (p, s) => s.cues[0].event = "impact");
  rejects("sequences[0].cues[0]", (p, s) => delete s.cues[0].tick);
  rejects("sequences[0].cues[0].event", (p, s) => s.cues[0] = { id: "fire", event: "fire" });
  assertItemPlan(edit((p, s) => s.cues[0] = { id: "hit", event: "impact" }));
});

test("tracks resolve clips, absolute keyframes, orbits and targeted slots", () => {
  const track = (field, change) => rejects(`sequences[0].tracks[0].${field}`, (p, s, w) => change(s.tracks[0], w));
  track("part", t => t.part = "lost");
  track("clip", t => t.clip = "green");
  track("start", t => t.start = 78);
  track("end", t => t.end = 79);
  track("end", t => Object.assign(t, { start: 10, end: 10 }));
  track("keyframes[0].tick", t => t.start = 1);
  track("keyframes[1].tick", t => t.end = 59);
  track("keyframes[1].tick", t => t.keyframes[1].tick = 0);
  track("keyframes[1].easing", t => t.keyframes[1].easing = "bounce");
  track("keyframes[1].rotation", t => t.keyframes[1].rotation = NaN);
  track("keyframes[1].scale", t => t.keyframes[1].scale = -1);
  track("keyframes[1].opacity", t => t.keyframes[1].opacity = 1.1);
  track("orbit", t => t.orbit = { radius: 5, turns: 1 });
  track("target", t => t.target = "red");
  track("target", (t, w) => delete w.slots.red);
  track("keyframes", t => delete t.keyframes);
  rejects("sequences[0].tracks[1].orbit.turns", (p, s) => s.tracks[1].orbit.turns = Infinity);
});

test("weights must be positive and total 100 per decision", () => {
  rejects("sequences[0].decisions[0].outcomes", (p, s) => s.decisions[0].outcomes[0].weight = 49, "payout");
  rejects("sequences[0].decisions[0].outcomes[0].weight", (p, s) => {
    s.decisions[0].outcomes[0].weight = 0;
    s.decisions[0].outcomes[1].weight = 90;
  }, "payout");
});

test("bindings require one complete destination, resolved references and coverage of all effects", () => {
  const binding = (field, change) => rejects(`sequences[0].bindings[0].${field}`, (p, s) => change(s.bindings[0]));
  binding("part", b => b.part = "nobody");
  binding("clip", b => delete b.clip);
  binding("clip", b => b.clip = "spin");
  binding("part", b => b.effect = "coins");
  binding("cue", b => b.cue = "missing");
  binding("outcome", b => b.outcome = "blue");
  rejects("sequences[0].bindings[3].effect", (p, s) => s.bindings[3].effect = "missing");
  rejects("effects[0]", (p, s) => s.bindings.splice(3, 1), "damage_boost");
  const unused = edit((p, s) => s.bindings = s.bindings.filter(b => b.effect));
  const { valid, warnings } = validateItemPlan(unused);
  assert.ok(valid && warnings.some(w => w.path === "parts[2]" && w.nodeId === "payout_flash"));
});

test("cues, decisions and outcomes are local to a sequence even with globally unique IDs", () => {
  const plan = edit((p, s) => p.sequences.push({
    ...s, id: "second", cues: [], decisions: [], bindings: [s.bindings[0]],
  }));
  const paths = validateItemPlan(plan).errors.map(e => e.path);
  assert.deepEqual(paths, ["sequences[1].tracks[0].target", "sequences[1].bindings[0].cue", "sequences[1].bindings[0].outcome"]);
});

test("effect parameter objects are closed and specific to their kind", () => {
  const kinds = [
    ["stat_boost", { stat: "speed", amount: 0.25 }, { stat: "luck", amount: Infinity }],
    ["heal", { amount: 1 }, { amount: 1.5 }],
    ["give_pickup", { pickup: "key", amount: 2 }, { pickup: "chest", amount: 100 }],
    ["damage_radius", { radius: 64, damage: 10 }, { radius: 0, damage: 1001 }],
    ["status_radius", { radius: 64, status: "slow", duration: 90 }, { radius: -1, status: "sleep", duration: 0 }],
    ["custom_lua", { summary: "Add a fly", apis: ["EntityPlayer:AddBlueFlies"] }, { summary: "", apis: "code" }],
  ];
  for (const [kind, params, invalid] of kinds) {
    const change = p => Object.assign(p.effects[0], { kind, params: { ...params } });
    assertItemPlan(edit(change));
    for (const [key, value] of Object.entries(invalid)) {
      rejects(`effects[0].params.${key}`, p => change(p).params[key] = value, "damage_boost");
      rejects(`effects[0].params.${key}`, p => delete change(p).params[key]);
    }
    rejects("effects[0].params.code", p => change(p).params.code = "forbidden");
  }
  rejects("effects[0].kind", p => p.effects[0].kind = "other");
});
