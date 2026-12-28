const openSections = new WeakMap();

// Each mount edits a private draft. The host replaces both panels after a commit.
export function controls(root, name, plan, onChange) {
  const draft = structuredClone(plan);
  const doc = root.ownerDocument;
  function element(parent, tag, text, css) {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (css) node.className = css;
    parent.append(node);
    return node;
  }
  const panel = element(root, "div", undefined, `edit-controls ${name}`);
  const row = parent => element(parent, "div", undefined, "edit-row");
  function group(parent, title) {
    const box = element(parent, "fieldset");
    element(box, "legend", title);
    return box;
  }
  function details(parent, key, title) {
    if (!openSections.has(root)) openSections.set(root, new Set());
    const open = openSections.get(root);
    const box = element(parent, "details");
    element(box, "summary", title);
    box.open = open.has(key);
    box.addEventListener("toggle", () => {
      if (box.open) open.add(key);
      else open.delete(key);
    });
    return box;
  }
  function button(parent, text, action, disabled = false) {
    const node = element(parent, "button", text);
    node.type = "button";
    node.disabled = disabled;
    node.addEventListener("click", action);
    return node;
  }
  function field(parent, title, value, change, { options, optional, ...attrs } = {}) {
    const label = element(parent, "label", title);
    const input = element(label, options ? "select" : "input");
    if (options) {
      for (const option of options) {
        const [key, text] = Array.isArray(option) ? option : [option, option.replaceAll("_", " ")];
        element(input, "option", text).value = key;
      }
    } else if (typeof value === "boolean") {
      input.type = "checkbox";
      input.checked = value;
    } else if (typeof value === "number") {
      input.type = "number";
      input.step = "any";
    }
    Object.assign(input, attrs);
    input.value = value ?? "";
    input.addEventListener("change", () => {
      if (input.type === "checkbox") return change(input.checked);
      if (input.type !== "number") return change(input.value);
      if (input.value === "" && input.placeholder) return change(undefined);
      if (input.value === "" || !Number.isFinite(Number(input.value))) {
        input.value = value ?? "";
        return;
      }
      change(Number(input.value));
    });
    return input;
  }
  function commit(edit, rename) {
    edit();
    onChange(structuredClone(draft), rename);
  }
  function property(parent, title, object, key, attrs) {
    return field(parent, title, object[key], value => commit(() => {
      if (value === undefined || (value === "" && attrs?.optional)) delete object[key];
      else object[key] = value;
    }), attrs);
  }
  function messages(parent, issues) {
    if (!issues.length) return;
    const list = element(parent, "ul", undefined, "edit-issues");
    list.setAttribute("role", "status");
    for (const issue of issues) element(list, "li", issue.message);
  }
  return { draft, panel, element, row, group, details, button, field, property, messages, commit,
    destroy: () => panel.remove() };
}

const effects = {
  stat_boost: { stat: "damage", amount: 1 },
  heal: { amount: 1 },
  give_pickup: { pickup: "coin", amount: 1 },
  damage_radius: { radius: 80, damage: 10 },
  status_radius: { radius: 80, status: "freeze", duration: 60 },
  custom_lua: { summary: "Describe the effect", apis: [] },
};
const choices = {
  stat: ["damage", "speed"],
  pickup: ["coin", "bomb", "key"],
  status: ["freeze", "poison", "slow"],
};
const ids = list => list.map(node => node.id);
const outcomes = seq => seq.decisions.flatMap(decision => decision.outcomes);
const clip = id => ({ id, loop: false, frames: [{ ref: 0, delay: 2 }] });

function freshId(prefix, taken) {
  let id = prefix;
  for (let i = 2; taken.includes(id); i++) id = `${prefix}_${i}`;
  return id;
}

export function mountInspector(root, { plan, sequenceId, selection, issues = [], onChange, onSelect }) {
  const ui = controls(root, "edit-inspector", plan, onChange);
  const { draft, panel, element, row, group, button, field, property, messages, commit } = ui;
  const { sequences, parts, effects: blocks, layout } = draft;
  const seq = sequences.find(s => s.id === sequenceId) ?? sequences[0];
  if (!seq) {
    element(panel, "p", "Add a sequence to start editing.");
    return { destroy: ui.destroy };
  }
  const nodes = { trigger: [seq], part: parts, cue: seq.cues, decision: seq.decisions, effect: blocks };
  const selected = nodes[selection?.kind]?.find(n => n.id === selection.id);
  const kind = selected ? selection.kind : "trigger";
  const node = selected ?? seq;
  const taken = ids([...parts, ...blocks, ...sequences,
    ...sequences.flatMap(s => [...s.cues, ...s.decisions, ...outcomes(s)])]);
  const nextId = prefix => freshId(prefix, taken);
  const options = Object.entries(nodes).flatMap(([type, items]) =>
    items.map(n => [`${type}:${n.id}`, `${type} · ${n.id}`]));
  field(panel, "Selected node", `${kind}:${node.id}`, value => onSelect(...value.split(":")), { options });
  const add = row(panel);
  const newCue = () => ({ id: nextId("cue"), tick: 0 });
  function create(type, item) {
    commit(() => {
      nodes[type].push(item);
      if (type === "effect") {
        if (!seq.cues.length) seq.cues.push(newCue());
        seq.bindings.push({ cue: kind === "cue" ? node.id : seq.cues[0].id, effect: item.id });
      }
    });
    onSelect(type, item.id);
  }
  button(add, "+ Part", () => create("part", {
    id: nextId("part"), role: "overlay", size: [32, 32], pivot: [16, 16], description: "New part",
    source: "placeholder", locked: false, clips: [clip("idle")],
  }), parts.length >= 8);
  button(add, "+ Cue", () => create("cue", newCue()), seq.cues.length >= 16);
  button(add, "+ Decision", () => create("decision", { id: nextId("decision"), outcomes: [
    { id: nextId("heads"), weight: 50 }, { id: nextId("tails"), weight: 50 },
  ] }));
  button(add, "+ Effect", () => create("effect", {
    id: nextId("effect"), kind: "heal", params: { ...effects.heal },
  }), blocks.length >= 16);
  messages(panel, issues.filter(issue => issue.nodeId === node.id));

  function identifier(parent, item, used, rename) {
    const input = field(parent, "ID", item.id, value => {
      if (value === item.id) return;
      if (!/^[a-z][a-z0-9_]{0,31}$/.test(value) || used.includes(value) ||
          /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype)$/.test(value) ||
          (item === node && kind === "part" && (value === "icon" || value.includes("save")))) {
        input.setCustomValidity("Use a unique, non-reserved lowercase ID of 1–32 letters, digits or underscores, starting with a letter.");
        input.reportValidity();
        return;
      }
      const move = kind !== "part" ? undefined : item === node
        ? { from: item.id, part: value } : { from: item.id, part: node.id, clip: value };
      commit(() => {
        rename(item.id, value);
        item.id = value;
      }, move);
      if (item === node) onSelect(kind, value);
    });
    input.addEventListener("input", () => input.setCustomValidity(""));
  }
  function renameNode(old, id) {
    if (Object.hasOwn(layout, old)) {
      layout[id] = layout[old];
      delete layout[old];
    }
    for (const part of parts) if (part.parent === old) part.parent = id;
    for (const s of sequences) {
      for (const track of s.tracks) {
        if (track.part === old) track.part = id;
        if (track.target === old) track.target = id;
      }
      for (const binding of s.bindings) if (binding[kind] === old) binding[kind] = id;
    }
  }
  function removeOutcome(id) {
    seq.bindings = seq.bindings.filter(b => b.outcome !== id);
    for (const part of parts) {
      if (!part.slots) continue;
      delete part.slots[id];
      if (!Object.keys(part.slots).length) delete part.slots;
    }
  }
  function removeNode() {
    commit(() => {
      nodes[kind].splice(nodes[kind].indexOf(node), 1);
      delete layout[node.id];
      if (kind === "decision") for (const o of node.outcomes) removeOutcome(o.id);
      for (const part of parts) {
        if (part.parent !== node.id) continue;
        part.role = "overlay";
        delete part.parent;
        for (const s of sequences) for (const t of s.tracks) if (t.part === part.id) delete t.orbit;
      }
      for (const s of sequences) {
        s.bindings = s.bindings.filter(b => b[kind] !== node.id);
        s.tracks = s.tracks.filter(t => t.part !== node.id);
        for (const track of s.tracks) if (track.target === node.id) delete track.target;
      }
    });
    onSelect("trigger", seq.id);
  }
  const main = group(panel, kind);
  const top = row(main);
  if (kind !== "trigger") identifier(top, node, taken, renameNode);
  if (kind === "trigger") {
    property(top, "Start on", seq, "trigger", {
      options: ["on_use", "on_fire", "on_hit", "on_kill", "on_room_enter", "on_room_clear"],
    });
    property(top, "Duration (ticks)", seq, "duration", { min: 1, max: 300, step: 1 });
    property(top, "On interrupt", seq, "onInterrupt", { options: ["cancel", "finish_now"] });
  } else if (kind === "cue") {
    field(top, "When", node.event ?? "tick", when => commit(() => {
      delete node.tick;
      delete node.event;
      if (when === "tick") node.tick = 0;
      else node.event = when;
    }), { options: ["tick", "impact"] });
    if (!node.event) property(top, "Tick", node, "tick", { min: 0, max: seq.duration, step: 1 });
  } else if (kind === "effect") {
    field(top, "Kind", node.kind, value => commit(() => {
      node.kind = value;
      node.params = structuredClone(effects[value]);
    }), { options: Object.keys(effects) });
    const params = row(main);
    for (const key of Object.keys(node.params)) {
      if (key === "apis") {
        field(main, "APIs (comma separated)", node.params.apis.join(", "), value => commit(() => {
          node.params.apis = value.split(",").map(api => api.trim()).filter(Boolean);
        }));
      } else {
        const label = key === "amount" && node.kind === "heal" ? "Half hearts" : key;
        property(params, label, node.params, key, { options: choices[key] });
      }
    }
  } else if (kind === "decision") {
    const list = node.outcomes;
    const total = list.reduce((sum, o) => sum + o.weight, 0);
    element(top, "strong", `${total} / 100`, total === 100 ? "" : "edit-error");
    for (const outcome of list) {
      const line = row(main);
      identifier(line, outcome, taken, (old, id) => {
        for (const b of seq.bindings) if (b.outcome === old) b.outcome = id;
        for (const part of parts) {
          if (part.slots?.[old] === undefined) continue;
          part.slots[id] = part.slots[old];
          delete part.slots[old];
        }
      });
      property(line, "Weight", outcome, "weight", { min: 1, max: 100 });
      button(line, "Remove", () => commit(() => {
        list.splice(list.indexOf(outcome), 1);
        list[0].weight += outcome.weight;
        removeOutcome(outcome.id);
      }), list.length <= 1).setAttribute("aria-label", `Remove outcome ${outcome.id}`);
    }
    const actions = row(main);
    button(actions, "+ Outcome", () => commit(() => {
      const largest = list.reduce((a, b) => a.weight >= b.weight ? a : b);
      const weight = Math.max(1, Math.floor(largest.weight / 2));
      largest.weight -= weight;
      const id = nextId("outcome");
      list.push({ id, weight });
      for (const t of seq.tracks) {
        if (t.target !== node.id) continue;
        const part = parts.find(p => p.id === t.part);
        if (part) (part.slots ??= {})[id] = 0;
      }
    }), !list.some(o => o.weight >= 2));
    button(actions, "Even weights", () => commit(() => {
      list.forEach((o, i) => { o.weight = Math.floor(100 / list.length) + Number(i < 100 % list.length); });
    }));
  } else if (kind === "part") {
    field(top, "Role", node.role, role => commit(() => {
      node.role = role;
      if (role === "attached") node.parent = parts.find(p => p !== node)?.id;
      else {
        delete node.parent;
        for (const s of sequences) for (const t of s.tracks) if (t.part === node.id) delete t.orbit;
      }
    }), { options: ["overlay", "attached", "world", "projectile", "burst"] });
    if (node.role === "attached") {
      property(top, "Parent", node, "parent", { options: [["", "Choose part"], ...ids(parts.filter(p => p !== node))] });
    }
    property(main, "Art description", node, "description");
    const size = row(main);
    for (const [i, title] of ["Width", "Height"].entries()) {
      property(size, title, node.size, i, { min: 8, max: 128, step: 1 });
    }
    property(size, "Pivot X", node.pivot, 0);
    property(size, "Pivot Y", node.pivot, 1);
    const art = row(main);
    property(art, "Source", node, "source", { options: ["placeholder", "generated", "imported"] });
    property(art, "Lock art", node, "locked");
    const slots = sequences.flatMap(outcomes);
    if (slots.length) {
      const angles = row(group(panel, "Slot angles · clockwise from twelve"));
      for (const { id } of slots) {
        field(angles, id, node.slots?.[id], value => commit(() => {
          if (value !== undefined) (node.slots ??= {})[id] = value;
          else if (node.slots) {
            delete node.slots[id];
            if (!Object.keys(node.slots).length) delete node.slots;
          }
        }), { type: "number", step: "any", placeholder: "None" });
      }
    }
    const clips = group(panel, "Clips");
    function replaceClip(old, id) {
      for (const s of sequences) {
        for (const ref of [...s.tracks, ...s.bindings]) {
          if (ref.part === node.id && ref.clip === old) ref.clip = id;
        }
      }
    }
    for (const c of node.clips) {
      const line = row(clips);
      identifier(line, c, ids(node.clips), replaceClip);
      property(line, "Loop", c, "loop");
      button(line, "Remove clip", () => commit(() => {
        node.clips.splice(node.clips.indexOf(c), 1);
        replaceClip(c.id, node.clips[0].id);
      }), node.clips.length <= 1);
      const frames = ui.details(clips, `${node.id}/${c.id}`,
        `${c.frames.length} frames · ${c.frames.reduce((n, f) => n + f.delay, 0)} ticks`);
      for (const [i, frame] of c.frames.entries()) {
        const entry = row(frames);
        property(entry, `Frame ${i + 1} ref`, frame, "ref", { min: 0, max: 31, step: 1 });
        property(entry, "Delay (ticks)", frame, "delay", { min: 1, step: 1 });
        button(entry, "Remove frame", () => commit(() => c.frames.splice(i, 1)), c.frames.length <= 1);
      }
      button(frames, "+ Frame", () => commit(() => c.frames.push({ ref: c.frames.length, delay: 2 })), c.frames.length >= 32);
    }
    button(clips, "+ Clip", () => commit(() => node.clips.push(clip(freshId("clip", ids(node.clips))))), node.clips.length >= 6);
  }

  const links = group(panel, "Connections");
  const destinations = [
    ...blocks.map(e => [e.id, `Effect · ${e.id}`]),
    ...parts.flatMap(p => p.clips.map(c => [`${p.id}/${c.id}`, `Play · ${p.id} / ${c.id}`])),
  ];
  function connect(binding, destination) {
    delete binding.part;
    delete binding.clip;
    delete binding.effect;
    if (destination.includes("/")) [binding.part, binding.clip] = destination.split("/");
    else binding.effect = destination;
  }
  const matching = seq.bindings.filter(b => kind === "trigger" || b[kind] === node.id ||
    (kind === "decision" && node.outcomes.some(o => o.id === b.outcome)));
  for (const b of matching) {
    const line = row(links);
    property(line, "Cue", b, "cue", { options: ids(seq.cues) });
    field(line, "Action", b.effect ?? `${b.part}/${b.clip}`, value => commit(() => connect(b, value)), { options: destinations });
    property(line, "Outcome", b, "outcome", { optional: true, options: [["", "Always"], ...ids(outcomes(seq))] });
    button(line, "×", () => commit(() => seq.bindings.splice(seq.bindings.indexOf(b), 1)))
      .setAttribute("aria-label", `Disconnect ${b.cue} from ${b.effect ?? b.part}`);
  }
  if (!seq.cues.length || !destinations.length) {
    element(links, "p", !seq.cues.length ? "Add a cue to connect an action." : "Add a part or effect to connect this cue.");
  } else {
    button(links, "+ Connection", () => commit(() => {
      const b = { cue: kind === "cue" ? node.id : seq.cues[0].id };
      if (kind === "decision") b.outcome = node.outcomes[0].id;
      const target = kind === "part" ? `${node.id}/${node.clips[0].id}` : kind === "effect" ? node.id : destinations[0][0];
      connect(b, target);
      seq.bindings.push(b);
    }));
  }
  if (kind !== "trigger") button(panel, `Remove ${kind}`, removeNode).className = "edit-delete";
  return { destroy: ui.destroy };
}
