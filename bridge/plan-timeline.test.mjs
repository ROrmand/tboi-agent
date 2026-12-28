import test from "node:test";
import assert from "node:assert/strict";
import { evaluateTimeline } from "./plan-timeline.mjs";

const idle = { id: "idle", loop: true, frames: [{ ref: 0, delay: 1 }] };
const wheelPlan = {
  parts: [
    {
      id: "wheel", role: "overlay", slots: { red: 0, black: 180, green: 300 },
      clips: [idle, {
        id: "spin", loop: true,
        frames: [{ ref: 4, delay: 2 }, { ref: 1, delay: 1 }, { ref: 4, delay: 3 }],
      }],
    },
    { id: "ball", role: "attached", parent: "wheel", clips: [idle] },
    {
      id: "flash", role: "burst",
      clips: ["red", "black", "green"].map(id => ({
        id, loop: false, frames: [{ ref: 5, delay: 2 }, { ref: 3, delay: 1 }],
      })),
    },
  ],
  sequences: [{
    id: "play", duration: 78,
    tracks: [
      {
        part: "wheel", clip: "spin", start: 0, target: "payout",
        keyframes: [{ tick: 0, offset: [0, -48] }, { tick: 60, rotation: 1080, easing: "ease_out" }],
      },
      {
        part: "ball", clip: "idle", start: 0, orbit: { radius: 24, turns: 3 },
        keyframes: [{ tick: 0 }, { tick: 60 }],
      },
    ],
    decisions: [{ id: "payout", outcomes: [
      { id: "red", weight: 50 }, { id: "black", weight: 40 }, { id: "green", weight: 10 },
    ] }],
    cues: [{ id: "spin_start", tick: 0 }, { id: "landed", tick: 60 }, { id: "finished", tick: 78 }],
    bindings: [
      { cue: "landed", outcome: "red", effect: "boost" },
      { cue: "landed", outcome: "black", effect: "coins" },
      { cue: "landed", outcome: "green", effect: "heal" },
      ...["red", "black", "green"].map(outcome => ({ cue: "landed", outcome, part: "flash", clip: outcome })),
    ],
  }],
};

test("wheel playback uses entry delays, repeated references and a loop relative to clip start", () => {
  assert.deepEqual(evaluateTimeline(wheelPlan, 0), {
    parts: [
      { id: "wheel", clip: "spin", frame: 0, ref: 4, x: 0, y: -48, rotation: 0, scale: 1, opacity: 1 },
      { id: "ball", clip: "idle", frame: 0, ref: 0, x: 0, y: -72, rotation: 0, scale: 1, opacity: 1 },
    ],
    cues: ["spin_start"], effects: [], outcomes: { payout: "red" },
  });
  assert.deepEqual(Array.from({ length: 7 }, (_, tick) => {
    const { frame, ref } = evaluateTimeline(wheelPlan, tick).parts[0];
    return [frame, ref];
  }), [[0, 4], [0, 4], [1, 1], [2, 4], [2, 4], [2, 4], [0, 4]]);
});

test("the selected slot adjusts the destination before easing, and each payout fires once", () => {
  const original = structuredClone(wheelPlan);
  for (const [payout, rotation, effect] of [["red", 1080, "boost"], ["black", 900, "coins"], ["green", 780, "heal"]]) {
    const at = tick => evaluateTimeline(wheelPlan, tick, { outcomes: { payout } });
    const [wheel, ball] = at(30).parts;
    assert.equal(wheel.rotation, rotation * 0.75);
    assert.equal(ball.x, 24);
    assert.ok(Math.abs(ball.y + 48) < 1e-10);
    assert.equal(ball.rotation, 0);
    const states = Array.from({ length: 80 }, (_, tick) => at(tick));
    assert.deepEqual(states.flatMap(state => state.cues), ["spin_start", "landed", "finished"]);
    assert.deepEqual(states.flatMap(state => state.effects), [effect]);
    assert.equal(states[59].parts.length, 2);
    assert.deepEqual(states[60].cues, ["landed"]);
    assert.deepEqual(states[60].effects, [effect]);
    for (const tick of [60, 77]) {
      const [wheel, ball, flash] = states[tick].parts;
      assert.equal(wheel.rotation, rotation);
      assert.deepEqual([ball.x, ball.y], [0, -72]);
      assert.equal(flash.clip, payout);
      assert.equal(flash.frame, tick === 60 ? 0 : 1);
    }
    assert.deepEqual(states[78], { parts: [], cues: ["finished"], effects: [], outcomes: { payout } });
    assert.deepEqual(states[79].parts, []);
  }
  assert.deepEqual(wheelPlan, original);
});

test("sparse absolute keys clamp and inherit, and attachment chains only inherit translation", () => {
  const plan = {
    parts: [
      { id: "tip", role: "attached", parent: "ball", clips: [idle] },
      wheelPlan.parts[1], wheelPlan.parts[0],
    ],
    sequences: [{
      duration: 20, decisions: [], cues: [], bindings: [],
      tracks: [
        { part: "tip", clip: "idle", start: 2, end: 18, keyframes: [{ tick: 3, offset: [2, 3] }] },
        { part: "ball", clip: "idle", start: 2, end: 18, orbit: { radius: 8, turns: 1 } },
        { part: "wheel", clip: "idle", start: 2, end: 18, keyframes: [
          { tick: 4, offset: [4, 10], scale: 2, easing: "ease_out" },
          { tick: 8, rotation: 90, opacity: 0 },
          { tick: 12, offset: [12, 2], scale: 4, opacity: 1, easing: "ease_out" },
        ] },
      ],
    }],
  };
  const at = tick => evaluateTimeline(plan, tick).parts;
  assert.deepEqual(at(1), []);
  assert.deepEqual(at(2)[2], at(4)[2]);
  assert.equal(at(6)[2].rotation, 45);
  assert.equal(at(6)[2].opacity, 0.5);
  const [tip, ball, wheel] = at(10);
  assert.deepEqual(wheel, { id: "wheel", clip: "idle", frame: 0, ref: 0, x: 10, y: 4, rotation: 90, scale: 3.5, opacity: 0.75 });
  assert.equal(ball.x, 2);
  assert.equal(tip.x, 4);
  assert.ok(Math.abs(tip.y - 7) < 1e-10);
  assert.deepEqual([tip.rotation, tip.scale, tip.opacity], [0, 1, 1]);
  assert.deepEqual(at(17)[2], at(12)[2]);
  assert.deepEqual(at(18), []);
});

test("impact and timed bindings can be sampled out of order and restart clips at the cue", () => {
  const plan = structuredClone(wheelPlan);
  plan.sequences.push({
    id: "shot", duration: 12, decisions: [],
    tracks: [{ part: "wheel", clip: "idle", start: 0 }],
    cues: [{ id: "hit", event: "impact" }, { id: "stop", tick: 9 }, { id: "end", tick: 12 }],
    bindings: [
      { cue: "stop", part: "wheel", clip: "idle" },
      { cue: "hit", part: "wheel", clip: "spin" },
      { cue: "hit", effect: "coins" },
      { cue: "end", effect: "heal" },
    ],
  });
  const at = tick => evaluateTimeline(plan, tick, { sequenceId: "shot", impactTick: 5 });
  assert.deepEqual(at(12), { parts: [], cues: ["end"], effects: ["heal"], outcomes: {} });
  assert.equal(at(10).parts[0].clip, "idle");
  assert.equal(at(7).parts[0].frame, 1);
  assert.deepEqual(at(7).effects, []);
  assert.deepEqual(at(5).cues, ["hit"]);
  assert.deepEqual(at(5).effects, ["coins"]);
  assert.equal(at(5).parts[0].clip, "spin");
  assert.equal(at(5).parts[0].frame, 0);
  assert.equal(at(4).parts[0].clip, "idle");
  assert.deepEqual(evaluateTimeline(plan, 5, { sequenceId: "shot" }), at(4));
});
