import { controls } from "./inspector.mjs";

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const byTick = (a, b) => a.tick - b.tick;
const ids = list => list.map(node => node.id);

// Keep keyframes in absolute ticks. Moving carries the keys, trimming stops at them.
function retime(track, end, edge, delta, duration) {
  const keys = track.keyframes ?? [];
  if (edge === "start") {
    return { start: clamp(track.start + delta, 0, Math.min(end - 1, keys[0]?.tick ?? end)) };
  }
  if (edge === "end") {
    return { end: clamp(end + delta, Math.max(track.start, keys.at(-1)?.tick ?? track.start) + 1, duration) };
  }
  const shift = clamp(delta, -track.start, duration - end);
  const result = { start: track.start + shift, end: end + shift };
  if (keys.length) result.keyframes = keys.map(key => ({ ...key, tick: key.tick + shift }));
  return result;
}

export function mountTimeline(root, { plan, sequenceId, onChange, onSeek, issues = [] }) {
  const ui = controls(root, "edit-timeline", plan, onChange);
  const { draft, panel, element, row, group, button, field, property, messages, commit } = ui;
  const seq = draft.sequences.find(s => s.id === sequenceId) ?? draft.sequences[0];
  if (!seq) return { destroy: ui.destroy, setTick() {} };
  const duration = Math.max(1, seq.duration);
  const percent = tick => `${clamp(tick / duration, 0, 1) * 100}%`;
  const ticks = { min: 0, max: duration, step: 1, type: "number" };
  const head = row(panel);
  const scrub = element(head, "input");
  scrub.type = "range";
  scrub.min = 0;
  scrub.max = duration;
  scrub.setAttribute("aria-label", "Timeline tick");
  scrub.addEventListener("input", () => onSeek(Number(scrub.value)));
  const readout = element(head, "span", undefined, "edit-time");
  let current = 0;
  function setTick(tick) {
    current = clamp(Math.round(tick), 0, duration);
    scrub.value = current;
    readout.textContent = `${current} / ${seq.duration} ticks`;
    panel.style.setProperty("--edit-time", percent(current));
  }
  setTick(0);

  function lane(parent) {
    const rail = element(parent, "div", undefined, "edit-rail");
    rail.addEventListener("click", event => {
      if (event.target !== rail) return;
      const rect = rail.getBoundingClientRect();
      onSeek(clamp(Math.round((event.clientX - rect.left) * duration / rect.width), 0, duration));
    });
    return rail;
  }
  // Capture on the grip so leaving the row doesn't lose a drag. Only release commits.
  function grip(rail, parent, label, css, preview, apply) {
    const handle = button(parent, "", () => {});
    handle.className = css;
    handle.title = label;
    handle.setAttribute("aria-label", label);
    let drag;
    function reset() {
      if (!drag) return;
      drag = undefined;
      preview(0);
    }
    handle.addEventListener("pointerdown", event => {
      if (event.button !== 0 || drag) return;
      handle.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, start: event.clientX, width: rail.getBoundingClientRect().width };
    });
    function delta(event) {
      return Math.round((event.clientX - drag.start) * duration / drag.width);
    }
    handle.addEventListener("pointermove", event => {
      if (drag?.id === event.pointerId) preview(delta(event));
    });
    handle.addEventListener("pointerup", event => {
      if (drag?.id !== event.pointerId) return;
      const change = delta(event);
      drag = undefined;
      apply(change);
    });
    handle.addEventListener("pointercancel", reset);
    handle.addEventListener("lostpointercapture", reset);
    handle.addEventListener("keydown", event => {
      if (event.key === "Escape") reset();
      if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      apply((event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 10 : 1));
      root.querySelector(`[aria-label="${CSS.escape(label)}"]`)?.focus({ preventScroll: true });
    });
    return handle;
  }
  element(panel, "p", "Drag a clip or cue to move it. Pull either end to trim. Use ← / → for one tick, Shift for ten.");
  const cues = group(panel, "Cues");
  if (!seq.cues.length) element(cues, "p", "Place a cue on the canvas.");
  for (const cue of seq.cues) {
    const line = element(cues, "div", undefined, "edit-strip");
    if (cue.event) {
      element(line, "strong", cue.id);
      element(line, "span", "On impact");
    } else {
      const input = property(line, cue.id, cue, "tick", ticks);
      const rail = lane(line);
      const position = delta => clamp(cue.tick + delta, 0, duration);
      function paint(delta) {
        const tick = position(delta);
        input.value = tick;
        pin.style.left = percent(tick);
      }
      const pin = grip(rail, rail, `Move cue ${cue.id}`, "edit-pin", paint, delta => {
        const tick = position(delta);
        paint(delta);
        onSeek(tick);
        if (tick !== cue.tick) commit(() => { cue.tick = tick; });
      });
      paint(0);
    }
    messages(cues, issues.filter(issue => issue.nodeId === cue.id));
  }

  const parts = draft.parts.filter(part => part.clips.length);
  function fillSlots(track, part) {
    const target = seq.decisions.find(d => d.id === track.target);
    if (!target || !part) return;
    part.slots ??= {};
    target.outcomes.forEach(({ id }, i, list) => {
      part.slots[id] ??= Math.floor(i * 360 / list.length);
    });
  }
  function editKeyframe(box, track, key, end) {
    const line = row(box);
    const keys = track.keyframes;
    button(line, `Seek ${key.tick}`, () => onSeek(key.tick));
    field(line, "Tick", key.tick, value => commit(() => {
      key.tick = value;
      keys.sort(byTick);
    }), { ...ticks, min: track.start, max: end - 1 });
    property(line, "Easing", key, "easing", { optional: true, options: [["", "Default"], "linear", "ease_out"] });
    button(line, "Remove", () => commit(() => {
      keys.splice(keys.indexOf(key), 1);
      if (!keys.length) delete track.keyframes;
    })).setAttribute("aria-label", `Remove keyframe at ${key.tick}`);
    const transforms = row(box);
    const optional = { type: "number", step: "any", placeholder: "Inherit" };
    for (const [axis, label] of ["Offset X", "Offset Y"].entries()) {
      field(transforms, label, key.offset?.[axis], value => commit(() => {
        if (value === undefined) delete key.offset;
        else {
          const previous = keys.findLast(k => k.tick < key.tick && k.offset);
          key.offset ??= [...(previous?.offset ?? [0, 0])];
          key.offset[axis] = value;
        }
      }), optional);
    }
    property(transforms, "Rotation °", key, "rotation", optional);
    property(transforms, "Scale", key, "scale", optional);
    property(transforms, "Opacity", key, "opacity", { ...optional, min: 0, max: 1 });
  }
  const seqIndex = draft.sequences.indexOf(seq);
  for (const [index, track] of seq.tracks.entries()) {
    const title = `${index + 1} · ${track.part} / ${track.clip}`;
    const trackRow = group(panel, title);
    const part = parts.find(p => p.id === track.part);
    const end = track.end ?? duration;
    const strip = element(trackRow, "div", undefined, "edit-strip");
    const span = element(strip, "span", undefined, "edit-span");
    const rail = lane(strip);
    const bar = element(rail, "div", undefined, "edit-bar");
    function paint({ start = track.start, end: stop = end }) {
      bar.style.left = percent(start);
      bar.style.width = percent(stop - start);
      span.textContent = `${start} → ${stop} · ${stop - start} ticks`;
    }
    for (const edge of ["start", "move", "end"]) {
      const label = edge === "move" ? "Move clip" : `Trim ${edge} of`;
      const changed = delta => retime(track, end, edge, delta, duration);
      const handle = grip(rail, bar, `${label} ${title}`, `edit-${edge}`, delta => paint(changed(delta)), delta => {
        const result = changed(delta);
        paint(result);
        onSeek(edge === "end" ? result.end : result.start);
        if ((result.start ?? track.start) !== track.start || (result.end ?? end) !== end) {
          commit(() => Object.assign(track, result));
        }
      });
      if (edge === "move") {
        for (const key of track.keyframes ?? []) {
          const mark = element(handle, "span");
          mark.style.left = `${100 * (key.tick - track.start) / Math.max(1, end - track.start)}%`;
        }
      }
    }
    paint(track);
    const path = `sequences.${seqIndex}.tracks.${index}.`;
    messages(trackRow, issues.filter(issue => {
      const normalized = issue.path?.replaceAll("[", ".").replaceAll("]", "").replaceAll("/", ".");
      return `${normalized}.`.includes(path);
    }));
    const keys = track.keyframes ?? [];
    const box = ui.details(trackRow, `${seq.id}/${index}`, `Timing & motion · ${keys.length} keyframes`);
    const line = row(box);
    field(line, "Part", track.part, value => commit(() => {
      const next = parts.find(p => p.id === value);
      track.part = value;
      track.clip = next.clips[0].id;
      if (next.role !== "attached") delete track.orbit;
      fillSlots(track, next);
    }), { options: ids(parts) });
    property(line, "Clip", track, "clip", { options: ids(part?.clips ?? []) });
    property(line, "Start", track, "start", { ...ticks, max: end - 1 });
    property(line, "End (excl.)", track, "end", { ...ticks, min: track.start + 1, placeholder: String(seq.duration) });
    const motion = row(box);
    field(motion, "Target decision", track.target, value => commit(() => {
      if (value) {
        track.target = value;
        fillSlots(track, part);
      } else delete track.target;
    }), { options: [["", "None"], ...ids(seq.decisions)] });
    if (part?.role === "attached" || track.orbit) {
      field(motion, "Orbit", Boolean(track.orbit), checked => commit(() => {
        if (checked) track.orbit = { radius: 24, turns: 1 };
        else delete track.orbit;
      }));
      if (track.orbit) {
        property(motion, "Radius", track.orbit, "radius");
        property(motion, "Turns", track.orbit, "turns");
      }
    }
    for (const key of keys) {
      const frame = element(box, "div", undefined, "edit-key");
      editKeyframe(frame, track, key, end);
    }
    const actions = row(box);
    button(actions, "+ Keyframe", () => commit(() => {
      const occupied = new Set(keys.map(key => key.tick));
      let tick = clamp(current, track.start, end - 1);
      while (occupied.has(tick)) tick = tick + 1 < end ? tick + 1 : track.start;
      keys.push({ tick });
      track.keyframes = keys.sort(byTick);
    }), keys.length >= end - track.start);
    button(actions, "Remove track", () => commit(() => seq.tracks.splice(index, 1))).className = "edit-delete";
  }
  if (!parts.length) element(panel, "p", "Draw an arrow from the trigger to a part to start its animation.");
  button(panel, "+ Track", () => commit(() => {
    const part = parts.find(p => !seq.tracks.some(t => t.part === p.id)) ?? parts[0];
    seq.tracks.push({ part: part.id, clip: part.clips[0].id, start: 0 });
  }), !parts.length);
  return { destroy: ui.destroy, setTick };
}
