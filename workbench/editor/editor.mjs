import { validateItemPlan } from "../../bridge/item-plan.mjs";
import { reviseProject } from "../../bridge/plan-revision.mjs";
import { stripIpcErrorPrefix } from "../app.mjs";
import { mountStage } from "./stage.mjs";
import { mountMap } from "./map.mjs";
import { mountTimeline } from "./timeline.mjs";
import { mountInspector } from "./inspector.mjs";
import { mountArt } from "./art.mjs";
import { mountSketch } from "./sketch.mjs";

const get = name => document.getElementById("ed-" + name);
const views = ["design", "art", "sketch", "settings"];

function button(label, onClick) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.onclick = onClick;
  return node;
}

function itemFields(plan, change) {
  const fields = [
    ["Name", "item", "name"], ["Description", "item", "description"],
    ["Type", "item", "type", ["active", "passive"]], ["Quality", "item", "quality", [0, 1, 2, 3, 4]],
    ["Charges", "item", "charges", Array.from({ length: 13 }, (_, i) => i)],
    ["Art direction", "style", "description"], ["Palette · comma-separated hex colors", "style", "palette"],
  ];
  get("fields").replaceChildren(...fields.map(([label, group, key, options]) => {
    const field = document.createElement("label");
    field.textContent = label;
    const control = document.createElement(options ? "select" : "input");
    if (options) for (const option of options) control.add(new Option(option, option));
    const current = plan[group][key];
    control.value = Array.isArray(current) ? current.join(", ") : current;
    control.onchange = () => {
      const next = structuredClone(plan);
      next[group][key] = Array.isArray(current) ? control.value.split(",").map(c => c.trim()).filter(Boolean)
        : typeof current === "number" ? Number(control.value) : control.value;
      change(next);
    };
    field.append(control);
    return field;
  }));
}

export async function openEditor({ api, itemId, maxOutputTokens }) {
  const dialog = document.getElementById("editor");
  const request = (action, input = {}) => api.editor({ action, ...input });
  const [initial, records] = await Promise.all([
    itemId ? request("open", { itemId }) : request("sample"), request("list"),
  ]);
  const undo = [], redo = [];
  let project = initial, saved = itemId ? initial : null, built = null, recent = null;
  let projects = records, changed = false, busy = false, fresh = false;
  let selection, sequenceId, view = "design", tick = 0, statuses = {};
  let stage, map, timeline, inspector, art, sketch;
  let valid = true;
  const note = message => { get("note").textContent = message; };
  const problem = error => { get("error").textContent = stripIpcErrorPrefix(error); };
  const dirty = () => project !== saved && (saved !== null || undo.length > 0);
  const leave = () => !dirty() || window.confirm("Discard unsaved project changes?");
  const unsubscribe = api.onEditorProgress(update => {
    statuses[update.id] = update;
    note([update.id, update.status, update.message].filter(Boolean).join(" · "));
    jobs();
  });

  async function run(message, task) {
    if (busy) return;
    busy = dialog.inert = true;
    get("error").textContent = "";
    note(message);
    try { await task(); }
    catch (error) { note("Changes kept"); problem(error); }
    finally { busy = dialog.inert = false; controls(); }
  }

  function controls() {
    get("undo").disabled = !undo.length;
    get("redo").disabled = !redo.length;
    get("save").disabled = get("build").disabled = get("draft").disabled = !valid;
    get("install").disabled = built !== project;
    get("delete").disabled = !projects.some(entry => entry.itemId === project.itemId);
    get("message").placeholder = fresh ? "Describe a new item and how it works…" : "Describe a change to this item…";
    get("draft").textContent = fresh ? "Draft with AI" : "Revise with AI";
    get("projects").replaceChildren(new Option("Open project…", ""),
      ...projects.map(entry => new Option(entry.name, entry.itemId)));
    get("projects").value = projects.some(entry => entry.itemId === project.itemId) ? project.itemId : "";
  }

  function remember(next, repaint = true) {
    get("error").textContent = "";
    if (Object.keys(next.files).length) fresh = false;
    undo.push(project);
    if (undo.length > 30) undo.shift();
    redo.length = 0;
    project = next;
    statuses = {};
    note("Unsaved changes");
    if (repaint) paint();
    else { validate(); controls(); jobs(); }
  }
  function change(plan, rename) {
    const resized = project.plan.parts.find(part => part.locked &&
      plan.parts.some(p => p.id === part.id && p.size.join() !== part.size.join()));
    if (resized) {
      paint();
      return problem("Unlock " + resized.id + " before resizing it.");
    }
    fresh = false;
    remember(reviseProject(project, plan, rename));
  }
  function history(from, to) {
    if (!from.length) return;
    to.push(project);
    project = from.pop();
    statuses = {};
    note(dirty() ? "Unsaved changes" : "Draft restored");
    paint();
  }

  function validate() {
    const report = validateItemPlan(project.plan);
    valid = report.valid;
    const issues = [...report.errors, ...report.warnings];
    get("issues").replaceChildren(...issues.map(issue => {
      const node = button([issue.path, issue.message].filter(Boolean).join(" · "), () => {
        const { parts, effects, sequences } = project.plan;
        const id = issue.nodeId;
        const seq = sequences.find(s => s.id === id || [...s.cues, ...s.decisions].some(n => n.id === id));
        if (seq) sequenceId = seq.id;
        const kind = parts.some(p => p.id === id) ? "part" : effects.some(e => e.id === id) ? "effect"
          : seq?.cues.some(c => c.id === id) ? "cue" : seq?.decisions.some(d => d.id === id) ? "decision" : "trigger";
        selection = { kind, id: id ?? sequenceId };
        view = "design";
        paint();
        get("inspector").scrollIntoView({ block: "nearest" });
      });
      node.dataset.status = report.errors.includes(issue) ? "error" : "warning";
      return node;
    }));
    return issues;
  }

  function jobs() {
    const rows = Object.entries(statuses).map(([id, { status, message }]) => {
      const row = button([id, status, message, status === "failed" && "Retry"].filter(Boolean).join(" · "), () => generate(id));
      row.disabled = status !== "failed";
      row.dataset.status = status;
      return row;
    });
    for (const effect of project.plan.effects.filter(e => e.kind === "custom_lua")) {
      const text = project.files[`handlers/${effect.id}.lua`];
      if (!text) continue;
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      const code = document.createElement("pre");
      summary.textContent = "Handler · " + effect.id;
      code.textContent = text;
      details.append(summary, code, button("Regenerate handler", () => generate(effect.id)));
      rows.push(details);
    }
    get("jobs").replaceChildren(...rows);
  }

  function destroyViews() {
    for (const panel of [stage, map, timeline, inspector, art, sketch]) panel?.destroy();
    stage = map = timeline = inspector = art = sketch = null;
    for (const panel of ["stage", "map", "timeline", "inspector", "art", "sketch"]) get(panel).replaceChildren();
  }
  function paint() {
    destroyViews();
    const { plan } = project;
    const issues = validate();
    controls();
    jobs();
    for (const name of views) get(name).hidden = name !== view;
    for (const tab of dialog.querySelectorAll("[data-view]")) tab.setAttribute("aria-pressed", tab.dataset.view === view);
    get("brief").hidden = view !== "design" && view !== "sketch";
    if (view === "settings") return itemFields(plan, change);
    if (view === "sketch") {
      sketch = mountSketch(get("sketch"), { sketch: project.sketch ?? { shapes: [], connections: [] },
        onChange: next => remember({ ...project, sketch: next }, false) });
      return;
    }
    if (view === "art") {
      art = mountArt(get("art"), { project, partId: selection?.kind === "part" ? selection.id : undefined,
        importPng: options => request("import", { options }), onChange: next => remember(next, false),
        onGenerate: generate, onError: problem });
      return;
    }
    get("name").textContent = plan.item.name;
    const seq = plan.sequences.find(s => s.id === sequenceId) ?? plan.sequences[0];
    sequenceId = seq?.id;
    selection ??= { kind: "trigger", id: sequenceId };
    get("sequence").replaceChildren(...plan.sequences.map(s => new Option(s.id + " · " + s.trigger, s.id)));
    get("sequence").value = sequenceId ?? "";
    get("add-sequence").disabled = plan.sequences.length >= 4;
    get("remove-sequence").disabled = plan.sequences.length <= 1;
    showInspector(issues);
    if (!seq) return;
    const options = { plan, sequenceId, images: project.files, issues };
    map = mountMap(get("map"), { ...options, onSelect, onMove(id, position) {
      change({ ...plan, layout: { ...plan.layout, [id]: position } });
    } });
    timeline = mountTimeline(get("timeline"), { ...options, onChange: change, onSeek: t => stage?.seek(t) });
    if (!valid) {
      get("stage").textContent = "Fix the highlighted issues to resume playback. " + issues[0].message;
      return;
    }
    const at = Math.min(tick, seq.duration);
    stage = mountStage(get("stage"), { ...options, onTick(t, state) {
      tick = t;
      timeline.setTick(t);
      map.highlight(state);
    } });
    stage.seek(at);
  }

  function onSelect(kind, id) {
    selection = { kind, id };
    showInspector(validate());
  }
  function showInspector(issues) {
    inspector?.destroy();
    get("inspector").replaceChildren();
    inspector = mountInspector(get("inspector"), {
      plan: project.plan, sequenceId, selection, issues, onChange: change, onSelect,
    });
    const part = project.plan.parts.find(p => p.id === selection.id);
    const handler = project.plan.effects.find(e => e.id === selection.id && e.kind === "custom_lua");
    if (part) get("inspector").append(button("Edit art & frames", () => { view = "art"; paint(); }));
    if (part || handler) {
      const make = button(part ? "Generate part" : "Generate handler", () => generate(selection.id));
      make.disabled = !valid || Boolean(part?.locked);
      get("inspector").append(make);
    }
  }

  function reset(next, isSaved, isNew = false) {
    undo.length = redo.length = 0;
    project = next;
    saved = isSaved ? next : null;
    built = selection = sequenceId = null;
    fresh = isNew;
    tick = 0;
    statuses = {};
    view = "design";
    get("message").value = get("error").textContent = "";
    note(isSaved ? "Draft opened" : isNew ? "New project" : "Casino example · unsaved");
    paint();
  }
  async function start(blank) {
    const next = await request("sample");
    if (blank) {
      next.plan.item = { name: "New item", description: "Restore half a heart", type: "active", quality: 1, charges: 4 };
      next.plan.parts = [];
      next.plan.sequences = [{ id: "use_item", trigger: "on_use", duration: 30, onInterrupt: "cancel",
        tracks: [], decisions: [], cues: [{ id: "activate", tick: 0 }], bindings: [{ cue: "activate", effect: "restore" }] }];
      next.plan.effects = [{ id: "restore", kind: "heal", params: { amount: 1 } }];
      next.plan.style.description = "Readable pixel art with a dark outline";
      next.plan.layout = {};
    }
    reset(next, false, blank);
  }

  async function build(only) {
    statuses = {};
    const result = await request("generate", { project, only, maxOutputTokens });
    remember(result.project, false);
    saved = project;
    statuses = result.statuses;
    fresh = false;
    if (result.built) {
      built = project;
      recent = project.itemId;
      changed = true;
      note("Validated · ready to install with Isaac closed");
    } else {
      const failure = Object.values(statuses).find(job => job.status === "failed");
      if (failure || result.error) problem(result.error || failure.message);
      note(failure || result.error ? "Draft saved · previous build kept" : "Part saved · generate to rebuild");
    }
    projects = await request("list");
    paint();
  }
  function generate(id) {
    if (!valid) return problem("Fix the draft errors before generating.");
    if (id && project.plan.parts.some(p => p.id === id)) selection = { kind: "part", id };
    return run("Generating…", () => build(id));
  }
  async function draft() {
    let picture;
    if (project.sketch?.shapes.length) {
      const canvas = sketch ?? mountSketch(get("sketch"), { sketch: project.sketch, onChange() {} });
      try { picture = await canvas.picture(); }
      finally { if (!sketch) canvas.destroy(); }
    }
    const next = await request("draft", { project, message: get("message").value, picture, fresh, maxOutputTokens });
    fresh = false;
    sequenceId = selection = null;
    tick = 0;
    view = "design";
    get("message").value = "";
    remember(next);
    note("Review the draft before generating");
    if (get("auto").checked) await build();
  }

  for (const tab of dialog.querySelectorAll("[data-view]")) tab.onclick = () => { view = tab.dataset.view; paint(); };
  get("undo").onclick = () => history(undo, redo);
  get("arrange").onclick = () => change({ ...project.plan, layout: {} });
  get("redo").onclick = () => history(redo, undo);
  get("save").onclick = () => run("Saving…", async () => {
    await request("save", { project });
    saved = project;
    projects = await request("list");
    note("Draft saved");
  });
  get("build").onclick = () => generate();
  get("install").onclick = () => run("Installing…", async () => {
    const { message } = await api.syncItem(project.itemId);
    changed = true;
    note(message);
  });
  get("brief").onsubmit = event => {
    event.preventDefault();
    run("Drafting…", draft);
  };
  get("sequence").onchange = event => {
    sequenceId = event.target.value;
    selection = null;
    tick = 0;
    paint();
  };
  get("add-sequence").onclick = () => {
    const plan = structuredClone(project.plan);
    const ids = new Set([...plan.parts, ...plan.effects, ...plan.sequences,
      ...plan.sequences.flatMap(s => [...s.cues, ...s.decisions, ...s.decisions.flatMap(d => d.outcomes)])]
      .map(node => node.id));
    let n = 1;
    while (ids.has("sequence_" + n)) n++;
    sequenceId = "sequence_" + n;
    plan.sequences.push({ id: sequenceId, trigger: "on_room_enter", duration: 60, onInterrupt: "cancel",
      tracks: [], decisions: [], cues: [], bindings: [] });
    selection = null;
    tick = 0;
    change(plan);
  };
  get("remove-sequence").onclick = () => {
    const plan = structuredClone(project.plan);
    const seq = plan.sequences.find(s => s.id === sequenceId);
    plan.sequences = plan.sequences.filter(s => s !== seq);
    for (const node of [seq, ...seq.cues, ...seq.decisions]) delete plan.layout[node.id];
    for (const part of plan.parts) {
      if (!part.slots) continue;
      for (const outcome of seq.decisions.flatMap(d => d.outcomes)) delete part.slots[outcome.id];
      if (!Object.keys(part.slots).length) delete part.slots;
    }
    selection = null;
    tick = 0;
    change(plan);
  };
  get("projects").onchange = event => {
    const id = event.target.value;
    if (!id || !leave()) return controls();
    run("Opening…", async () => reset(await request("open", { itemId: id }), true));
  };
  get("new").onclick = () => { if (leave()) run("Starting…", () => start(true)); };
  get("example").onclick = () => { if (leave()) run("Loading…", () => start(false)); };
  get("delete").onclick = () => {
    if (!window.confirm("Delete this project, history and package, and remove the item from the mod if installed?")) return;
    run("Removing…", async () => {
      await request("delete", { itemId: project.itemId });
      changed = true;
      if (recent === project.itemId) recent = null;
      projects = await request("list");
      await start(true);
    });
  };
  const close = () => { if (!busy && leave()) dialog.close(); };
  get("close").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  dialog.showModal();
  try {
    reset(initial, Boolean(itemId));
    await new Promise(resolve => dialog.addEventListener("close", resolve, { once: true }));
    return { selected: recent, changed };
  } finally {
    unsubscribe();
    destroyViews();
    if (dialog.open) dialog.close();
  }
}
