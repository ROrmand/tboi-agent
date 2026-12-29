import { canAttach, deleteNode, freshId, nodeIds } from "./inspector.mjs";
import { partThumbnail } from "./stage.mjs";

const name = id => id.replaceAll("_", " ");
const shorten = (value, max) => value.length > max ? value.slice(0, max - 1) + "…" : value;

function effectValue({ kind, params: p }) {
  switch (kind) {
    case "stat_boost": return `${p.amount > 0 ? "+" : ""}${p.amount} ${p.stat}`;
    case "give_pickup": return `${p.amount} ${p.pickup}${p.amount === 1 ? "" : "s"}`;
    case "heal": return `+${p.amount / 2} HP`;
    case "damage_radius": return `${p.damage} dmg · r${p.radius}`;
    case "status_radius": return `${p.status} · ${p.duration}t · r${p.radius}`;
    case "custom_lua": return p.summary;
  }
}

const width = 152, height = 58, row = 102;
const coordinate = n => Math.max(-100000, Math.min(100000, Math.round(n)));
const icons = {
  select: "M5 3L19 13L12 14L8 21Z",
  trigger: "M14 2L4 14H11L10 22L20 10H13Z",
  part: "M3 7L12 2L21 7V17L12 22L3 17ZM3 7L12 12L21 7M12 12V22",
  cue: "M6 21V4Q10 1 14 4T21 4V14Q18 17 14 14T6 14",
  decision: "M12 2L22 12L12 22L2 12ZM12 15V12L9 9M12 12L15 9",
  effect: "M12 3Q13 12 21 12Q13 13 12 21Q11 13 3 12Q11 11 12 3ZM19 2V7M16.5 4.5H21.5",
  arrow: "M4 20L20 4M9 4H20V15",
  delete: "M3 6H21M9 6V3H15V6M6 6L7 21H17L18 6M10 10V17M14 10V17",
};
const tips = {
  select: "Click a box to edit it. Drag to move it. Use Arrow to connect boxes.",
  trigger: "Add a sequence with its own trigger",
  part: "Click the paper to place a part. Connect a trigger to start its motion.",
  cue: "Click the paper to place a cue. Set its timing in properties.",
  decision: "Place a decision, then draw an arrow to a cue to choose which outcome runs its action.",
  effect: "Click to place an effect. It uses the selected cue or creates a new one.",
  arrow: "Drag between nodes or select a start and end node. Esc cancels.",
  delete: "Delete the selected node",
};
const targets = {
  trigger: "Choose a part for motion, a cue, or an effect for a new cue.",
  part: "Choose another part to attach it as a child.",
  cue: "Choose an effect to apply or a part to play a clip.",
  decision: "Choose a cue, then pick which action depends on the outcome.",
  effect: "Effects end an arrow. Start from a cue or trigger instead.",
};

function insertCue(plan, seq) {
  const id = freshId("cue", nodeIds(plan));
  seq.cues.push({ id, tick: 0 });
  return id;
}

function place(plan, seq, kind, position, selected) {
  const id = freshId(kind, nodeIds(plan));
  if (kind === "part") {
    plan.parts.push({ id, role: "overlay", size: [32, 32], pivot: [16, 16], description: "New part",
      source: "placeholder", locked: false, clips: [{ id: "idle", loop: false, frames: [{ ref: 0, delay: 2 }] }] });
  } else if (kind === "cue") {
    insertCue(plan, seq);
  } else if (kind === "decision") {
    const taken = nodeIds(plan);
    seq.decisions.push({ id, outcomes: ["heads", "tails"].map(prefix => ({ id: freshId(prefix, taken), weight: 50 })) });
  } else {
    const cue = seq.cues.find(c => c.id === selected)?.id ?? insertCue(plan, seq);
    plan.effects.push({ id, kind: "heal", params: { amount: 1 } });
    seq.bindings.push({ cue, effect: id });
  }
  plan.layout[id] = position;
  return id;
}

// Each gesture edits one draft. Arrows are always derived from the plan.
function connect(plan, seq, from, to) {
  const id = to.item.id, source = from.item.id;
  const pair = `${from.kind}-${to.kind}`;
  if (pair === "trigger-cue") return "This cue already belongs to the current trigger.";
  if (pair === "part-part") {
    if (!canAttach(plan.parts, source, id)) return "That would create a loop in the part hierarchy.";
    const child = plan.parts.find(p => p.id === id);
    child.role = "attached";
    child.parent = source;
    return;
  }
  if (pair === "trigger-part") {
    if (seq.tracks.some(t => t.part === id)) return "This part already has a track. Edit it in Motion.";
    if (seq.tracks.length >= 64) return "This sequence already has 64 tracks.";
    seq.tracks.push({ part: id, clip: to.item.clips[0].id, start: 0 });
    return;
  }
  if (!["cue-part", "cue-effect", "trigger-effect"].includes(pair)) return targets[from.kind];
  if (seq.bindings.length >= 256) return "This sequence already has 256 actions.";
  if (pair === "trigger-effect" && seq.cues.length >= 16) return "All 16 cues are in use. Start from an existing cue.";
  const cue = pair === "trigger-effect" ? insertCue(plan, seq) : source;
  if (seq.bindings.some(b => b.cue === cue && b[to.kind] === id && !b.outcome)) {
    return "Already connected. Select the cue to edit this action.";
  }
  if (to.kind === "effect") seq.bindings.push({ cue, effect: id });
  else seq.bindings.push({ cue, part: id, clip: to.item.clips[0].id });
}

function route(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const x = a.x + width / 2, y = a.y + height / 2;
  if (Math.abs(dx) < width + 20 && Math.abs(dy) > height) {
    const sign = Math.sign(dy);
    if (Math.abs(dy) > row * 1.5) {
      const side = Math.min(a.x, b.x) - 30;
      return [`M${a.x} ${y}C${side} ${y} ${side} ${y + dy} ${b.x - 4} ${y + dy}`, side + 10, y + dy / 2];
    }
    return [`M${x} ${y + sign * height / 2}L${x + dx} ${y + dy - sign * (height / 2 + 4)}`,
      x + dx / 2 + 29, y + dy / 2];
  }
  const sign = Math.sign(dx) || 1;
  const start = x + sign * width / 2, end = x + dx - sign * (width / 2 + 4);
  const mid = (start + end) / 2;
  return [`M${start} ${y}C${mid} ${y} ${mid} ${y + dy} ${end} ${y + dy}`,
    mid + (end - start) * .12, y + dy * .72];
}

let markerId = 0;
const scrollPositions = new WeakMap();

export function mountMap(root, { plan, sequenceId, images = {}, issues = [], selection, onSelect, onMove, onChange, onAddSequence }) {
  const doc = root.ownerDocument;
  const sequenceIndex = Math.max(0, plan.sequences.findIndex(s => s.id === sequenceId));
  const sequence = plan.sequences[sequenceIndex];
  const { tracks, decisions, bindings } = sequence;
  const nodes = new Map(), edges = [];
  const warnings = Array.isArray(issues) ? issues : [...issues.errors, ...issues.warnings];
  let selected = selection?.id ?? sequence.id, tool, source, drag;
  function svg(tag, attrs = {}, text = "") {
    const node = doc.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    node.textContent = text;
    return node;
  }
  function element(tag, css, text) {
    const node = doc.createElement(tag);
    node.className = css;
    if (text) node.textContent = text;
    return node;
  }
  function icon(kind, attrs) {
    const image = svg("svg", { viewBox: "0 0 24 24", "aria-hidden": true, class: "map-icon", ...attrs });
    image.append(svg("path", { d: icons[kind] }));
    return image;
  }

  const panel = element("div", "sequence-map");
  const toolbar = element("div", "map-tools");
  toolbar.setAttribute("role", "toolbar");
  toolbar.setAttribute("aria-label", "Sequence tools");
  const hint = element("div", "map-hint");
  hint.setAttribute("role", "status");
  const choices = element("div", "map-gate");
  const paper = element("div", "map-paper");
  const diagram = svg("svg", { role: "group", tabindex: 0, "aria-label": "Sequence canvas", class: "map-canvas" });
  const lines = svg("g", { class: "map-lines" });
  const marker = svg("marker", { id: `map-head-${++markerId}`, markerWidth: 8, markerHeight: 8,
    refX: 7, refY: 4, orient: "auto", markerUnits: "userSpaceOnUse" });
  marker.append(svg("path", { d: "M1 1L7 4L1 7", stroke: "context-stroke", fill: "none", "stroke-width": 2 }));
  const arrowhead = `url(#map-head-${markerId})`;
  const preview = svg("path", { class: "map-preview", "marker-end": arrowhead });
  diagram.append(marker, lines, preview);
  paper.append(diagram);
  panel.append(toolbar, hint, choices, paper);
  const buttons = new Map();
  for (const kind of Object.keys(icons)) {
    const button = element("button", "map-tool");
    const label = kind[0].toUpperCase() + kind.slice(1);
    button.type = "button";
    button.title = tips[kind];
    button.setAttribute("aria-label", label);
    button.setAttribute("data-tool", kind);
    button.append(icon(kind), element("span", "", label));
    button.addEventListener("click", () => {
      if (kind === "trigger") return onAddSequence();
      if (kind === "delete") return remove();
      use(kind);
    });
    buttons.set(kind, button);
    toolbar.append(button);
  }
  toolbar.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const enabled = [...buttons.values()].filter(b => !b.disabled);
    const step = event.key === "ArrowLeft" ? -1 : 1;
    enabled[(enabled.indexOf(event.target) + step + enabled.length) % enabled.length].focus();
  });
  buttons.get("trigger").disabled = !onAddSequence || plan.sequences.length >= 4;
  buttons.get("part").disabled = !onChange || plan.parts.length >= 8;
  buttons.get("cue").disabled = !onChange || sequence.cues.length >= 16;
  buttons.get("decision").disabled = !onChange || decisions.length >= 16;
  buttons.get("arrow").disabled = !onChange;
  function use(kind) {
    tool = kind;
    source = null;
    choices.replaceChildren();
    hint.textContent = tips[kind];
    panel.setAttribute("data-mode", kind);
    for (const [key, button] of buttons) if (key !== "trigger" && key !== "delete") {
      button.setAttribute("aria-pressed", key === kind);
    }
    for (const node of nodes.values()) node.group.setAttribute("data-source", false);
    preview.setAttribute("d", "");
  }
  function mark() {
    for (const [id, node] of nodes) node.group.setAttribute("aria-pressed", selected === id);
    buttons.get("delete").disabled = !onChange || !nodes.has(selected) || selected === sequence.id;
    buttons.get("effect").disabled = !onChange || plan.effects.length >= 16 || bindings.length >= 256 ||
      (sequence.cues.length >= 16 && nodes.get(selected)?.kind !== "cue");
  }
  function select(node) {
    selected = node.item.id;
    mark();
    onSelect?.(node.kind, selected);
  }
  function remove() {
    if (!onChange || !nodes.has(selected)) return;
    const next = structuredClone(plan);
    const error = deleteNode(next, next.sequences[sequenceIndex], nodes.get(selected).kind, selected);
    if (error) return hint.textContent = error;
    select(nodes.get(sequence.id));
    onChange(next);
  }
  function placeAt(x, y) {
    const next = structuredClone(plan);
    const id = place(next, next.sequences[sequenceIndex], tool,
      [coordinate(x - width / 2), coordinate(y - height / 2)], selected);
    onSelect?.(tool, id);
    onChange(next);
  }

  function gate(from, to) {
    const actions = bindings.filter(b => b.cue === to.item.id);
    if (!actions.length) {
      hint.textContent = "Connect this cue to a part or effect first, then choose the decision outcome.";
      return;
    }
    function picker(label, options) {
      const field = element("label", "", label);
      const input = element("select", "");
      for (const [value, text] of options) {
        const option = element("option", "", text);
        option.value = value;
        input.append(option);
      }
      field.append(input);
      choices.append(field);
      return input;
    }
    hint.textContent = "Choose which action depends on the outcome. Esc cancels.";
    const action = picker("Action", actions.map(b => [bindings.indexOf(b),
      `${b.effect ?? b.part + " / " + b.clip} · ${b.outcome ?? "always"}`]));
    action.value = bindings.indexOf(actions.find(b => !b.outcome) ?? actions[0]);
    const outcome = picker("Outcome", from.item.outcomes.map(o => [o.id, name(o.id)]));
    const apply = element("button", "", "Apply");
    apply.type = "button";
    apply.addEventListener("click", () => {
      const next = structuredClone(plan);
      next.sequences[sequenceIndex].bindings[action.value].outcome = outcome.value;
      select(to);
      onChange(next);
    });
    choices.append(apply);
    action.focus();
  }
  function activate(node) {
    if (tool === "select") return select(node);
    if (tool !== "arrow") {
      hint.textContent = "Choose an empty spot on the paper.";
      return;
    }
    choices.replaceChildren();
    if (!source) {
      hint.textContent = targets[node.kind];
      if (node.kind === "effect") return;
      source = node;
      node.group.setAttribute("data-source", true);
      return;
    }
    const from = source;
    use("arrow");
    if (from.kind === "decision" && node.kind === "cue") return gate(from, node);
    const next = structuredClone(plan);
    const error = connect(next, next.sequences[sequenceIndex], from, node);
    if (error) {
      if (from.kind === "trigger" && node.kind === "cue") {
        use("select");
        select(node);
      }
      hint.textContent = error;
      return;
    }
    if (from.kind === "trigger" && node.kind === "effect") {
      onSelect?.("cue", next.sequences[sequenceIndex].cues.at(-1).id);
    } else select(from.kind === "cue" ? from : node);
    onChange(next);
  }
  function point(event) {
    const m = diagram.getScreenCTM();
    return [(event.clientX - m.e) / m.a, (event.clientY - m.f) / m.d];
  }
  diagram.addEventListener("click", event => {
    if (event.target !== diagram) return;
    if (tool === "arrow") use("arrow");
    else if (tool !== "select") placeAt(...point(event));
  });
  diagram.addEventListener("keydown", event => {
    if (event.target !== diagram || event.key !== "Enter" || tool === "select" || tool === "arrow") return;
    event.preventDefault();
    let y = 50;
    while ([...nodes.values()].some(n => Math.abs(n.x - 272) < width && Math.abs(n.y - y) < height)) y += row;
    placeAt(272 + width / 2, y + height / 2);
  });
  panel.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      cancelDrag();
      use("select");
      diagram.focus();
    } else if (event.key === "Delete" && !drag && tool === "select") {
      event.preventDefault();
      remove();
    }
  });

  function move(node, x, y) {
    node.x = x;
    node.y = y;
    node.group.setAttribute("transform", `translate(${x} ${y})`);
    for (const edge of edges) if (edge.a === node || edge.b === node) edge.draw();
  }
  function cancelDrag() {
    if (!drag) return;
    move(drag.node, drag.x, drag.y);
    drag = null;
    preview.setAttribute("d", "");
  }
  function gestures(node) {
    const { group, item } = node;
    let suppressClick = false;
    group.addEventListener("click", event => {
      if (!suppressClick || event.detail === 0) activate(node);
      suppressClick = false;
    });
    group.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate(node);
      } else if (event.key === "Delete" && tool === "select" && !drag) {
        event.preventDefault();
        event.stopPropagation();
        select(node);
        remove();
      }
    });
    group.addEventListener("pointerdown", event => {
      suppressClick = false;
      if (event.button !== 0 || drag || !(tool === "arrow" || (tool === "select" && onMove))) return;
      group.setPointerCapture(event.pointerId);
      drag = { node, id: event.pointerId, x: node.x, y: node.y, left: event.clientX, top: event.clientY };
    });
    group.addEventListener("pointermove", event => {
      if (event.pointerId !== drag?.id) return;
      const dx = event.clientX - drag.left, dy = event.clientY - drag.top;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      if (tool === "arrow") {
        const [x, y] = point(event);
        const start = source ?? node;
        hint.textContent = targets[start.kind];
        preview.setAttribute("d", `M${start.x + width / 2} ${start.y + height / 2}L${x} ${y}`);
      } else {
        const scale = diagram.getScreenCTM().a;
        move(node, coordinate(drag.x + dx / scale), coordinate(drag.y + dy / scale));
      }
    });
    group.addEventListener("pointerup", event => {
      if (event.pointerId !== drag?.id) return;
      const moved = drag.moved;
      drag = null;
      if (!moved) return;
      suppressClick = true;
      if (tool === "arrow") {
        const [x, y] = point(event);
        const end = [...nodes.values()].findLast(n => x >= n.x && x <= n.x + width && y >= n.y && y <= n.y + height);
        const start = source ?? node;
        use("arrow");
        if (!end) return hint.textContent = "Drop on a node to connect it.";
        source = start;
        activate(end);
      } else {
        select(node);
        onMove(item.id, [node.x, node.y]);
      }
    });
    for (const type of ["lostpointercapture", "pointercancel"]) group.addEventListener(type, cancelDrag);
  }

  function add(kind, item, column, title, detail) {
    const { id } = item;
    const problem = warnings.filter(issue => issue.nodeId === id).map(issue => issue.message).join(" ");
    const description = [kind, id, title, detail, problem].filter(Boolean).join(" · ");
    const group = svg("g", { role: "button", tabindex: 0, "data-kind": kind, "data-id": id, "aria-label": description });
    group.append(svg("title", {}, description), svg("rect", { width, height, rx: kind === "trigger" ? 26 : 9 }));
    const left = kind === "part" ? 44 : 14;
    if (kind === "part") {
      group.append(svg("image", { x: 8, y: 15, width: 28, height: 28, href: partThumbnail(doc, images, item) }));
    } else {
      group.append(icon(kind, { x: left, y: 8, width: 15, height: 15 }));
    }
    const meta = svg("text", { x: kind === "part" ? left : left + 19, y: 20, class: "map-detail" }, shorten(detail, 17));
    const caption = svg("text", { x: left, y: 42 }, shorten(title, kind === "part" ? 13 : 17));
    group.append(meta, caption);
    if (problem) {
      group.append(svg("circle", { cx: width - 3, cy: 3, r: 9 }), svg("text", { x: width - 5, y: 8, class: "map-alert" }, "!"));
    }
    diagram.append(group);
    const node = { group, kind, item, column, meta, caption };
    nodes.set(id, node);
    gestures(node);
  }
  add("trigger", sequence, 0, name(sequence.trigger), "Trigger");
  for (const decision of decisions) add("decision", decision, 0, name(decision.id), "Decision");
  for (const part of plan.parts) {
    const follow = !tracks.some(t => t.part === part.id) && bindings.some(b => b.part === part.id);
    add("part", part, follow ? 2 : 0, name(part.id), "Part · " + part.role);
  }
  for (const cue of sequence.cues.toSorted((a, b) => (a.tick ?? Infinity) - (b.tick ?? Infinity))) {
    add("cue", cue, 1, name(cue.id), `Cue · ${cue.event ?? "t" + cue.tick}`);
  }
  for (const effect of plan.effects) add("effect", effect, 2, effectValue(effect), "Effect · " + name(effect.id));

  const lanes = [0, 1, 2].map(column => [...nodes.values()].filter(node => node.column === column));
  const rows = Math.max(3, ...lanes.map(lane => lane.length));
  let xMin = 0, yMin = 0, xMax = 696, yMax = rows * row;
  const occupied = Object.entries(plan.layout).filter(([id]) => nodes.has(id)).map(([, pos]) => pos);
  for (const lane of lanes) {
    for (const [index, node] of lane.entries()) {
      const position = plan.layout[node.item.id];
      const x = position?.[0] ?? 32 + node.column * 240;
      let y = position?.[1] ?? 22 + (index + (rows - lane.length) / 2) * row;
      if (!position) {
        while (occupied.some(([a, b]) => Math.abs(x - a) < width + 8 && Math.abs(y - b) < height + 8)) y += row;
        occupied.push([x, y]);
      }
      xMin = Math.min(xMin, x - 32);
      yMin = Math.min(yMin, y - 22);
      xMax = Math.max(xMax, x + width + 32);
      yMax = Math.max(yMax, y + height + 22);
      move(node, x, y);
    }
  }
  diagram.setAttribute("viewBox", `${xMin} ${yMin} ${xMax - xMin} ${yMax - yMin}`);
  diagram.style.minHeight = `${Math.min(2400, (yMax - yMin) * .8)}px`;

  function link(from, to, label, outcomes = []) {
    const a = nodes.get(from), b = nodes.get(to);
    if (!a || !b) return;
    const path = svg("path", { "marker-end": arrowhead });
    const text = svg("text", { "text-anchor": "middle" }, shorten(label, 12));
    const line = svg("g", { "data-from": from, "data-to": to });
    line.append(svg("title", {}, `${from} → ${to} · ${label}`), path, text);
    lines.append(line);
    function draw() {
      const [d, x, y] = route(a, b);
      path.setAttribute("d", d);
      text.setAttribute("x", x);
      text.setAttribute("y", y + 4);
    }
    draw();
    edges.push({ a, b, from, to, outcomes, line, draw });
  }
  for (const decision of decisions) link(sequence.id, decision.id, "decide");
  for (const part of plan.parts) {
    if (part.parent) link(part.parent, part.id, "child");
    const motion = tracks.filter(t => t.part === part.id);
    for (const target of new Set(motion.map(t => t.target ?? sequence.id))) {
      link(target, part.id, target === sequence.id ? "play" : "target");
    }
  }
  for (const cue of sequence.cues) {
    link(sequence.id, cue.id, "cue");
    const actions = bindings.filter(b => b.cue === cue.id);
    for (const decision of decisions) {
      const gates = decision.outcomes.filter(o => actions.some(b => b.outcome === o.id));
      if (gates.length) link(decision.id, cue.id, gates.length === 1 ? name(gates[0].id) : "outcome", gates.map(o => o.id));
    }
    // Several outcomes can play different clips on the same part.
    for (const target of new Set(actions.map(b => b.effect ?? b.part))) {
      const links = actions.filter(b => (b.effect ?? b.part) === target);
      const outcomes = links.every(b => b.outcome) ? links.map(b => b.outcome) : [];
      const label = outcomes.length === 1 ? name(outcomes[0]) : links[0].part ? "play clip" : "apply";
      link(cue.id, target, label, outcomes);
    }
  }
  use("select");
  if (!nodes.has(selected)) selected = sequence.id;
  mark();
  root.replaceChildren(panel);
  const scroll = scrollPositions.get(root);
  if (scroll?.id === sequence.id) {
    paper.scrollLeft = scroll.left;
    paper.scrollTop = scroll.top;
  }
  // Wide glyphs in IDs and custom summaries can exceed a character-count estimate.
  for (const { caption, meta } of nodes.values()) for (const text of [caption, meta]) {
    const available = width - Number(text.getAttribute("x")) - 8;
    if (text.getComputedTextLength?.() > available) {
      text.setAttribute("textLength", available);
      text.setAttribute("lengthAdjust", "spacingAndGlyphs");
    }
  }

  function highlight(state) {
    const active = new Set([sequence.id, ...state.parts.map(part => part.id), ...state.cues, ...state.effects]);
    const chosen = new Set(Object.values(state.outcomes));
    const branch = new Set();
    for (const decision of decisions) {
      const pick = decision.outcomes.find(o => chosen.has(o.id));
      if (pick) active.add(decision.id);
      nodes.get(decision.id).meta.textContent = pick ? `${shorten(name(pick.id), 10)} · ${pick.weight}%` : "Decision";
    }
    for (const { from, to, outcomes, line } of edges) {
      const match = outcomes.some(id => chosen.has(id));
      if (match) branch.add(to);
      line.setAttribute("data-branch", match);
      line.setAttribute("data-active", (!outcomes.length || match) && active.has(from) && active.has(to));
    }
    for (const [id, node] of nodes) {
      node.group.setAttribute("data-active", active.has(id));
      node.group.setAttribute("data-branch", branch.has(id));
    }
  }
  return { highlight, destroy() {
    scrollPositions.set(root, { id: sequence.id, left: paper.scrollLeft, top: paper.scrollTop });
    panel.remove();
  } };
}
