import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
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
      tag, ownerDocument: doc, children: [], naturalWidth: 32,
      getContext: () => context, toDataURL: () => "data:image/png;base64,AAAA",
      cloneNode: () => element(tag),
      setAttribute(key, value) { attrs[key] = String(value); },
      getAttribute: key => attrs[key],
      addEventListener(type, callback) { handlers[type] = callback; },
      fire(type, key) { handlers[type]({ key, preventDefault() {}, ...(typeof key === "object" && key) }); },
      setPointerCapture() {},
      getScreenCTM: () => ({ a: 2 }),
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
  node.fire("pointerdown", { button: 0, pointerId: 2, clientX: 20, clientY: 30 });
  node.fire("pointermove", { pointerId: 2, clientX: 100, clientY: 20 });
  assert.equal(node.getAttribute("transform"), "translate(60 150)");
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
