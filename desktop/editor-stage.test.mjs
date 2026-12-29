import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { validateItemPlan } from "../bridge/item-plan.mjs";
import { mountMap } from "../workbench/editor/map.mjs";
import { mountStage } from "../workbench/editor/stage.mjs";

const sample = JSON.parse(await readFile(new URL("../content-contract/plans/casino-wheel.json", import.meta.url)));

function fixture() {
  const frames = new Map(), draws = [];
  let serial = 0, now = 0;
  const view = {
    performance: { now: () => now },
    requestAnimationFrame(callback) { frames.set(++serial, callback); return serial; },
    cancelAnimationFrame(id) { frames.delete(id); },
  };
  const context = new Proxy({
    drawImage(image, ...args) { if (image.src) draws.push([image.src, ...args]); },
    createRadialGradient() { return { addColorStop() {} }; },
  }, { get: (ctx, key) => ctx[key] ?? (() => {}) });
  function element(tag) {
    const handlers = {}, attrs = {};
    return {
      tag, ownerDocument: doc, children: [], style: {}, naturalWidth: 32,
      getContext: () => context, toDataURL: () => "data:image/png;base64,AAAA",
      cloneNode: () => element(tag),
      setAttribute(key, value) { attrs[key] = String(value); },
      getAttribute: key => attrs[key],
      addEventListener(type, callback) { handlers[type] = callback; },
      fire(type, key) {
        handlers[type]({ key, target: this, preventDefault() {}, stopPropagation() {}, ...(typeof key === "object" && key) });
      },
      setPointerCapture() {},
      getScreenCTM: () => ({ a: 2, d: 2, e: 10, f: 20 }),
      focus() { this.focused = true; },
      append(...items) { this.children.push(...items); },
      prepend(item) { this.children.unshift(item); },
      replaceChildren(...items) {
        this.children = items;
        for (const item of items) item.remove = () => this.children.splice(this.children.indexOf(item), 1);
      },
      all() { return [this, ...this.children.flatMap(child => child.all())]; },
      by(key, value) { return this.all().find(node => node.getAttribute(key) === value); },
    };
  }
  const doc = { defaultView: view, createElement: element, createElementNS: (_, tag) => element(tag) };
  return {
    stageRoot: element("div"), mapRoot: element("div"), draws, frames,
    advance(ms) {
      now += ms;
      for (const [id, callback] of [...frames]) {
        frames.delete(id);
        callback(now);
      }
    },
  };
}

test("scrubbing, choosing a payout and stepping update the same map without changing the plan", () => {
  const { stageRoot, mapRoot } = fixture();
  const plan = structuredClone(sample);
  const map = mountMap(mapRoot, { plan });
  const node = id => mapRoot.by("data-id", id);
  let last;
  const stage = mountStage(stageRoot, { plan, onTick(tick, state) {
    last = { tick, state };
    map.highlight(state);
  } });
  assert.deepEqual(last.state.cues, ["spin_start"]);
  assert.equal(node("wheel").getAttribute("data-active"), "true");
  assert.equal(node("payout_flash").getAttribute("data-active"), "false");
  const scrub = stageRoot.by("aria-label", "Preview tick");
  scrub.value = "60";
  scrub.fire("input");
  assert.deepEqual(last.state.effects, ["damage_boost"]);
  assert.equal(node("damage_boost").getAttribute("data-active"), "true");
  const picker = stageRoot.all().find(n => n.tag === "select");
  picker.value = "green";
  picker.fire("change");
  assert.equal(last.tick, 60);
  assert.equal(last.state.parts.find(part => part.id === "payout_flash").clip, "green");
  assert.deepEqual(last.state.effects, ["heal"]);
  assert.equal(node("heal").getAttribute("data-active"), "true");
  assert.equal(node("damage_boost").getAttribute("data-active"), "false");
  stageRoot.by("aria-label", "Previous tick").fire("click");
  assert.equal(last.tick, 59);
  assert.equal(node("heal").getAttribute("data-active"), "false");
  assert.equal(node("heal").getAttribute("data-branch"), "true");
  stageRoot.by("aria-label", "Next tick").fire("click");
  assert.equal(node("ball_landed").getAttribute("data-active"), "true");
  stage.seek(999);
  assert.equal(last.tick, 78);
  assert.deepEqual(last.state.parts, []);
  assert.equal(node("finished").getAttribute("data-active"), "true");
  stage.seek(-1);
  assert.equal(last.tick, 0);
  assert.deepEqual(plan, sample);
  stage.destroy();
  map.destroy();
  assert.equal(stageRoot.children.length + mapRoot.children.length, 0);
});

test("playback delivers every cue at 30 ticks per second, pauses, replays and cancels on destroy", () => {
  const { stageRoot, advance, frames } = fixture();
  const ticks = [], cues = [];
  const stage = mountStage(stageRoot, { plan: sample, onTick(tick, state) {
    ticks.push(tick);
    cues.push(...state.cues);
  } });
  const play = stageRoot.by("aria-label", "Play");
  play.fire("click");
  advance(500);
  assert.equal(ticks.at(-1), 15);
  play.fire("click");
  advance(500);
  assert.equal(ticks.at(-1), 15);
  play.fire("click");
  advance(2200);
  assert.deepEqual(ticks, Array.from({ length: 79 }, (_, i) => i));
  assert.deepEqual(cues, ["spin_start", "ball_landed", "finished"]);
  assert.equal(frames.size, 0);
  play.fire("click");
  assert.equal(ticks.at(-1), 0);
  stage.destroy();
  assert.equal(frames.size, 0);
});

test("map shows effect values, thumbnails, layout and warnings and selects nodes by mouse or keyboard", () => {
  const { mapRoot } = fixture();
  const selected = [];
  const plan = structuredClone(sample);
  plan.layout.wheel = [20, 155];
  const message = "Cue has no binding.";
  mountMap(mapRoot, { plan, issues: [{ nodeId: "finished", message }], onSelect: (...args) => selected.push(args) });
  const node = id => mapRoot.by("data-id", id);
  assert.equal(node("wheel").getAttribute("transform"), "translate(20 155)");
  assert.ok(node("wheel").all().some(n => n.tag === "image"));
  assert.ok(node("coins").all().some(n => n.textContent === "3 coins"));
  assert.ok(node("finished").getAttribute("aria-label").includes(message));
  node("spin").fire("click");
  node("coins").fire("keydown", "Enter");
  assert.deepEqual(selected, [["trigger", "spin"], ["effect", "coins"]]);
  assert.equal(node("spin").getAttribute("aria-pressed"), "false");
  assert.equal(node("coins").getAttribute("aria-pressed"), "true");
});

test("dragging a map node previews in SVG coordinates and commits once on release", () => {
  const { mapRoot } = fixture();
  const moves = [];
  const plan = structuredClone(sample);
  plan.layout.wheel = [20, 155];
  mountMap(mapRoot, { plan, onMove: (...args) => moves.push(args) });
  const node = mapRoot.by("data-id", "wheel");
  const edge = mapRoot.by("data-from", "wheel");
  const path = edge.all().find(child => child.tag === "path");
  const label = edge.all().find(child => child.tag === "text");
  const before = path.getAttribute("d");
  assert.ok(path.getAttribute("marker-end"));
  assert.equal(label.textContent, "child");
  node.fire("pointerdown", { button: 0, pointerId: 2, clientX: 20, clientY: 30 });
  node.fire("pointermove", { pointerId: 2, clientX: 100, clientY: 20 });
  assert.equal(node.getAttribute("transform"), "translate(60 150)");
  assert.notEqual(path.getAttribute("d"), before);
  assert.equal(moves.length, 0);
  node.fire("pointerup", { pointerId: 2 });
  assert.deepEqual(moves, [["wheel", [60, 150]]]);
  assert.deepEqual(plan.layout.wheel, [20, 155]);
});

test("preview prefers the referenced PNG frame over source art and ignores non-PNG URLs", () => {
  const { stageRoot, draws } = fixture();
  const plan = structuredClone(sample);
  plan.parts[0].clips[1].frames[0].ref = 7;
  const frame = "data:image/png;base64,AAAA", source = "data:image/png;base64,BBBB";
  mountStage(stageRoot, { plan, images: {
    "sources/wheel.png": source,
    "frames/wheel/spin/7.png": frame,
    "sources/ball.png": "file:///untrusted.png",
  } });
  assert.deepEqual(draws, [[frame, 0, 0, 64, 64]]);
});

function canvas(plan = sample, selection) {
  const { mapRoot } = fixture();
  const before = structuredClone(plan), changes = [], selections = [];
  let added = 0;
  mountMap(mapRoot, {
    plan, selection,
    onSelect: (...args) => selections.push(args),
    onAddSequence: () => added++,
    onChange(next) {
      assert.deepEqual(plan, before);
      assert.deepEqual(validateItemPlan(next).errors, []);
      changes.push(next);
    },
  });
  const node = id => mapRoot.by("data-id", id);
  const tool = name => mapRoot.by("data-tool", name);
  const diagram = mapRoot.by("aria-label", "Sequence canvas");
  const hint = mapRoot.by("role", "status");
  function connect(from, to) {
    tool("arrow").fire("click");
    node(from).fire("click");
    node(to).fire("keydown", "Enter");
  }
  function place(kind) {
    tool(kind).fire("click");
    diagram.fire("click", { clientX: 410, clientY: 320 });
  }
  return { mapRoot, diagram, changes, selections, node, tool, hint, connect, place, added: () => added };
}

test("canvas tools place valid, globally unique nodes and select before remount", () => {
  const ui = canvas();
  assert.equal(ui.mapRoot.by("role", "toolbar").getAttribute("aria-label"), "Sequence tools");
  ui.tool("trigger").fire("click");
  assert.equal(ui.added(), 1);
  for (const kind of ["part", "cue", "decision", "effect"]) {
    const ui = canvas();
    ui.place(kind);
    const [next] = ui.changes;
    assert.deepEqual(ui.selections, [[kind, kind]]);
    assert.deepEqual(next.layout[kind], [124, 121]);
    if (kind === "effect") assert.deepEqual(next.sequences[0].bindings.at(-1), { cue: "cue", effect: "effect" });
    const second = canvas(next);
    second.tool(kind).fire("click");
    second.diagram.fire("keydown", "Enter");
    assert.ok(second.changes[0].layout[kind + "_2"]);
  }
  const selected = canvas(sample, { kind: "cue", id: "finished" });
  selected.place("effect");
  assert.deepEqual(selected.changes[0].sequences[0].bindings.at(-1), { cue: "finished", effect: "effect" });
});

test("arrows create tracks, follow-up clips, child parts and effect bindings using only plan fields", () => {
  const ui = canvas();
  ui.connect("spin", "payout_flash");
  assert.deepEqual(ui.changes[0].sequences[0].tracks.at(-1), { part: "payout_flash", clip: "red", start: 0 });
  const follow = canvas();
  follow.connect("finished", "wheel");
  assert.deepEqual(follow.changes[0].sequences[0].bindings.at(-1), { cue: "finished", part: "wheel", clip: "idle" });
  const child = canvas();
  child.connect("ball", "payout_flash");
  assert.equal(child.changes[0].parts[2].role, "attached");
  assert.equal(child.changes[0].parts[2].parent, "ball");
  const action = canvas();
  action.connect("finished", "heal");
  assert.deepEqual(action.changes[0].sequences[0].bindings.at(-1), { cue: "finished", effect: "heal" });
  const inserted = canvas();
  inserted.connect("spin", "coins");
  const seq = inserted.changes[0].sequences[0];
  assert.deepEqual(seq.bindings.at(-1), { cue: seq.cues.at(-1).id, effect: "coins" });
  const owns = canvas();
  owns.connect("spin", "finished");
  assert.equal(owns.changes.length, 0);
  assert.deepEqual(owns.selections, [["cue", "finished"]]);
  assert.match(owns.hint.textContent, /belongs/);
});

test("a decision gates only the chosen action, preserving the other casino branches", () => {
  const ui = canvas();
  ui.connect("payout", "ball_landed");
  const [action, outcome] = ui.mapRoot.all().filter(n => n.tag === "select");
  action.value = "4";
  outcome.value = "red";
  ui.mapRoot.all().find(n => n.textContent === "Apply").fire("click");
  const expected = structuredClone(sample);
  expected.sequences[0].bindings[4].outcome = "red";
  assert.deepEqual(ui.changes, [expected]);
});

test("Escape cancels a pending arrow and Delete acts on the keyboard-focused node", () => {
  const ui = canvas();
  ui.tool("arrow").fire("click");
  ui.node("ball_landed").fire("keydown", "Enter");
  ui.mapRoot.children[0].fire("keydown", "Escape");
  assert.equal(ui.tool("select").getAttribute("aria-pressed"), "true");
  assert.equal(ui.diagram.focused, true);
  assert.deepEqual(ui.changes, []);
  ui.node("wheel").fire("click");
  ui.node("finished").fire("keydown", "Delete");
  assert.equal(ui.changes.length, 1);
  assert.ok(!ui.changes[0].sequences[0].cues.some(c => c.id === "finished"));
  assert.deepEqual(ui.changes[0].parts, sample.parts);
});

test("arrow dragging uses the drop position, rejects loops and explains invalid targets", () => {
  const plan = structuredClone(sample);
  plan.layout.coins = [500, 150];
  const ui = canvas(plan);
  ui.tool("arrow").fire("click");
  const from = ui.node("spin_start");
  const pointer = { button: 0, pointerId: 3, clientX: 640, clientY: 200 };
  from.fire("pointerdown", pointer);
  const end = { ...pointer, clientX: 1110, clientY: 360 };
  from.fire("pointermove", end);
  from.fire("pointerup", end);
  assert.deepEqual(ui.changes[0].sequences[0].bindings.at(-1), { cue: "spin_start", effect: "coins" });
  const invalid = canvas();
  for (const [from, to, reason] of [["ball", "wheel", /loop/], ["finished", "payout", /effect.*part/],
    ["spin", "wheel", /already/], ["payout", "finished", /connect this cue/i]]) {
    invalid.connect(from, to);
    assert.match(invalid.hint.textContent, reason);
  }
  assert.equal(invalid.changes.length, 0);
});

test("deletion protects the final custom effect binding, clears references and respects limits", () => {
  const plan = structuredClone(sample);
  plan.effects[0] = { id: "damage_boost", kind: "custom_lua", params: { summary: "Add a fly", apis: [] } };
  plan.layout.damage_boost = [512, 108];
  const ui = canvas(plan);
  assert.ok(ui.node("damage_boost").getAttribute("aria-label").includes("Add a fly"));
  ui.node("ball_landed").fire("click");
  ui.tool("delete").fire("click");
  assert.match(ui.hint.textContent, /another cue/);
  assert.equal(ui.changes.length, 0);
  ui.node("damage_boost").fire("click");
  ui.mapRoot.children[0].fire("keydown", "Delete");
  assert.deepEqual(ui.changes[0].layout, {});
  assert.ok(!ui.changes[0].sequences[0].bindings.some(b => b.effect === "damage_boost"));
  for (let i = 3; i < 16; i++) plan.sequences[0].cues.push({ id: "extra_" + i, tick: 1 });
  const full = canvas(plan);
  assert.equal(full.tool("cue").disabled, true);
  assert.equal(full.tool("effect").disabled, true);
  full.connect("spin", "coins");
  assert.match(full.hint.textContent, /16 cues/);
  assert.equal(full.changes.length, 0);
  full.tool("select").fire("click");
  full.node("finished").fire("click");
  assert.equal(full.tool("effect").disabled, false);
});
