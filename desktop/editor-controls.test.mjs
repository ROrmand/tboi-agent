import assert from "node:assert/strict";
import test from "node:test";
import { mountInspector } from "../workbench/editor/inspector.mjs";
import { mountTimeline } from "../workbench/editor/timeline.mjs";

function fixture() {
  const part = id => ({
    id, role: "overlay", description: "Art", source: "placeholder", locked: false,
    size: [32, 32], pivot: [16, 16], clips: [{ id: "idle", loop: true, frames: [{ ref: 0, delay: 2 }] }],
  });
  return {
    schemaVersion: 1, item: { type: "active" }, style: {}, layout: { dial: [9, 10] },
    parts: [
      { ...part("dial"), slots: { red: 0, blue: 180 } },
      { ...part("ball"), role: "attached", parent: "dial" },
    ],
    effects: [{ id: "prize", kind: "heal", params: { amount: 1 } }],
    sequences: [{
      id: "spin", trigger: "on_use", duration: 30, onInterrupt: "cancel",
      cues: [{ id: "win", tick: 12 }, { id: "hit", event: "impact" }],
      decisions: [{ id: "color", outcomes: [{ id: "red", weight: 60 }, { id: "blue", weight: 40 }] }],
      bindings: [{ cue: "win", effect: "prize", outcome: "red" }, { cue: "win", part: "dial", clip: "idle" }],
      tracks: [
        { part: "dial", clip: "idle", target: "color", start: 5, end: 25,
          keyframes: [{ tick: 6, offset: [0, -48] }, { tick: 22, rotation: 720 }] },
        { part: "ball", clip: "idle", start: 0, orbit: { radius: 24, turns: 1 } },
      ],
    }],
  };
}

function mockElement(tag) {
  const handlers = {};
  return {
    tag, children: [], ownerDocument: { createElement: mockElement },
    style: { setProperty(key, value) { this[key] = value; } },
    append(node) { node.parent = this; this.children.push(node); },
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
    addEventListener(type, handler) { handlers[type] = handler; },
    setAttribute(name, value) { this[name] = value; },
    setPointerCapture() {},
    getBoundingClientRect() { return { left: 0, width: 300 }; },
    fire(type, clientX) { handlers[type]({ clientX, button: 0, pointerId: 1 }); },
    change(value) { this.value = String(value); this.fire("change"); },
    click() { assert.ok(!this.disabled); this.fire("click"); },
    setCustomValidity(message) { this.error = message; },
    reportValidity() {},
  };
}
const tree = root => [root, ...root.children.flatMap(tree)];

function mount(kind, id, issues = [], plan = fixture()) {
  const before = structuredClone(plan);
  const root = mockElement("root");
  const changes = [], selections = [], seeks = [];
  const component = kind ? mountInspector : mountTimeline;
  const instance = component(root, {
    plan, sequenceId: "spin", selection: { kind, id }, issues,
    onChange(next) { assert.deepEqual(plan, before); changes.push(next); },
    onSelect(...pair) { selections.push(pair); },
    onSeek(tick) { seeks.push(tick); },
  });
  const find = (title, index = 0) => {
    const matches = tree(root).filter(n => n.textContent === title || n["aria-label"] === title);
    assert.ok(matches[index], `Missing control: ${title}`);
    return matches[index];
  };
  const field = (label, index) => find(label, index).children[0];
  const latest = () => changes.at(-1);
  const seq = () => latest().sequences[0];
  return { root, instance, changes, selections, seeks, find, field, latest, seq };
}

test("inspector edits the selected cue without the old node picker or connections table", () => {
  const ui = mount("cue", "hit");
  assert.equal(tree(ui.root).some(n => ["Selected node", "Connections", "+ Effect"].includes(n.textContent)), false);
  ui.field("When").change("tick");
  assert.deepEqual(ui.seq().cues[1], { id: "hit", tick: 0 });
  ui.instance.destroy();
  assert.equal(ui.root.children.length, 0);
});

test("part IDs, clips and removals keep parent, track, layout and connection references consistent", () => {
  const ui = mount("part", "dial");
  ui.field("ID").change("save_file");
  assert.ok(ui.field("ID").error);
  assert.equal(ui.changes.length, 0);
  ui.field("ID").change("wheel");
  assert.deepEqual(ui.latest().layout, { wheel: [9, 10] });
  assert.equal(ui.latest().parts[1].parent, "wheel");
  assert.equal(ui.seq().tracks[0].part, "wheel");
  assert.equal(ui.seq().bindings[1].part, "wheel");
  const edit = mount("part", "wheel", [], ui.latest());
  edit.field("ID", 1).change("roll");
  assert.equal(edit.seq().bindings[1].clip, "roll");
  assert.equal(edit.seq().tracks[0].clip, "roll");
  const remove = mount("part", "wheel", [], edit.latest());
  remove.find("Remove part").click();
  assert.deepEqual(remove.latest().layout, {});
  assert.equal(remove.latest().parts[0].role, "overlay");
  assert.deepEqual(remove.seq().tracks, [{ part: "ball", clip: "idle", start: 0 }]);
  assert.equal(remove.seq().bindings.length, 1);
});

test("cue properties edit only the chosen outcome and follow-up clip", () => {
  const plan = fixture();
  plan.parts[0].clips.push({ ...plan.parts[0].clips[0], id: "roll" });
  const ui = mount("cue", "win", [], plan);
  ui.field("Clip").change("roll");
  assert.deepEqual(ui.seq().bindings[1], { cue: "win", part: "dial", clip: "roll" });
  assert.deepEqual(ui.seq().bindings[0], plan.sequences[0].bindings[0]);
  const next = mount("cue", "win", [], ui.latest());
  next.field("Outcome").change("");
  assert.deepEqual(next.seq().bindings[0], { cue: "win", effect: "prize" });
  const unlink = mount("cue", "win", [], ui.latest());
  unlink.find("Disconnect win from prize").click();
  assert.equal(unlink.changes.length, 0);
  unlink.find("Disconnect win from dial").click();
  assert.deepEqual(unlink.seq().bindings, [plan.sequences[0].bindings[0]]);
  const effect = mount("effect", "prize");
  effect.field("Kind").change("status_radius");
  assert.deepEqual(effect.latest().effects[0].params, { radius: 80, status: "freeze", duration: 60 });
});

test("custom effect properties preserve the binding and reserve the artwork ID", () => {
  const ui = mount("effect", "prize");
  ui.field("Kind").change("custom_lua");
  const custom = mount("effect", "prize", [], ui.latest());
  custom.field("ID").change("icon");
  assert.ok(custom.field("ID").error);
  assert.equal(custom.changes.length, 0);
  custom.field("APIs (comma separated)").change(" EntityPlayer:AddBlueFlies, ");
  assert.deepEqual(custom.latest().effects[0].params.apis, ["EntityPlayer:AddBlueFlies"]);
  assert.deepEqual(custom.seq().bindings, fixture().sequences[0].bindings);
});

test("outcome edits retain slot angles and weights, deletion removes conditional bindings", () => {
  const ui = mount("decision", "color", [{ nodeId: "color", message: "Weight error" }]);
  assert.equal(ui.find("Weight error").tag, "li");
  ui.field("ID", 1).change("gold");
  assert.deepEqual(ui.latest().parts[0].slots, { gold: 0, blue: 180 });
  assert.equal(ui.seq().bindings[0].outcome, "gold");
  const add = mount("decision", "color", [], ui.latest());
  add.find("+ Outcome").click();
  assert.deepEqual(add.seq().decisions[0].outcomes.map(o => o.weight), [30, 40, 30]);
  assert.equal(add.latest().parts[0].slots.outcome, 0);
  const blocked = mount("decision", "color", [], add.latest());
  blocked.find("Remove outcome gold").click();
  assert.equal(blocked.changes.length, 0);
  const rebound = add.latest();
  rebound.sequences[0].bindings.push({ cue: "hit", effect: "prize" });
  const remove = mount("decision", "color", [], rebound);
  remove.find("Remove outcome gold").click();
  assert.deepEqual(remove.seq().decisions[0].outcomes.map(o => o.weight), [70, 30]);
  assert.equal(remove.seq().bindings.length, 2);
  assert.ok(remove.seq().bindings.every(b => !b.outcome));
  assert.deepEqual(remove.latest().parts[0].slots, { blue: 180, outcome: 0 });
});

test("timeline drags commit once, clamp to the sequence and carry absolute keyframes", () => {
  const ui = mount();
  const move = ui.find("Move clip 1 · dial / idle");
  move.fire("pointerdown", 50);
  move.fire("pointermove", 200);
  assert.equal(ui.changes.length, 0);
  assert.equal(move.parent.style.left, `${100 / 3}%`.replace("336%", "33%"));
  move.fire("pointerup", 200);
  assert.equal(ui.changes.length, 1);
  const track = ui.seq().tracks[0];
  assert.equal(track.start, 10);
  assert.equal(track.end, 30);
  assert.deepEqual(track.keyframes.map(k => k.tick), [11, 27]);
  assert.deepEqual(ui.seeks, [10]);
});

test("trim handles cannot exclude a key, canceled cue drags do not commit, and the last tick is reachable", () => {
  const ui = mount();
  const trim = ui.find("Trim end of 1 · dial / idle");
  trim.fire("pointerdown", 250);
  trim.fire("pointerup", 0);
  assert.equal(ui.seq().tracks[0].end, 23);
  const cue = mount();
  const pin = cue.find("Move cue win");
  pin.fire("pointerdown", 120);
  pin.fire("pointermove", 70);
  pin.fire("pointercancel");
  assert.equal(cue.changes.length, 0);
  assert.equal(cue.field("win").value, 12);
  pin.fire("pointerdown", 120);
  pin.fire("pointerup", 500);
  assert.deepEqual(cue.seq().cues, [{ id: "win", tick: 30 }, { id: "hit", event: "impact" }]);
  assert.deepEqual(cue.seeks, [30]);
});

test("timeline adds a key at the playhead, preserves inherited offsets and clears optional values", () => {
  const ui = mount(null, null, [{ path: "sequences[0].tracks[0].start", message: "Invalid start" }]);
  assert.equal(ui.find("Invalid start").tag, "li");
  ui.instance.setTick(14);
  ui.find("+ Keyframe").click();
  assert.deepEqual(ui.seq().tracks[0].keyframes.map(k => k.tick), [6, 14, 22]);
  const next = mount(null, null, [], ui.latest());
  next.field("Offset X", 1).change(5);
  assert.deepEqual(next.seq().tracks[0].keyframes[1].offset, [5, -48]);
  const clear = mount(null, null, [], next.latest());
  clear.field("Rotation °", 2).change("");
  assert.deepEqual(clear.seq().tracks[0].keyframes[2], { tick: 22 });
  clear.instance.destroy();
  assert.equal(clear.root.children.length, 0);
});
