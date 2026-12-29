import { pendingArtHash, splitArtDirection } from "../../bridge/plan-revision.mjs";

const sourceKey = id => `sources/${id}.png`;
const frameKey = (id, clip, ref) => `frames/${id}/${clip}/${ref}.png`;

function imageFor(files, id, clip, index) {
  const frame = clip?.frames[index];
  return (frame && files[frameKey(id, clip.id, frame.ref)]) ?? files[sourceKey(id)];
}

function isLocked(project, part) {
  return part ? part.locked : Boolean(project.files[sourceKey("icon")] && !project.hashes.icon);
}

function freeRef(frames) {
  const used = new Set(frames.map(frame => frame.ref));
  for (let ref = 0; ref < 32; ref++) if (!used.has(ref)) return ref;
  throw new Error("A clip can have at most 32 frames.");
}

// Edits keep the project file keys in sync with the plan. Repeated references
// share an image until one entry is painted, then it gets its own file.
export function editArt(project, { id, clipId, index }, action) {
  const plan = structuredClone(project.plan);
  const files = { ...project.files };
  const hashes = { ...project.hashes };
  const next = { ...project, plan, files, hashes };
  const part = plan.parts.find(p => p.id === id);
  const clip = part?.clips.find(c => c.id === clipId);
  const source = sourceKey(id);
  if (action.type === "lock") {
    if (part) part.locked = action.locked;
    else if (action.locked) delete hashes.icon;
    // A present, stale hash unlocks the icon without claiming a cache hit.
    else hashes.icon = pendingArtHash;
    return next;
  }

  delete hashes[id];
  if (part) {
    part.locked = true;
    if (action.type === "paint" || action.type === "replace") part.source = "imported";
  }
  if (!clip) {
    files[source] = action.png;
    return next;
  }
  const frames = clip.frames;
  const frame = frames[index];
  const key = ref => frameKey(id, clipId, ref);
  switch (action.type) {
    case "paint":
      if (frames.some(other => other !== frame && other.ref === frame.ref)) frame.ref = freeRef(frames);
      files[key(frame.ref)] = action.png;
      files[source] ??= action.png;
      break;
    case "replace":
      if (!action.images.length || action.images.length > 32) throw new Error("Choose 1–32 frames.");
      for (const entry of frames) delete files[key(entry.ref)];
      clip.frames = action.images.map((png, ref) => {
        files[key(ref)] = png;
        return { ref, delay: frames[ref]?.delay ?? 2 };
      });
      files[source] ??= action.images[0];
      break;
    case "duplicate": {
      if (frames.length >= 32) throw new Error("A clip can have at most 32 frames.");
      const ref = freeRef(frames);
      const png = imageFor(files, id, clip, index);
      if (png) files[key(ref)] = png;
      frames.splice(index + 1, 0, { ...frame, ref });
      break;
    }
    case "delete":
      if (frames.length === 1) throw new Error("Keep at least one frame.");
      frames.splice(index, 1);
      if (!frames.some(other => other.ref === frame.ref)) delete files[key(frame.ref)];
      break;
    case "move":
      if (!frames[action.to]) throw new Error("Choose a frame inside this clip.");
      frames.splice(action.to, 0, ...frames.splice(index, 1));
      break;
    case "delay":
      if (!Number.isInteger(action.delay) || action.delay < 1 || action.delay > 300) {
        throw new Error("Set the frame delay to 1–300 whole ticks.");
      }
      frame.delay = action.delay;
      break;
    case "loop":
      clip.loop = action.loop;
      break;
  }
  return next;
}

// Treat RGBA bytes as opaque words for exact comparisons, including alpha.
export function paintPixels(image, tool, hex, point, from = point) {
  const { width, height, data } = image;
  const pixels = new Uint32Array(data.buffer, data.byteOffset, width * height);
  const color = tool === "Eraser" ? 0 : new Uint32Array(Uint8Array.of(
    parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5), 16), 255,
  ).buffer)[0];
  const [x, y] = point;
  if (tool === "Fill") {
    const start = y * width + x;
    const target = pixels[start];
    if (target === color) return false;
    const stack = [start];
    while (stack.length) {
      const i = stack.pop();
      if (pixels[i] !== target) continue;
      pixels[i] = color;
      if (i % width) stack.push(i - 1);
      if (i % width < width - 1) stack.push(i + 1);
      if (i >= width) stack.push(i - width);
      if (i + width < pixels.length) stack.push(i + width);
    }
    return true;
  }
  const dx = x - from[0], dy = y - from[1];
  const steps = Math.max(1, Math.abs(dx), Math.abs(dy));
  let changed = false;
  for (let i = 0; i <= steps; i++) {
    const index = Math.round(from[1] + dy * i / steps) * width + Math.round(from[0] + dx * i / steps);
    if (pixels[index] !== color) changed = true;
    pixels[index] = color;
  }
  return changed;
}

function readFile(view, file) {
  return new Promise((resolve, reject) => {
    const reader = new view.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read the selected image."));
    reader.readAsDataURL(file);
  });
}

export function mountArt(root, { project, onChange, importPng, onGenerate, onReference, onError, partId }) {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  function element(tag, className = "", text = "") {
    const node = doc.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }
  function group(...children) {
    const row = element("div", "art-row");
    row.append(...children);
    return row;
  }
  function labeled(text, control) {
    const label = element("label");
    label.append(text, control);
    return label;
  }
  function button(text, click) {
    const node = element("button", "", text);
    node.type = "button";
    node.onclick = click;
    return node;
  }
  function input(type, value) {
    const node = element("input");
    node.type = type;
    if (value !== undefined) node.value = value;
    return node;
  }
  function number(value, min, max) {
    const node = input("number", value);
    node.min = min;
    node.max = max;
    return node;
  }
  function select(entries) {
    const node = element("select");
    for (const [value, text] of entries) {
      const option = element("option", "", text);
      option.value = value;
      node.append(option);
    }
    return node;
  }

  const panel = element("fieldset", "art-editor");
  const status = element("small", "art-status");
  status.setAttribute("role", "status");
  const sidebar = element("div", "art-sidebar");
  const tree = element("div", "art-tree");
  const workspace = element("div", "art-workspace");
  const add = button("+", () => project ? showImport(importer.hidden) : reference.click());
  add.className = "art-add";
  add.title = "Add asset";
  add.setAttribute("aria-label", add.title);
  sidebar.append(group(element("h3", "", "Assets"), add), tree);
  panel.append(sidebar, workspace);
  root.replaceChildren(panel);
  let part, clip, index = 0, destroyed = false, loading = false, revision = 0;
  let timer, playhead;
  let stroke, tool = "Pencil";
  function destroy() {
    destroyed = true;
    stroke = null;
    if (timer !== undefined) view.clearTimeout(timer);
    panel.remove();
  }

  function report(error) {
    if (destroyed) return;
    status.textContent = error.message;
    onError?.(error);
  }
  function commit(action, nextIndex = index, reload = true) {
    try {
      project = editArt(project, { id: part?.id ?? "icon", clipId: clip?.id, index }, action);
      index = nextIndex;
      status.textContent = "";
      refresh(reload);
      onChange(project);
    } catch (error) {
      report(error);
      refresh(true);
    }
  }
  async function busy(message, task) {
    if (destroyed || panel.disabled) return;
    stop();
    panel.disabled = true;
    status.textContent = message;
    try {
      await task();
      if (status.textContent === message) status.textContent = "";
    } catch (error) {
      report(error);
    } finally {
      panel.disabled = false;
    }
  }

  // References retain their original resolution and never enter the production edit path.
  const reference = input("file");
  reference.accept = "image/png,image/jpeg,image/webp";
  reference.hidden = true;
  reference.onchange = () => {
    const [picture] = reference.files;
    reference.value = "";
    if (!picture) return;
    return busy("Reading reference…", async () => {
      if (picture.size > 5 * 1024 ** 2 || !reference.accept.split(",").includes(picture.type)) {
        throw new Error("Choose a still PNG, JPEG or WebP up to 5 MiB.");
      }
      const url = await readFile(view, picture);
      if (!destroyed) onReference(url);
    });
  };
  const attach = button("Choose reference", () => reference.click());
  const referenceActions = group(attach, reference);
  const references = element("div", "art-section");
  references.hidden = !onReference;
  references.append(element("h3", "", "Chat reference"),
    element("small", "", "Guide the AI with a still PNG, JPEG or WebP. Production art stays unchanged."),
    referenceActions);
  if (!project) {
    add.disabled = !onReference;
    tree.append(element("small", "", "No assets yet"));
    workspace.append(element("h3", "", "No design yet"),
      element("p", "", "Start a design in chat to see the item icon, parts and animation clips here."),
      references, status);
    return { destroy };
  }

  const title = element("h3");
  const lock = button("", () => commit({ type: "lock", locked: !isLocked(project, part) }, index, false));
  const generate = button("", () => {
    if (!isLocked(project, part)) return busy("Generating…", () => onGenerate(part?.id ?? "icon"));
  });
  const size = element("span", "art-size");
  const paint = button("Paint pixels", () => {
    stop();
    painting(controls.hidden);
  });
  const heading = group(title, size, paint, lock, generate);
  const brief = element("small", "art-brief");

  const tools = group();
  const palette = project.plan.style.palette ?? [];
  const color = input("color", palette[0] ?? "#241c19");
  const swatches = group();
  function choose(name) {
    tool = name;
    for (const node of tools.children) node.setAttribute("aria-pressed", node.textContent === tool);
  }
  for (const name of ["Pencil", "Eraser", "Fill", "Eyedropper"]) {
    tools.append(button(name, () => choose(name)));
  }
  choose(tool);
  for (const hex of palette) {
    const swatch = button("", () => {
      color.value = hex;
      if (tool !== "Fill") choose("Pencil");
    });
    swatch.className = "art-swatch";
    swatch.title = hex;
    swatch.setAttribute("aria-label", "Use " + hex);
    swatch.style.backgroundColor = hex;
    swatches.append(swatch);
  }
  const onion = input("checkbox"), grid = input("checkbox");
  const zoom = select([["1", "Fit"], ["2", "2×"], ["4", "4×"]]);
  const stage = element("div", "art-stage");
  const empty = element("div", "art-empty");
  const missing = element("h3");
  empty.append(missing, element("p", "", "Generate this asset, import a PNG or paint it from scratch."),
    button("+ Add art", () => showImport(true)));
  const sheet = element("div", "art-sheet");
  const ghost = element("img");
  ghost.alt = "";
  const canvas = element("canvas");
  canvas.setAttribute("aria-label", "Pixel editor");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const lines = element("div", "art-grid");
  const preview = element("img", "art-preview");
  preview.alt = "Clip preview";
  preview.hidden = true;
  sheet.append(ghost, canvas, lines, preview);
  stage.append(sheet, empty);
  const selectedImage = () => imageFor(project.files, part?.id ?? "icon", clip, index);
  function painting(active) {
    controls.hidden = !active;
    paint.setAttribute("aria-pressed", active);
    paint.textContent = active ? "Done painting" : "Paint pixels";
    display();
  }
  function display() {
    const editing = !controls.hidden;
    empty.hidden = editing || Boolean(selectedImage()) || !preview.hidden;
    sheet.hidden = !empty.hidden;
    lines.hidden = !editing || !grid.checked;
    lines.style.backgroundSize = `${100 / canvas.width}% ${100 / canvas.height}%`;
    sheet.style.setProperty("--zoom", editing ? zoom.value : 1);
    sheet.style.setProperty("--ratio", canvas.width / canvas.height);
    const previous = index ? index - 1 : clip?.loop ? clip.frames.length - 1 : -1;
    const png = previous >= 0 && previous !== index && imageFor(project.files, part.id, clip, previous);
    ghost.hidden = !editing || !onion.checked || !png;
    if (!ghost.hidden) ghost.src = png;
  }
  grid.onchange = zoom.onchange = onion.onchange = display;

  function loadImage() {
    const version = ++revision;
    stroke = null;
    [canvas.width, canvas.height] = part?.size ?? [32, 32];
    const png = selectedImage();
    loading = Boolean(png);
    if (!png) return;
    const image = element("img");
    image.onload = () => {
      if (destroyed || revision !== version) return;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      loading = false;
    };
    image.onerror = () => {
      if (!destroyed && revision === version) report(new Error("Image unavailable. Import a replacement PNG."));
    };
    image.src = png;
  }

  function draw(event) {
    const rect = canvas.getBoundingClientRect();
    const x = Math.floor((event.clientX - rect.left) * canvas.width / rect.width);
    const y = Math.floor((event.clientY - rect.top) * canvas.height / rect.height);
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) {
      stroke.from = undefined;
      return;
    }
    if (stroke.tool === "Eyedropper") {
      const rgba = ctx.getImageData(x, y, 1, 1).data;
      if (rgba[3]) {
        color.value = "#" + Array.from(rgba.slice(0, 3), v => v.toString(16).padStart(2, "0")).join("");
        choose("Pencil");
      } else choose("Eraser");
      return;
    }
    if (paintPixels(stroke.image, stroke.tool, color.value, [x, y], stroke.from)) {
      ctx.putImageData(stroke.image, 0, 0);
      stroke.changed = true;
    }
    stroke.from = [x, y];
  }
  canvas.oncontextmenu = event => event.preventDefault();
  canvas.onpointerdown = event => {
    if (destroyed || controls.hidden || panel.disabled || loading || stroke || ![0, 2].includes(event.button)) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    stroke = { id: event.pointerId, tool: event.button === 2 ? "Eraser" : tool,
      image: ctx.getImageData(0, 0, canvas.width, canvas.height) };
    draw(event);
  };
  canvas.onpointermove = event => {
    if (stroke?.id === event.pointerId && ["Pencil", "Eraser"].includes(stroke.tool)) draw(event);
  };
  canvas.onlostpointercapture = event => {
    if (stroke?.id !== event.pointerId) return;
    const { changed } = stroke;
    stroke = null;
    if (changed) commit({ type: "paint", png: canvas.toDataURL() }, index, false);
  };

  const film = element("div", "art-film");
  const play = button("▶ Play", () => {
    if (timer !== undefined) return stop();
    painting(false);
    play.textContent = "■ Stop";
    canvas.style.visibility = "hidden";
    preview.hidden = false;
    display();
    showFrame(0);
  });
  function showFrame(i) {
    if (destroyed) return;
    if (i === clip.frames.length) {
      if (!clip.loop) return stop();
      i = 0;
    }
    playhead?.removeAttribute("data-playing");
    playhead = film.children[i];
    playhead.setAttribute("data-playing", "");
    preview.src = imageFor(project.files, part.id, clip, i);
    timer = view.setTimeout(() => showFrame(i + 1), Math.round(clip.frames[i].delay * 1000 / 30));
  }
  function stop() {
    if (timer === undefined) return;
    view.clearTimeout(timer);
    timer = undefined;
    playhead.removeAttribute("data-playing");
    playhead = undefined;
    play.textContent = "▶ Play";
    preview.hidden = true;
    canvas.style.visibility = "";
    display();
  }
  const timing = number(2, 1, 300);
  const loop = input("checkbox");
  const back = button("← Earlier", () => commit({ type: "move", to: index - 1 }, index - 1));
  const forward = button("Later →", () => commit({ type: "move", to: index + 1 }, index + 1));
  const duplicate = button("Duplicate", () => commit({ type: "duplicate" }, index + 1));
  const remove = button("Delete", () => commit({ type: "delete" }, Math.max(0, index - 1)));
  timing.onchange = () => commit({ type: "delay", delay: timing.valueAsNumber }, index, false);
  loop.onchange = () => commit({ type: "loop", loop: loop.checked }, index, false);
  const timeline = element("div", "art-timeline");
  timeline.append(film, group(play, back, forward, duplicate, remove, labeled("Ticks", timing), labeled("Loop", loop)));
  function thumbnail(png) {
    const thumb = element("span", "art-thumb");
    if (png) {
      const img = element("img");
      img.alt = "";
      img.src = png;
      thumb.append(img);
    }
    return thumb;
  }
  function frames() {
    timeline.hidden = !clip;
    if (!clip) return;
    const count = clip.frames.length;
    play.disabled = count < 2 || clip.frames.some((_, i) => !imageFor(project.files, part.id, clip, i));
    play.title = play.disabled ? "Add at least two frames with art to preview" : "Preview at 30 ticks per second";
    back.disabled = index === 0;
    forward.disabled = index === count - 1;
    duplicate.disabled = count === 32;
    remove.disabled = count === 1;
    timing.value = clip.frames[index].delay;
    loop.checked = clip.loop;
    film.replaceChildren(...clip.frames.map(({ delay }, i) => {
      const node = button(`${i + 1} · ${delay}t`, () => {
        index = i;
        refresh(true);
        film.children[i].focus({ preventScroll: true });
      });
      node.prepend(thumbnail(imageFor(project.files, part.id, clip, i)));
      node.setAttribute("aria-label", `Frame ${i + 1}, ${delay} ticks`);
      node.setAttribute("aria-current", i === index);
      return node;
    }));
    const current = film.children[index];
    if (current.offsetLeft < film.scrollLeft || current.offsetLeft + current.offsetWidth > film.scrollLeft + film.clientWidth) {
      film.scrollLeft = current.offsetLeft;
    }
  }

  const mode = select([["single", "Still image"], ["frames", "Frame files"], ["sheet", "Sprite sheet"]]);
  const columns = number(2, 1, 32), rows = number(1, 1, 32);
  const cells = group(labeled("Columns", columns), labeled("Rows", rows));
  const crop = input("checkbox");
  const left = number(0, 0, 4095), top = number(0, 0, 4095);
  const width = number(32, 1, 4096), height = number(32, 1, 4096);
  const bounds = group(labeled("X", left), labeled("Y", top), labeled("Width", width), labeled("Height", height));
  const fit = select([["contain", "Fit inside"], ["cover", "Crop to fill"], ["fill", "Stretch"]]);
  const key = input("checkbox");
  const file = input("file");
  file.accept = "image/png";
  file.hidden = true;
  const pick = button("Choose PNG", () => file.click());
  pick.className = "art-import";
  const note = element("small");
  function importControls() {
    if (!clip) mode.value = "single";
    mode.disabled = !clip;
    cells.hidden = mode.value !== "sheet";
    bounds.hidden = !crop.checked;
    file.multiple = mode.value === "frames";
    pick.textContent = file.multiple ? "Choose PNGs" : "Choose PNG";
    const target = clip ? `${part.id} / ${clip.id}` : part?.id ?? "the item icon";
    note.textContent = mode.value === "single"
      ? `Replaces ${clip ? "frame " + (index + 1) + " in " : ""}${target} and locks ${part?.id ?? "the icon"}.` +
        (!clip && project.plan.parts.length ? " Select a clip folder to import animation." : "")
      : `Replaces ${target} and locks ${part.id}. Up to 32 frames, ` +
        (file.multiple ? "sorted by filename." : "read across each row.");
  }
  mode.onchange = crop.onchange = importControls;
  file.onchange = () => {
    const files = Array.from(file.files);
    file.value = "";
    if (!files.length) return;
    return busy("Importing…", async () => {
      if (files.length > (file.multiple ? 32 : 1) || files.some(f => !/\.png$/i.test(f.name) || f.size > 5 * 1024 ** 2) ||
          files.reduce((sum, f) => sum + f.size, 0) > 16 * 1024 ** 2) {
        throw new Error("Choose PNGs up to 5 MiB each, 32 files and 16 MiB total.");
      }
      files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      const options = {
        size: part?.size ?? [32, 32], removeBackground: key.checked, fit: fit.value,
        images: await Promise.all(files.map(file => readFile(view, file))),
      };
      if (destroyed) return;
      if (mode.value === "sheet") options.sheet = { columns: columns.valueAsNumber, rows: rows.valueAsNumber };
      if (crop.checked) options.crop = { left: left.valueAsNumber, top: top.valueAsNumber,
        width: width.valueAsNumber, height: height.valueAsNumber };
      const images = await importPng(options);
      if (destroyed) return;
      showImport(false);
      if (mode.value === "single") commit({ type: "paint", png: images[0] });
      else commit({ type: "replace", images }, 0);
    });
  };

  const controls = element("div", "art-controls");
  controls.hidden = true;
  controls.append(group(tools, labeled("Ink", color), swatches),
    group(labeled("Zoom", zoom), labeled("Grid", grid), labeled("Onion skin", onion),
      element("small", "", "Right-click to erase. Edits lock this art against generation.")));
  const viewer = element("div", "art-viewer");
  viewer.append(heading, brief, controls, stage, timeline);
  const importer = element("div", "art-importer");
  const production = element("div", "art-section");
  production.append(element("h3", "", "Production art"), note,
    group(labeled("Import", mode), labeled("Fit", fit)), cells,
    group(labeled("Remove background", key), labeled("Crop per image", crop)), bounds, group(file, pick));
  const useSelected = button("Use selected image", () => busy("Attaching…", () => onReference(selectedImage())));
  referenceActions.append(useSelected);
  importer.append(group(element("h3", "", "Add asset"), button("Cancel", () => showImport(false))),
    production, references);
  workspace.append(status, importer, viewer);
  function showImport(open) {
    stop();
    importer.hidden = !open;
    viewer.hidden = open;
    add.setAttribute("aria-expanded", open);
    status.textContent = "";
    if (open) {
      painting(false);
      importControls();
    }
  }

  // Only expand the active clip. Its frames and the filmstrip share one selection.
  function renderTree() {
    const nodes = [];
    function entry(name, item, animation, position) {
      const folder = animation && position === undefined;
      const current = part === item && clip === animation && (folder || index === (position ?? 0));
      const node = button(name, () => {
        selectAsset(item, folder && current ? undefined : animation, position);
        const replacement = Array.from(tree.children).find(row => row.value === node.value);
        replacement.focus();
      });
      node.value = [item?.id ?? "icon", animation?.id, position].join("/");
      node.title = name;
      if (folder) {
        node.className = "art-folder";
        node.setAttribute("aria-expanded", current);
        node.setAttribute("aria-label", `${item.id} / ${name}, ${animation.frames.length} frames`);
        node.append(element("span", "", String(animation.frames.length)));
      } else {
        if (animation) node.className = "art-leaf";
        node.prepend(thumbnail(imageFor(project.files, item?.id ?? "icon", animation, position)));
        node.setAttribute("aria-current", current);
        if (!animation && isLocked(project, item)) node.append(element("span", "art-locked", "Locked"));
        else if (!animation && project.hashes[item?.id ?? "icon"] === pendingArtHash) {
          node.append(element("span", "art-locked", "Pending"));
        }
      }
      nodes.push(node);
    }
    entry("Item icon");
    nodes.push(element("small", "", "Parts"));
    if (!project.plan.parts.length) nodes.push(element("small", "", "No parts in this design"));
    for (const item of project.plan.parts) {
      entry(item.id, item);
      for (const animation of item.clips) {
        entry(animation.id, item, animation);
        if (clip === animation) animation.frames.forEach((_, i) => entry(`Frame ${i + 1}`, item, animation, i));
      }
    }
    tree.replaceChildren(...nodes);
  }

  function refresh(reload) {
    stop();
    part = project.plan.parts.find(p => p.id === part?.id);
    clip = part?.clips.find(c => c.id === clip?.id);
    renderTree();
    title.textContent = clip ? `${part.id} / ${clip.id} · Frame ${index + 1}` : part?.id ?? "Item icon";
    missing.textContent = clip ? "No frame art yet" : part ? "No base image yet" : "No icon yet";
    useSelected.hidden = !selectedImage();
    const locked = isLocked(project, part);
    const pending = !locked && project.hashes[part?.id ?? "icon"] === pendingArtHash;
    brief.hidden = !pending;
    if (pending) {
      const description = part?.description ?? splitArtDirection(project.plan.style.description ?? "").icon;
      brief.textContent = "Awaiting redraw" + (description ? " · " + description : "") +
        (selectedImage() ? " · Showing previous art" : "");
    }
    lock.textContent = locked ? "Unlock" : "Lock";
    lock.disabled = !locked && !selectedImage();
    const target = part ? "part" : "icon";
    generate.textContent = (selectedImage() ? "Regenerate " : "Generate ") + target;
    generate.disabled = locked || !onGenerate;
    generate.title = locked ? "Unlock to regenerate" : part ? "Generate this part and all its clips" : "Generate only the icon";
    onion.disabled = !clip || clip.frames.length < 2;
    if (reload) loadImage();
    size.textContent = `${canvas.width} × ${canvas.height} px`;
    display();
    frames();
    importControls();
  }
  function selectAsset(item, animation, position = 0) {
    part = item;
    clip = animation;
    index = position;
    [width.value, height.value] = part?.size ?? [32, 32];
    mode.value = "single";
    status.textContent = "";
    refresh(true);
  }
  showImport(false);
  const selected = project.plan.parts.find(p => p.id === partId);
  selectAsset(selected, selected?.clips[0]);
  return { destroy };
}
