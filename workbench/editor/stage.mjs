import { evaluateTimeline } from "../../bridge/plan-timeline.mjs";

const width = 232, height = 128, anchor = [106, 89];
const ink = "#271b20", brass = "#f8bf54", ivory = "#fff4cf";
const colors = new Map([["red", "#cf3941"], ["black", "#362934"], ["green", "#24966a"]]);
const radians = degrees => degrees * Math.PI / 180;
const label = id => id.replaceAll("_", " ");

function dot(ctx, x, y, radius, color) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fill();
}

function star(ctx, points, radius, inner, color) {
  ctx.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const angle = i * Math.PI / points;
    const r = i % 2 ? inner : radius;
    ctx.lineTo(Math.sin(angle) * r, -Math.cos(angle) * r);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

function wheel(ctx, slots) {
  dot(ctx, 0, 0, 32, ink);
  dot(ctx, 0, 0, 30, brass);
  dot(ctx, 0, 0, 28, ink);
  const sectors = Object.entries(slots).sort((a, b) => a[1] - b[1]);
  // Keep each landing angle inside its sector, including across twelve o'clock.
  for (const [i, [id, angle]] of sectors.entries()) {
    const before = sectors[i - 1]?.[1] ?? sectors.at(-1)[1] - 360;
    const after = sectors[i + 1]?.[1] ?? sectors[0][1] + 360;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, 27, radians((before + angle) / 2 - 90), radians((angle + after) / 2 - 90));
    ctx.fillStyle = colors.get(id) ?? ["#b94138", "#277878", "#553953"][i % 3];
    ctx.fill();
    ctx.strokeStyle = brass;
    ctx.lineWidth = 1;
    ctx.stroke();
    dot(ctx, 18 * Math.sin(radians(angle)), -18 * Math.cos(radians(angle)), 1.6, ivory);
  }
  for (let i = 0; i < 24; i++) {
    ctx.rotate(Math.PI / 12);
    dot(ctx, 0, -29, 0.8, ink);
  }
  dot(ctx, 0, 0, 14, ink);
  dot(ctx, 0, 0, 12, brass);
  dot(ctx, 0, 0, 10, "#86412b");
  star(ctx, 4, 9, 4, ivory);
  dot(ctx, 0, 0, 2.5, ink);
}

function placeholder(ctx, part, clip) {
  const [w, h] = part.size;
  ctx.save();
  ctx.translate(w / 2, h / 2);
  ctx.scale(w / 64, h / 64);
  if (part.slots) {
    wheel(ctx, part.slots);
  } else if (part.role === "burst") {
    star(ctx, 12, 32, 21, ink);
    star(ctx, 12, 29, 19, brass);
    star(ctx, 12, 25, 16, colors.get(clip) ?? "#be433a");
    star(ctx, 4, 14, 6, ivory);
  } else {
    dot(ctx, 0, 0, 32, ink);
    dot(ctx, 0, 0, 25, "#b67a50");
    dot(ctx, -2, -4, 22, part.role === "attached" ? ivory : "#65c1b3");
    dot(ctx, -9, -12, 8, "#fff");
  }
  ctx.restore();
}

function imageUrl(images, id, clip, ref) {
  const url = images[`frames/${id}/${clip}/${ref}.png`] ?? images[`sources/${id}.png`];
  return /^data:image\/png;base64,/i.test(url) ? url : null;
}

// Use the same part silhouettes on the canvas, in the key and on the map.
export function partThumbnail(doc, images, part) {
  const clip = part.clips[0];
  const url = imageUrl(images, part.id, clip.id, clip.frames[0].ref);
  if (url) return url;
  const canvas = doc.createElement("canvas");
  // The map also renders drafts with out-of-range dimensions during edits.
  [canvas.width, canvas.height] = part.size.map(value => Math.max(8, Math.min(128, value)));
  placeholder(canvas.getContext("2d"), part, clip.id);
  return canvas.toDataURL();
}

function room(ctx) {
  const box = (x, y, w, h, color) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };
  box(0, 0, width, height, "#37252a");
  for (let x = 1; x < width; x += 21) {
    for (const y of [1, height - 8]) {
      box(x, y, 20, 7, "#865745");
      box(x, y, 19, 2, "#b28260");
    }
  }
  for (let y = 9; y < height - 8; y += 16) {
    for (const x of [1, width - 8]) box(x, y, 7, 15, "#81523f");
  }
  const floor = ctx.createRadialGradient(110, 64, 20, 110, 64, 125);
  floor.addColorStop(0, "#ac7454");
  floor.addColorStop(1, "#573336");
  box(9, 10, 214, 109, floor);
  for (let i = 1; i < 130; i++) {
    box(12 + i * 67 % 207, 14 + i * i % 101, 1 + i % 4, 1, i % 3 ? "#321e2029" : "#ffd39c29");
  }
  for (const x of [26, 206]) {
    const glow = ctx.createRadialGradient(x, 23, 1, x, 23, 24);
    glow.addColorStop(0, "#ffc357b3");
    glow.addColorStop(1, "#ff9a3300");
    dot(ctx, x, 23, 24, glow);
    box(x - 5, 29, 10, 3, ink);
    box(x - 3, 24, 6, 5, "#a2592f");
    dot(ctx, x, 22, 4, "#ff9e2c");
    dot(ctx, x, 21, 2.5, ivory);
  }
  // A marker at the playback origin and a stationary practice target.
  ctx.save();
  ctx.translate(...anchor);
  for (const x of [0, 71]) {
    ctx.beginPath();
    ctx.ellipse(x, 10, 13, 4, 0, 0, Math.PI * 2);
    ctx.fillStyle = "#311c2280";
    ctx.fill();
  }
  box(-6, 0, 12, 10, ink);
  box(-4, 0, 8, 8, "#489a93");
  dot(ctx, 0, -5, 10, ink);
  dot(ctx, 0, -5, 8, "#98e3ca");
  box(-6, -7, 12, 6, ink);
  for (const x of [-4, 2]) box(x, -6, 2, 3, ivory);
  box(68, -6, 6, 17, ink);
  box(70, -6, 2, 15, "#ce8b53");
  for (const [index, color] of [ink, ivory, "#ac3c33", ivory, "#ac3c33"].entries()) {
    dot(ctx, 71, -8, 13 - index * 2.5, color);
  }
  ctx.restore();
}

export function mountStage(root, { plan, sequenceId, images = {}, onTick }) {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  const sequence = sequenceId === undefined ? plan.sequences[0] : plan.sequences.find(s => s.id === sequenceId);
  const { duration } = sequence;
  const outcomes = {};
  let tick = 0, impactTick, request, startTime, destroyed = false;
  function element(tag, className, text = "") {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }
  function button(text, title, click) {
    const node = element("button", "", text);
    node.type = "button";
    node.title = title;
    node.setAttribute("aria-label", title);
    node.addEventListener("click", click);
    return node;
  }
  const stage = element("div", "plan-stage");
  const canvas = element("canvas", "");
  canvas.width = width * 4;
  canvas.height = height * 4;
  canvas.setAttribute("aria-label", "Visual preview with player marker and practice target");
  const backdrop = canvas.cloneNode();
  const background = backdrop.getContext("2d");
  background.scale(4, 4);
  room(background);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  const key = element("div", "stage-key");
  const parts = new Map(plan.parts.map(part => {
    const tag = element("span", "", label(part.id));
    const icon = element("img", "");
    icon.src = partThumbnail(doc, images, part);
    icon.alt = "";
    tag.prepend(icon);
    key.append(tag);
    return [part.id, { part, tag }];
  }));

  const controls = element("div", "stage-transport");
  const play = button("▶ Play", "Play", () => {
    if (request !== undefined) return pause();
    if (tick === duration) seek(0);
    startTime = view.performance.now() - tick * 1000 / 30;
    play.textContent = "Ⅱ Pause";
    play.title = "Pause";
    play.setAttribute("aria-label", "Pause");
    request = view.requestAnimationFrame(advance);
  });
  const back = button("−", "Previous tick", () => seek(tick - 1));
  const next = button("+", "Next tick", () => seek(tick + 1));
  const scrub = element("input", "");
  scrub.type = "range";
  scrub.min = 0;
  scrub.max = duration;
  scrub.setAttribute("aria-label", "Preview tick");
  scrub.addEventListener("input", () => seek(Number(scrub.value)));
  const time = element("span", "");
  controls.append(play, back, scrub, next, time);
  const cues = element("div", "stage-cues");
  const markers = new Map();
  for (const cue of sequence.cues.toSorted((a, b) => (a.tick ?? Infinity) - (b.tick ?? Infinity))) {
    const name = label(cue.id);
    const marker = button(`${cue.tick ?? "Impact"} · ${name}`,
      cue.event ? `Trigger ${name} at current tick` : `Jump to ${name} at tick ${cue.tick}`, () => {
        if (cue.event) impactTick = tick;
        seek(cue.tick ?? tick);
      });
    cues.append(marker);
    markers.set(cue.id, marker);
  }
  const choices = element("div", "stage-choices");
  for (const decision of sequence.decisions) {
    const field = element("label", "", label(decision.id));
    const picker = element("select", "");
    for (const { id, weight } of decision.outcomes) {
      const option = element("option", "", `${label(id)} · ${weight}%`);
      option.value = id;
      picker.append(option);
    }
    picker.addEventListener("change", () => {
      outcomes[decision.id] = picker.value;
      paint();
    });
    field.append(picker);
    choices.append(field);
  }
  stage.append(canvas, key, controls, cues, choices);
  root.replaceChildren(stage);

  const cache = new Map();
  function paint() {
    if (destroyed) return;
    const state = evaluateTimeline(plan, tick, { sequenceId, outcomes, impactTick });
    ctx.drawImage(backdrop, 0, 0);
    for (const { tag } of parts.values()) tag.hidden = true;
    for (const pose of state.parts) {
      const { part, tag } = parts.get(pose.id);
      tag.hidden = false;
      tag.title = `${pose.clip} · frame ${pose.frame + 1}`;
      const url = imageUrl(images, pose.id, pose.clip, pose.ref);
      if (url && !cache.has(url)) {
        const image = doc.createElement("img");
        image.onload = paint;
        cache.set(url, image);
        image.src = url;
      }
      const image = cache.get(url);
      ctx.save();
      ctx.scale(4, 4);
      ctx.translate(anchor[0] + pose.x, anchor[1] + pose.y);
      ctx.rotate(radians(pose.rotation));
      ctx.scale(pose.scale, pose.scale);
      ctx.globalAlpha = pose.opacity;
      ctx.translate(-part.pivot[0], -part.pivot[1]);
      if (image?.naturalWidth) ctx.drawImage(image, 0, 0, ...part.size);
      else placeholder(ctx, part, pose.clip);
      ctx.restore();
    }
    scrub.value = tick;
    time.textContent = `${tick} / ${duration}`;
    back.disabled = tick === 0;
    next.disabled = tick === duration;
    for (const [id, marker] of markers) marker.setAttribute("aria-current", state.cues.includes(id));
    onTick?.(tick, state);
  }
  function pause() {
    if (request === undefined) return;
    view.cancelAnimationFrame(request);
    request = undefined;
    play.textContent = "▶ Play";
    play.title = "Play";
    play.setAttribute("aria-label", "Play");
  }
  function advance(now) {
    const target = Math.min(duration, Math.floor((now - startTime) * 30 / 1000));
    // Deliver short-lived cues even when a browser frame spans several ticks.
    while (tick < target && request !== undefined) {
      tick++;
      paint();
    }
    if (tick === duration) pause();
    if (request !== undefined) request = view.requestAnimationFrame(advance);
  }
  function seek(value) {
    pause();
    tick = Math.max(0, Math.min(duration, Math.round(value) || 0));
    paint();
  }
  paint();
  return {
    seek,
    destroy() {
      destroyed = true;
      pause();
      for (const image of cache.values()) image.onload = null;
      stage.remove();
    },
  };
}
