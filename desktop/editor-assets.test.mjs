import assert from "node:assert/strict";
import test from "node:test";
import { mountArt } from "../workbench/editor/art.mjs";

const project = {
  files: { "sources/wing.png": "base", "frames/wing/flap/1.png": "second" },
  hashes: { wing: "hash" },
  plan: { style: { palette: [] }, parts: [
    { id: "wing", size: [24, 16], locked: false, clips: [
      { id: "flap", loop: true, frames: [{ ref: 0, delay: 3 }, { ref: 1, delay: 6 }] },
      { id: "rest", loop: false, frames: [{ ref: 0, delay: 2 }] },
    ] },
  ] },
};
const png = name => ({ name, type: "image/png", size: 100, url: "data:image/png;base64," + name });

function mount(options = {}) {
  const changes = [], references = [], imports = [], errors = [], generated = [];
  const timers = new Set();
  const doc = {
    defaultView: {
      FileReader: class {
        readAsDataURL(file) { this.result = file.url; this.onload(); }
      },
      setTimeout(fn, delay) {
        const timer = { fn, delay };
        timers.add(timer);
        return timer;
      },
      clearTimeout(timer) { timers.delete(timer); },
    },
    createElement(tag) {
      return {
        tag, ownerDocument: doc, checked: false, children: [], style: { setProperty() {} },
        append(...nodes) {
          for (const node of nodes) {
            if (typeof node === "string") continue;
            if (tag === "select" && !this.children.length) this.value = node.value;
            node.parent = this;
            this.children.push(node);
          }
        },
        prepend(node) { this.children.unshift(node); },
        replaceChildren(...nodes) { this.children = []; this.append(...nodes); },
        remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
        getContext() { return {}; },
        setAttribute(key, value) { this[key] = String(value); },
        removeAttribute(key) { delete this[key]; },
        click() { assert.ok(!this.disabled); return this.onclick?.(); },
        focus() {},
      };
    },
  };
  const root = doc.createElement("div");
  const instance = mountArt(root, {
    project, onChange: next => changes.push(next), onReference: url => references.push(url),
    importPng: async input => { imports.push(input); return input.images; },
    onGenerate: id => generated.push(id), onError: error => errors.push(error.message), ...options,
  });
  const tree = node => [node, ...node.children.flatMap(tree)];
  function find(name) {
    const match = tree(root).find(n => [n.textContent, n.className, n["aria-label"], n.accept].includes(name));
    assert.ok(match, "Missing " + name);
    return match;
  }
  function choose(files, reference = false) {
    const input = find(reference ? "image/png,image/jpeg,image/webp" : "image/png");
    input.files = files;
    return input.onchange();
  }
  function advance(delay) {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    assert.equal(timer.delay, delay);
    timers.delete(timer);
    timer.fn();
  }
  return { root, instance, find, choose, timers, advance, changes, references, imports, errors, generated };
}

test("empty Assets offers only chat references and reports rejected attachments without editing", async () => {
  const ui = mount({ project: null });
  ui.find("No design yet");
  assert.equal(ui.find("art-workspace").children.some(n => n.className === "art-viewer"), false);
  const picture = png("guide.png");
  await ui.choose([picture], true);
  assert.deepEqual(ui.references, [picture.url]);
  await ui.choose([{ ...picture, size: 6 * 1024 ** 2 }], true);
  assert.match(ui.errors[0], /5 MiB/);
  assert.equal(ui.references.length, 1);
  const rejected = mount({ onReference() { throw new Error("Chat is full"); } });
  rejected.find("Add asset").click();
  await rejected.choose([picture], true);
  assert.deepEqual(rejected.errors, ["Chat is full"]);
  assert.deepEqual(rejected.changes, []);
  assert.deepEqual(rejected.imports, []);
});

test("tree and strip select the same frame, while references and preview leave the project untouched", async () => {
  const ui = mount();
  assert.equal(ui.find("art-empty").hidden, false);
  assert.equal(ui.find("art-controls").hidden, true);
  ui.find("flap").click();
  ui.find("Frame 2").click();
  assert.equal(ui.find("Frame 2, 6 ticks")["aria-current"], "true");
  ui.find("Add asset").click();
  await ui.find("Use selected image").click();
  assert.deepEqual(ui.references, ["second"]);
  ui.find("Cancel").click();
  ui.find("Frame 1, 3 ticks").click();
  assert.equal(ui.find("Frame 1")["aria-current"], "true");
  ui.find("▶ Play").click();
  assert.equal(ui.find("art-preview").src, "base");
  ui.advance(100);
  assert.equal(ui.find("art-preview").src, "second");
  ui.advance(200);
  assert.equal(ui.find("art-preview").src, "base");
  ui.find("rest").click();
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.find("▶ Play").disabled, true);
  ui.find("wing").click();
  assert.equal(ui.find("art-timeline").hidden, true);
  ui.find("Paint pixels").click();
  assert.equal(ui.find("art-controls").hidden, false);
  assert.deepEqual(ui.changes, []);
  assert.deepEqual(ui.imports, []);
});

test("import routes stills and ordered animations to the selected target and locks it", async () => {
  const ui = mount({ partId: "wing" });
  ui.find("Add asset").click();
  const mode = ui.find("Still image").parent;
  mode.value = "frames";
  mode.onchange();
  const a = png("2.png"), b = png("10.png");
  await ui.choose([b, a]);
  assert.deepEqual(ui.imports[0], { images: [a.url, b.url], size: [24, 16], fit: "contain", removeBackground: false });
  assert.equal(ui.changes[0].files["frames/wing/flap/0.png"], a.url);
  assert.equal(ui.changes[0].files["frames/wing/flap/1.png"], b.url);
  assert.equal(ui.changes[0].plan.parts[0].locked, true);
  assert.equal(ui.find("Regenerate part").disabled, true);
  ui.find("Unlock").click();
  await ui.find("Regenerate part").click();
  assert.deepEqual(ui.generated, ["wing"]);
  ui.find("Item icon").click();
  ui.find("Add asset").click();
  assert.equal(mode.disabled, true);
  await ui.choose([a]);
  assert.deepEqual(ui.imports[1].size, [32, 32]);
  assert.equal(ui.changes.at(-1).files["sources/icon.png"], a.url);
  assert.equal(ui.find("Regenerate icon").disabled, true);
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(ui.references, []);
});

test("pending redraws identify the previous sprite and its new brief", () => {
  const pending = structuredClone(project);
  pending.hashes.wing = "0".repeat(64);
  pending.plan.parts[0].description = "A single blue feather";
  const ui = mount({ project: pending, partId: "wing" });
  ui.find("Pending");
  assert.match(ui.find("art-brief").textContent, /single blue feather.*previous art/);
  ui.find("Item icon").click();
  assert.equal(ui.find("art-brief").hidden, true);
});

test("one-shot playback stops after the last delay and restores the selected still", () => {
  const once = structuredClone(project);
  once.plan.parts[0].clips[0].loop = false;
  const ui = mount({ project: once, partId: "wing" });
  ui.find("▶ Play").click();
  ui.advance(100);
  ui.advance(200);
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.find("art-preview").hidden, true);
  assert.equal(ui.find("Frame 1")["aria-current"], "true");
  assert.deepEqual(ui.changes, []);
});

test("destroy cancels preview and ignores outstanding production imports and reference reads", async () => {
  const ui = mount({ partId: "wing" });
  ui.find("▶ Play").click();
  ui.instance.destroy();
  assert.equal(ui.timers.size, 0);
  assert.equal(ui.root.children.length, 0);
  for (const reference of [false, true]) {
    const pending = mount();
    pending.find("Add asset").click();
    const done = pending.choose([png("later.png")], reference);
    pending.instance.destroy();
    await done;
    assert.deepEqual(pending.changes, []);
    assert.deepEqual(pending.references, []);
    assert.deepEqual(pending.imports, []);
  }
  const started = Promise.withResolvers(), response = Promise.withResolvers();
  const importing = mount({ importPng() { started.resolve(); return response.promise; } });
  importing.find("Add asset").click();
  const done = importing.choose([png("processing.png")]);
  await started.promise;
  importing.instance.destroy();
  response.resolve(["late"]);
  await done;
  assert.deepEqual(importing.changes, []);
});
