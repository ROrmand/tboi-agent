import assert from "node:assert/strict";
import test from "node:test";
import { assertSketch } from "./plan-sketch.mjs";

const blank = { shapes: [], connections: [] };
const trigger = { id: "use", kind: "trigger", x: 110, y: 80, label: "On use" };
const part = { id: "wheel", kind: "part", x: 450, y: 90, label: "Spin wheel" };
const effect = { id: "payout", kind: "effect", x: 790, y: 150, label: "Drop coins" };
const text = { id: "note", kind: "text", x: 300, y: 350, label: "Clockwise" };
const pen = { id: "outline", kind: "pen", points: [[0, 0], [120, 200], [960, 540]] };
const arrow = { id: "direction", kind: "arrow", points: [[200, 240], [300, 260]] };
const link = { from: "use", to: "wheel" };
const sketch = {
  shapes: [trigger, part, effect, text, pen, arrow],
  connections: [link, { from: "wheel", to: "payout" }],
};

test("blank and populated sketch JSON round-trip without normalization", () => {
  for (const original of [blank, sketch]) {
    const copy = JSON.parse(JSON.stringify(original));
    assert.equal(assertSketch(copy), copy);
    assert.deepEqual(copy, original);
  }
});

test("sketch rejects malformed records, IDs, labels and geometry", () => {
  for (const invalid of [null, [], {}, { shapes: [] }, { ...blank, picture: "data:" },
    { ...blank, shapes: {} }, { ...blank, connections: null }]) {
    assert.throws(() => assertSketch(invalid), /Invalid sketch/);
  }
  for (const shape of [null, {}, { ...part, extra: {} }, { ...part, kind: "unknown" },
    { ...part, id: "../wheel" }, { ...part, id: "constructor" }, { ...part, id: "con" },
    { ...part, x: NaN }, { ...part, y: Infinity }, { ...part, x: -1 }, { ...part, y: 541 },
    { ...text, label: " " }, { ...text, label: "a\nb" }, { ...text, label: {} },
    { ...text, label: "x".repeat(65) }, { ...pen, points: [] }, { ...pen, points: [[0, "7"]] },
    { ...pen, points: [[961, 50]] }, { ...pen, points: [[1, 2, 3]] }, { ...arrow, points: [[0, 0]] }]) {
    assert.throws(() => assertSketch({ ...blank, shapes: [shape] }), /Invalid sketch/);
  }
  assert.throws(() => assertSketch({ ...blank, shapes: [part, part] }), /Duplicate/);
});

test("links use distinct, existing typed shapes and unique directed pairs", () => {
  for (const bad of [null, {}, { ...link, id: "link" }, { ...link, from: "missing" },
    { ...link, to: "use" }, { ...link, to: "outline" }, { ...link, from: "note" }, link]) {
    assert.throws(() => assertSketch({ ...sketch, connections: [link, bad] }), /Invalid sketch/);
  }
});

test("limits apply to the whole sketch including points across strokes", () => {
  assert.throws(() => assertSketch({ ...blank, shapes: Array(257).fill(part) }), /256 shapes/);
  assert.throws(() => assertSketch({ ...sketch, connections: Array(257).fill(link) }), /256 connections/);
  const stroke = { ...pen, points: Array(8192).fill([0, 1]) };
  assert.throws(() => assertSketch({ ...blank, shapes: [stroke, arrow] }), /Too many/);
});
