import assert from "node:assert/strict";
import test from "node:test";
import { assertSketch } from "../bridge/plan-sketch.mjs";
import { mountSketch } from "../workbench/editor/sketch.mjs";

// Exercise the public component at half scale without requiring a display in CI.
function editor(sketch) {
  const changes = [];
  const elements = [];
  const document = {
    createElement(tag) {
      const draws = [];
      const ctx = {
        beginPath() {}, clearRect() {}, roundRect() {}, moveTo() {}, lineTo() {}, fill() {}, fillRect() {},
        measureText: text => ({ width: text.length * 10 }),
        stroke() { draws.push(this.strokeStyle); },
        fillText(text) { draws.push(text); },
      };
      const el = {
        tag, dataset: {}, draws,
        setAttribute() {}, append() {}, focus() {}, select() {}, setPointerCapture() {},
        remove() { this.removed = true; },
        getBoundingClientRect: () => ({ left: 20, top: 10, width: 480, height: 270 }),
        getContext: () => ctx,
        toDataURL: type => "data:" + type + ";base64,fixture",
      };
      elements.push(el);
      return el;
    },
  };
  const root = { ownerDocument: document, replaceChildren(panel) { this.panel = panel; } };
  const component = mountSketch(root, { sketch, onChange(next) { changes.push(assertSketch(next)); } });
  const canvas = elements.find(el => el.tag === "canvas");
  const label = elements.find(el => el.tag === "input");
  return {
    ...component, canvas, changes, elements, panel: root.panel,
    tool(text) {
      const button = elements.find(el => el.tag === "button" && el.textContent === text);
      assert.equal(button.type, "button");
      assert.ok(!button.disabled);
      button.onclick();
    },
    rename(text) {
      assert.ok(!label.disabled);
      label.value = text;
      label.onchange();
    },
    draw(start, end = start, cancel = false) {
      const pointer = ([x, y]) => ({
        pointerId: 1, button: 0, clientX: x / 2 + 20, clientY: y / 2 + 10, preventDefault() {},
      });
      canvas.onpointerdown(pointer(start));
      canvas.onpointermove(pointer(end));
      if (cancel) canvas.onpointercancel(pointer(end));
      else canvas.onpointerup(pointer(end));
    },
  };
}

test("typed nodes, snapped links, moving and deleting produce independent sketch snapshots", () => {
  const original = { shapes: [], connections: [] };
  const ui = editor(original);
  for (const [tool, x, name] of [["Trigger", 100, "On use"], ["Part", 420, "Wheel"], ["Effect", 800, "Heal"]]) {
    ui.tool(tool);
    ui.draw([x, 100]);
    ui.rename(name);
  }
  assert.deepEqual(original, { shapes: [], connections: [] });
  assert.equal(ui.changes[0].shapes[0].label, "");
  ui.tool("Arrow");
  ui.draw([100, 100], [420, 100]);
  ui.draw([420, 100]);
  ui.draw([800, 100]);
  const linked = ui.changes.at(-1);
  assert.deepEqual(linked.connections, [{ from: "trigger1", to: "part1" }, { from: "part1", to: "effect1" }]);
  ui.tool("Select");
  ui.draw([420, 100], [460, 230]);
  assert.equal(linked.shapes[1].y, 100);
  assert.deepEqual(ui.changes.at(-1).shapes[1], { ...linked.shapes[1], x: 460, y: 230 });
  ui.tool("Delete");
  assert.deepEqual(ui.changes.at(-1).connections, []);
  ui.tool("Undo");
  assert.deepEqual(ui.changes.at(-1).connections, linked.connections);
  ui.tool("Redo");
  assert.equal(ui.changes.at(-1).shapes.length, 2);
  ui.destroy();
  assert.ok(ui.panel.removed);
});

test("freehand, text and free arrows survive remount, export omits selection and canceled strokes", () => {
  const ui = editor();
  ui.tool("Pen");
  ui.draw([100, 150], [110, 180], true);
  assert.equal(ui.changes.length, 0);
  ui.draw([100, 150], [110, 180]);
  ui.tool("Arrow");
  ui.draw([160, 310], [410, 430]);
  ui.tool("Text");
  ui.draw([480, 230]);
  ui.rename("<draw me>");
  const saved = ui.changes.at(-1);
  assert.deepEqual(saved.shapes.map(shape => shape.kind), ["pen", "arrow", "text"]);
  assert.deepEqual(saved.shapes[0].points, [[100, 150], [110, 180]]);
  assert.deepEqual(saved.shapes[1].points, [[160, 310], [410, 430]]);
  const reopened = editor(JSON.parse(JSON.stringify(saved)));
  reopened.draw([105, 165], [-40, 165]);
  assert.deepEqual(reopened.changes.at(-1).shapes[0].points, [[0, 150], [10, 180]]);
  assert.match(reopened.picture(), /^data:image\/png;base64,/);
  const output = reopened.elements.at(-1);
  assert.ok(output.draws.includes("<draw me>"));
  assert.ok(!output.draws.includes("#942f25"));
  assert.ok(reopened.canvas.draws.includes("#942f25"));
});

test("selecting an arrow between shapes removes only that connection", () => {
  const ui = editor({
    shapes: [100, 600].map(x => ({ id: "part" + x, kind: "part", label: "", x, y: 200 })),
    connections: [{ from: "part100", to: "part600" }],
  });
  ui.draw([350, 200]);
  ui.tool("Delete");
  assert.equal(ui.changes[0].shapes.length, 2);
  assert.deepEqual(ui.changes[0].connections, []);
});
