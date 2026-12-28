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

const nodeHeight = 50;
const row = 66;

function route(from, to) {
  if (from.x === to.x) {
    const x = from.x, a = from.y + nodeHeight / 2, b = to.y + nodeHeight / 2;
    if (to.y - from.y === row) return `M${x + from.w / 2} ${from.y + nodeHeight}V${to.y}`;
    return `M${x} ${a}C${x - 21} ${a} ${x - 21} ${b} ${x} ${b}`;
  }
  const forward = from.x < to.x;
  const x1 = forward ? from.x + from.w : from.x, y1 = from.y + nodeHeight / 2;
  const x2 = forward ? to.x : to.x + to.w, y2 = to.y + nodeHeight / 2;
  const mid = (x1 + x2) / 2;
  return `M${x1} ${y1}C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`;
}

export function mountMap(root, { plan, sequenceId, images = {}, onSelect, onMove, issues = [] }) {
  const doc = root.ownerDocument;
  const sequence = sequenceId === undefined ? plan.sequences[0] : plan.sequences.find(s => s.id === sequenceId);
  const { tracks, decisions, bindings } = sequence;
  const nodes = new Map(), edges = [];
  const warnings = Array.isArray(issues) ? issues : [...issues.errors, ...issues.warnings];
  function svg(tag, attrs = {}, text = "") {
    const node = doc.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    node.textContent = text;
    return node;
  }
  const panel = doc.createElement("div");
  panel.className = "plan-map";
  const diagram = svg("svg", { role: "group", "aria-label": "Item connections" });
  const lines = svg("g", { "aria-hidden": true });
  diagram.append(lines);
  panel.append(diagram);

  function add(kind, item, column, title, detail) {
    const { id } = item;
    const w = [126, 115, 142][column];
    const group = svg("g", { role: "button", tabindex: 0, "data-kind": kind, "data-id": id, "aria-pressed": false });
    const problem = warnings.filter(issue => issue.nodeId === id).map(issue => issue.message).join(" ");
    const description = [kind, id, title, detail, problem].filter(Boolean).join(" · ");
    group.setAttribute("aria-label", description);
    group.append(svg("title", {}, description), svg("rect", { width: w, height: nodeHeight, rx: 6 }));
    const left = kind === "part" ? 40 : 10;
    if (kind === "part") {
      group.append(svg("image", { x: 7, y: 12, width: 26, height: 26, href: partThumbnail(doc, images, item) }));
    }
    const meta = svg("text", { x: left, y: 17, class: "map-detail" }, shorten(detail, Math.floor((w - left) / 7)));
    group.append(meta, svg("text", { x: left, y: 36 }, shorten(title, Math.floor((w - left) / 8))));
    if (problem) {
      group.append(svg("circle", { cx: w - 3, cy: 3, r: 9 }), svg("text", { x: w - 5, y: 8, class: "map-alert" }, "!"));
    }
    function select() {
      for (const node of nodes.values()) node.group.setAttribute("aria-pressed", node.group === group);
      onSelect?.(kind, id);
    }
    group.addEventListener("click", select);
    group.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        select();
      }
    });
    diagram.append(group);
    nodes.set(id, { group, item, column, meta, w });
  }
  add("trigger", sequence, 0, name(sequence.trigger), "Trigger");
  for (const decision of decisions) add("decision", decision, 0, name(decision.id), "Decision");
  for (const part of plan.parts) {
    const follow = !tracks.some(t => t.part === part.id) && bindings.some(b => b.part === part.id);
    add("part", part, follow ? 2 : 0, name(part.id), part.role);
  }
  for (const cue of sequence.cues.toSorted((a, b) => (a.tick ?? Infinity) - (b.tick ?? Infinity))) {
    add("cue", cue, 1, name(cue.id), `Cue · ${cue.event ?? "t" + cue.tick}`);
  }
  for (const effect of plan.effects) {
    const links = bindings.filter(b => b.effect === effect.id);
    const outcome = links.length === 1 && links[0].outcome;
    add("effect", effect, 2, effectValue(effect), outcome ? `Effect · ${name(outcome)}` : name(effect.id));
  }

  // Center the three lanes independently. Explicit layout positions take precedence.
  const lanes = [0, 1, 2].map(column => [...nodes.values()].filter(node => node.column === column));
  const rows = Math.max(...lanes.map(lane => lane.length));
  let xMin = 0, yMin = 0, xMax = 472, yMax = rows * row + 8;
  for (const lane of lanes) {
    for (const [index, node] of lane.entries()) {
      const position = plan.layout?.[node.item.id];
      node.x = position?.[0] ?? [21, 176, 316][node.column];
      node.y = position?.[1] ?? 12 + (index + (rows - lane.length) / 2) * row;
      xMin = Math.min(xMin, node.x - 21);
      yMin = Math.min(yMin, node.y - 12);
      xMax = Math.max(xMax, node.x + node.w + 14);
      yMax = Math.max(yMax, node.y + nodeHeight + 12);
      node.group.setAttribute("transform", `translate(${node.x} ${node.y})`);
    }
  }
  diagram.setAttribute("viewBox", `${xMin} ${yMin} ${xMax - xMin} ${yMax - yMin}`);
  function connect(from, to, outcome) {
    if (!nodes.has(from) || !nodes.has(to)) return;
    const path = svg("path", { d: route(nodes.get(from), nodes.get(to)) });
    lines.append(path);
    edges.push({ from, to, outcome, path });
  }
  for (const decision of decisions) connect(sequence.id, decision.id);
  for (const track of tracks) {
    const parent = nodes.get(track.part)?.item.parent;
    connect(track.target ?? parent ?? sequence.id, track.part);
  }
  for (const cue of sequence.cues) {
    connect(sequence.id, cue.id);
    for (const decision of decisions) {
      if (bindings.some(b => b.cue === cue.id && decision.outcomes.some(o => o.id === b.outcome))) {
        connect(decision.id, cue.id);
      }
    }
  }
  for (const binding of bindings) connect(binding.cue, binding.effect ?? binding.part, binding.outcome);
  // Keep the coordinate system fixed during a drag. One release is one undo step.
  if (onMove) for (const [id, node] of nodes) {
    const { group, x, y } = node;
    let drag;
    function move(left, top) {
      node.x = left;
      node.y = top;
      group.setAttribute("transform", `translate(${left} ${top})`);
      for (const { from, to, path } of edges) if (from === id || to === id) {
        path.setAttribute("d", route(nodes.get(from), nodes.get(to)));
      }
    }
    group.addEventListener("pointerdown", event => {
      if (event.button !== 0 || drag) return;
      group.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, scale: diagram.getScreenCTM().a };
    });
    group.addEventListener("pointermove", event => {
      if (event.pointerId !== drag?.id) return;
      const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
      if (Math.hypot(dx, dy) < 4) return move(x, y);
      move(Math.round(x + dx / drag.scale), Math.round(y + dy / drag.scale));
    });
    group.addEventListener("pointerup", event => {
      if (event.pointerId !== drag?.id) return;
      drag = undefined;
      if (node.x !== x || node.y !== y) onMove(id, [node.x, node.y]);
    });
    group.addEventListener("lostpointercapture", () => {
      if (drag) move(x, y);
      drag = undefined;
    });
  }
  for (const issue of warnings) {
    if (!nodes.has(issue.nodeId)) continue;
    const message = doc.createElement("p");
    message.textContent = `! ${name(issue.nodeId)} · ${issue.message}`;
    panel.append(message);
  }
  root.replaceChildren(panel);

  function highlight(state) {
    const active = new Set([sequence.id, ...state.parts.map(part => part.id), ...state.cues, ...state.effects]);
    const chosen = new Set(Object.values(state.outcomes));
    const branch = new Set();
    for (const decision of decisions) {
      const pick = decision.outcomes.find(o => chosen.has(o.id));
      if (pick) {
        active.add(decision.id);
        nodes.get(decision.id).meta.textContent = `◆ ${shorten(name(pick.id), 9)} · ${pick.weight}%`;
      }
    }
    for (const { from, to, outcome, path } of edges) {
      const selected = chosen.has(outcome);
      if (selected) branch.add(to);
      path.setAttribute("data-branch", selected);
      path.setAttribute("data-active", (!outcome || selected) && active.has(from) && active.has(to));
    }
    for (const [id, node] of nodes) {
      node.group.setAttribute("data-active", active.has(id));
      node.group.setAttribute("data-branch", branch.has(id));
    }
  }
  return { highlight, destroy() { panel.remove(); } };
}
