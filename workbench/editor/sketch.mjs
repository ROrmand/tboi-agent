import {
  assertSketch, labelLimit, nodeKinds, pointLimit, sketchHeight, sketchWidth,
} from "../../bridge/plan-sketch.mjs";

const colors = { trigger: "#f9d68d", part: "#a8d8cb", effect: "#f6b5a9" };
const hints = {
  select: "Drag to move. Select a shape to edit its label or delete it.",
  pen: "Draw on the paper. Switch to Select to move or delete a stroke.",
  text: "Click the paper to add a note, then type its label.",
  arrow: "Drag an arrow anywhere, or pick two shapes to link them.",
  trigger: "Click to place a trigger. Label it with what starts the action.",
  part: "Click to place a part. Label it with what appears.",
  effect: "Click to place an effect. Label it with what happens.",
};
const ink = "#38291f";
const accent = "#942f25";
const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
const title = word => word[0].toUpperCase() + word.slice(1);

function bounds(shape) {
  if (!shape.points) {
    const [w, h] = shape.kind === "text" ? [114, 28] : [90, 40];
    return [shape.x - w, shape.y - h, shape.x + w, shape.y + h];
  }
  let left = sketchWidth, top = sketchHeight, right = 0, bottom = 0;
  for (const [x, y] of shape.points) {
    left = Math.min(x, left);
    top = Math.min(y, top);
    right = Math.max(x, right);
    bottom = Math.max(y, bottom);
  }
  return [left, top, right, bottom];
}

function move(shape, dx, dy) {
  const [left, top, right, bottom] = bounds(shape);
  dx = clamp(dx, -left, sketchWidth - right);
  dy = clamp(dy, -top, sketchHeight - bottom);
  if (!shape.points) return { ...shape, x: shape.x + dx, y: shape.y + dy };
  return { ...shape, points: shape.points.map(([x, y]) => [x + dx, y + dy]) };
}

// Shorten each end to the edge of its card so the arrowhead remains visible.
function endpoints(shapes, link) {
  const a = shapes.find(shape => shape.id === link.from);
  const b = shapes.find(shape => shape.id === link.to);
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.min(.5, 92 / Math.abs(dx), 42 / Math.abs(dy));
  return [[a.x + dx * t, a.y + dy * t], [b.x - dx * t, b.y - dy * t]];
}

function nearLine(points, [x, y]) {
  return points.some(([x1, y1], i) => {
    const [x2, y2] = points[i + 1] ?? points[i];
    const dx = x2 - x1, dy = y2 - y1;
    const t = clamp(((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy || 1), 0, 1);
    return Math.hypot(x - x1 - t * dx, y - y1 - t * dy) <= 9;
  });
}

function cardAt(shapes, [x, y], nodesOnly = false) {
  return shapes.findLast(shape => {
    if (shape.points || (nodesOnly && shape.kind === "text")) return false;
    const [left, top, right, bottom] = bounds(shape);
    return x >= left && x <= right && y >= top && y <= bottom;
  });
}

function hit({ shapes, connections }, point) {
  return cardAt(shapes, point) ??
    connections.findLast(link => nearLine(endpoints(shapes, link), point)) ??
    shapes.findLast(shape => shape.points && nearLine(shape.points, point));
}

function stroke(ctx, points, arrow, selected) {
  ctx.strokeStyle = selected ? accent : ink;
  ctx.lineWidth = selected ? 5 : 3;
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (const point of points) ctx.lineTo(...point);
  if (arrow) {
    const [[x, y], [u, v]] = points;
    const angle = Math.atan2(v - y, u - x);
    for (const offset of [-.5, .5]) {
      ctx.moveTo(u, v);
      ctx.lineTo(u - 14 * Math.cos(angle + offset), v - 14 * Math.sin(angle + offset));
    }
  }
  ctx.stroke();
}

function drawLabel(ctx, shape, selected) {
  const { kind, label, x, y } = shape;
  const [left, top, right, bottom] = bounds(shape);
  const note = kind === "text";
  if (!note || selected) {
    ctx.beginPath();
    ctx.roundRect(left, top, right - left, bottom - top, kind === "trigger" ? 26 : 10);
    ctx.fillStyle = note ? "#fff3c9" : colors[kind];
    ctx.fill();
    ctx.strokeStyle = selected ? accent : ink;
    ctx.lineWidth = selected ? 4 : 2;
    ctx.stroke();
  }
  ctx.fillStyle = ink;
  if (!note) {
    ctx.font = 'bold 13px "Segoe UI", sans-serif';
    ctx.fillText(kind.toUpperCase(), x, label ? y - 23 : y);
  }
  if (!label) return;
  ctx.font = '600 19px "Segoe UI", sans-serif';
  const width = right - left - 22;
  const center = note ? y : y + 9;
  if (ctx.measureText(label).width <= width) {
    ctx.fillText(label, x, center, width);
  } else {
    const chars = [...label];
    let split = Math.ceil(chars.length / 2);
    for (let i = 0; i < chars.length / 4; i++) {
      if (chars[split + i] === " ") { split += i; break; }
      if (chars[split - i] === " ") { split -= i; break; }
    }
    ctx.fillText(chars.slice(0, split).join(""), x, center - 11, width);
    ctx.fillText(chars.slice(split).join("").trimStart(), x, center + 11, width);
  }
}

function paint(canvas, { shapes, connections }, selected) {
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, sketchWidth, sketchHeight);
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const shape of shapes) {
    if (shape.points) stroke(ctx, shape.points, shape.kind === "arrow", shape === selected);
  }
  for (const link of connections) stroke(ctx, endpoints(shapes, link), true, link === selected);
  for (const shape of shapes) {
    if (!shape.points) drawLabel(ctx, shape, shape === selected);
  }
}

function replaceShape(sketch, previous, next) {
  return { ...sketch, shapes: sketch.shapes.map(shape => shape === previous ? next : shape) };
}

export function mountSketch(root, { sketch = { shapes: [], connections: [] }, onChange }) {
  assertSketch(sketch);
  const document = root.ownerDocument;
  function element(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }
  function button(text, run) {
    const el = element("button", "", text);
    el.type = "button";
    el.onclick = run;
    return el;
  }
  function sheet() {
    const el = element("canvas");
    el.width = sketchWidth;
    el.height = sketchHeight;
    return el;
  }

  const panel = element("div", "item-sketch");
  const tools = element("div", "sketch-tools");
  const canvas = sheet();
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "Item sketch drawing area");
  const hint = element("p", "sketch-hint");
  hint.setAttribute("role", "status");
  const inspector = element("div", "sketch-selection");
  const label = element("input");
  label.maxLength = labelLimit;
  label.placeholder = "Select a shape to edit its label";
  label.setAttribute("aria-label", "Shape label");
  const detail = element("strong");
  const remove = button("Delete", deleteSelection);
  const past = [], future = [];
  const undo = button("Undo", () => restore(past, future));
  const redo = button("Redo", () => restore(future, past));
  const buttons = new Map();
  for (const name of Object.keys(hints)) {
    const el = button(title(name), () => choose(name));
    el.dataset.tool = name;
    buttons.set(name, el);
    tools.append(el);
  }
  tools.append(undo, redo);
  inspector.append(detail, label, remove);
  panel.append(tools, hint, canvas, inspector);
  root.replaceChildren(panel);

  let tool = "select", selected, gesture, source;
  function refresh(message) {
    for (const [name, el] of buttons) el.setAttribute("aria-pressed", String(tool === name));
    canvas.dataset.tool = tool;
    hint.textContent = message ?? (source ? "Pick the destination shape. Esc cancels." : hints[tool]);
    undo.disabled = !past.length;
    redo.disabled = !future.length;
    remove.disabled = !selected;
    detail.textContent = selected ? title(selected.kind ?? "connection") : "Label";
    label.disabled = selected?.label === undefined;
    label.value = selected?.label ?? "";
    paint(canvas, sketch, source ?? selected);
  }

  function choose(name, selection) {
    gesture = source = undefined;
    selected = selection;
    tool = name;
    refresh();
  }

  function commit(next, selection, mode = "select") {
    try {
      assertSketch(next);
    } catch (error) {
      refresh(error.message);
      return;
    }
    past.push(sketch);
    if (past.length > 40) past.shift();
    future.length = 0;
    sketch = next;
    choose(mode, selection);
    onChange(sketch);
  }

  function restore(stack, other) {
    if (!stack.length) return;
    other.push(sketch);
    sketch = stack.pop();
    choose("select");
    onChange(sketch);
  }

  function deleteSelection() {
    if (!selected) return;
    commit({
      shapes: sketch.shapes.filter(shape => shape !== selected),
      connections: sketch.connections.filter(link =>
        link !== selected && link.from !== selected.id && link.to !== selected.id),
    });
  }

  function editLabel() {
    label.focus();
    label.select();
  }
  label.onchange = () => {
    const value = label.value.trim();
    if (!selected || selected.label === undefined) return;
    if (value === selected.label || (!value && selected.kind === "text")) {
      label.value = selected.label;
      return;
    }
    const next = { ...selected, label: value };
    commit(replaceShape(sketch, selected, next), next);
  };
  panel.onkeydown = event => {
    if (event.isComposing) return;
    if (event.target === label) {
      if (event.key === "Escape") label.value = selected.label;
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        canvas.focus();
      }
      return;
    }
    if (event.key === "Escape") choose("select");
    if (event.target !== canvas || gesture) return;
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      deleteSelection();
    }
    if (event.key === "Enter" && !label.disabled) editLabel();
  };

  function point(event) {
    const rect = canvas.getBoundingClientRect();
    return [
      clamp(Math.round((event.clientX - rect.left) * sketchWidth / rect.width), 0, sketchWidth),
      clamp(Math.round((event.clientY - rect.top) * sketchHeight / rect.height), 0, sketchHeight),
    ];
  }

  function addShape(fields) {
    let number = 1;
    while (sketch.shapes.some(shape => shape.id === fields.kind + number)) number++;
    const shape = { id: fields.kind + number, ...fields };
    commit({ ...sketch, shapes: [...sketch.shapes, shape] }, shape, shape.points ? tool : "select");
    if (selected === shape && !shape.points) editLabel();
  }

  canvas.onpointerdown = event => {
    if (event.button !== 0 || gesture) return;
    // Keep the browser's default mouse focus from stealing focus back from a new label.
    event.preventDefault();
    canvas.focus();
    const start = point(event);
    if (tool === "select") {
      selected = hit(sketch, start);
      refresh();
      if (!selected?.id) return;
    } else if (tool === "text" || nodeKinds.includes(tool)) {
      const [x, y] = start;
      addShape(move({ kind: tool, x, y, label: tool === "text" ? "Text" : "" }, 0, 0));
      return;
    } else if (tool === "arrow") {
      source ??= cardAt(sketch.shapes, start, true);
    }
    canvas.setPointerCapture(event.pointerId);
    gesture = { pointerId: event.pointerId, start, points: [start] };
  };

  function drag(event, finish) {
    if (gesture?.pointerId !== event.pointerId) return;
    const { start, points } = gesture;
    const end = point(event);
    if (finish) gesture = undefined;
    if (tool === "select") {
      const dx = end[0] - start[0], dy = end[1] - start[1];
      const moved = move(selected, dx, dy);
      const next = replaceShape(sketch, selected, moved);
      if (!finish) paint(canvas, next, moved);
      else if (dx || dy) commit(next, moved);
      else refresh();
      return;
    }
    if (tool === "arrow") {
      const target = cardAt(sketch.shapes, end, true);
      if (finish && source && target) {
        if (target === source) return refresh();
        const link = { from: source.id, to: target.id };
        commit({ ...sketch, connections: [...sketch.connections, link] }, link, "arrow");
        return;
      }
      if (finish && Math.hypot(end[0] - start[0], end[1] - start[1]) < 5) {
        refresh("Drag to draw an arrow, or start on a trigger, part or effect.");
        return;
      }
      points[1] = end;
    } else {
      const [x, y] = points.at(-1);
      if (points.length < pointLimit && Math.hypot(x - end[0], y - end[1]) >= 2) points.push(end);
    }
    if (finish) addShape({ kind: tool, points });
    else {
      paint(canvas, sketch, source);
      stroke(canvas.getContext("2d"), points, tool === "arrow", true);
    }
  }

  canvas.onpointermove = event => drag(event, false);
  canvas.onpointerup = event => drag(event, true);
  canvas.onpointercancel = canvas.onlostpointercapture = event => {
    if (gesture?.pointerId === event.pointerId) choose(tool);
  };
  refresh();

  return {
    destroy() { panel.remove(); },
    picture() {
      const image = sheet();
      paint(image, sketch);
      const ctx = image.getContext("2d");
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#fff8eb";
      ctx.fillRect(0, 0, sketchWidth, sketchHeight);
      return image.toDataURL("image/png");
    },
  };
}
