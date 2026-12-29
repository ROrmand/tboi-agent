import { validateItemPlan } from "../../bridge/item-plan.mjs";
import { pendingArt, reviseProject } from "../../bridge/plan-revision.mjs";
import { mountStage } from "./stage.mjs";
import { mountMap } from "./map.mjs";
import { mountTimeline } from "./timeline.mjs";
import { mountInspector } from "./inspector.mjs";
import { mountArt } from "./art.mjs";

function button(doc, label, onClick) {
  const node = doc.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.onclick = onClick;
  return node;
}

function itemFields(root, plan, change) {
  const doc = root.ownerDocument;
  const fields = [
    ["Name · in-game pickup text", "item", "name"], ["Description · in-game pickup text", "item", "description"],
    ["Type", "item", "type", ["active", "passive"]], ["Quality", "item", "quality", [0, 1, 2, 3, 4]],
    ["Charges", "item", "charges", Array.from({ length: 13 }, (_, i) => i)],
    ["Art direction", "style", "description"], ["Palette · comma-separated hex colors", "style", "palette"],
  ];
  root.replaceChildren(...fields.map(([label, group, key, options]) => {
    const field = doc.createElement("label");
    field.textContent = label;
    const control = doc.createElement(options ? "select" : "input");
    if (group === "item" && (key === "name" || key === "description")) control.maxLength = 64;
    if (options) for (const option of options) control.add(new doc.defaultView.Option(option, option));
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

export function mountEditor({ doc, api, run, problem, budget, onSaved, onReference, onView, onUpdate, onBuildStart }) {
  const get = name => doc.getElementById("ed-" + name);
  const action = (label, click) => button(doc, label, click);
  const request = (action, input = {}) => api.editor({ action, ...input });
  const undo = [], redo = [];
  let project = null, saved = null, view = "chatbot", valid = false;
  let selection, sequenceId, tick = 0, statuses = {};
  let stage, map, timeline, inspector, art;
  const note = message => { get("note").textContent = message; };
  const unsubscribe = api.onEditorProgress?.(update => {
    statuses[update.id] = update;
    note([update.id, update.status, update.message].filter(Boolean).join(" · "));
    jobs();
  });

  function controls(busy) {
    get("undo").hidden = get("redo").hidden = !project;
    get("undo").disabled = busy || !undo.length;
    get("redo").disabled = busy || !redo.length;
    get("save").disabled = busy || !valid || saved === project;
    get("build").disabled = busy || !valid;
    const pending = project ? pendingArt(project) : [];
    get("pending").hidden = busy || !pending.length;
    get("pending").textContent = pending.length
      ? "Awaiting redraw · " + pending.map(id => id.replaceAll("_", " ")).join(", ") : "";
    if (project) get("name").textContent = project.plan.item.name;
  }

  function remember(next, repaint = true) {
    problem(null);
    undo.push(project);
    if (undo.length > 30) undo.shift();
    redo.length = 0;
    project = next;
    statuses = {};
    note("Unsaved changes");
    if (repaint) paint();
    else { validate(); onUpdate(); jobs(); }
  }
  function change(plan, rename) {
    const resized = project.plan.parts.find(part => part.locked &&
      plan.parts.some(p => p.id === part.id && p.size.join() !== part.size.join()));
    if (resized) {
      paint();
      return problem("Unlock " + resized.id + " before resizing it.");
    }
    remember(reviseProject(project, plan, rename));
  }
  function history(from, to) {
    if (!from.length) return;
    to.push(project);
    project = from.pop();
    statuses = {};
    note(project !== saved ? "Unsaved changes" : "Draft restored");
    paint();
  }

  function validate() {
    const report = validateItemPlan(project.plan);
    valid = report.valid;
    const issues = [...report.errors, ...report.warnings];
    // Keep non-blocking hints on their boxes, including cues used only as preview markers.
    get("issues").replaceChildren(...report.errors.map(issue => {
      const label = issue.nodeId?.replaceAll("_", " ") ?? issue.path;
      const node = action(label + " · " + issue.message, () => {
        const { parts, effects, sequences } = project.plan;
        const id = issue.nodeId;
        const seq = sequences.find(s => s.id === id || [...s.cues, ...s.decisions].some(n => n.id === id));
        if (seq) sequenceId = seq.id;
        const kind = parts.some(p => p.id === id) ? "part" : effects.some(e => e.id === id) ? "effect"
          : seq?.cues.some(c => c.id === id) ? "cue" : seq?.decisions.some(d => d.id === id) ? "decision" : "trigger";
        selection = { kind, id: id ?? sequenceId };
        onView(issue.path.startsWith("item.") || issue.path.startsWith("style.") ? "advanced" : "sequence");
      });
      node.title = issue.path;
      node.dataset.status = "error";
      return node;
    }));
    return issues;
  }

  function jobs() {
    const rows = Object.entries(statuses).map(([id, { status, message }]) => {
      const row = action([id, status, message, status === "failed" && "Retry"].filter(Boolean).join(" · "), () => generate(id));
      row.disabled = status !== "failed";
      row.dataset.status = status;
      return row;
    });
    for (const effect of project.plan.effects.filter(e => e.kind === "custom_lua")) {
      const text = project.files[`handlers/${effect.id}.lua`];
      if (!text) continue;
      const details = doc.createElement("details");
      const summary = doc.createElement("summary");
      const code = doc.createElement("pre");
      summary.textContent = "Handler · " + effect.id;
      code.textContent = text;
      details.append(summary, code, action("Regenerate handler", () => generate(effect.id)));
      rows.push(details);
    }
    get("jobs").replaceChildren(...rows);
  }

  function destroyViews() {
    for (const panel of [stage, map, timeline, inspector, art]) panel?.destroy();
    stage = map = timeline = inspector = art = null;
    for (const panel of ["stage", "map", "timeline", "inspector", "art", "fields"]) get(panel).replaceChildren();
  }

  function paint() {
    destroyViews();
    const issues = project ? validate() : [];
    onUpdate();
    get("settings").hidden = !project;
    get("empty").hidden = Boolean(project);
    get("switcher").hidden = get("canvas").hidden = !project;
    if (view === "assets") {
      art = mountArt(get("art"), { project, partId: selection?.kind === "part" ? selection.id : undefined,
        importPng: options => request("import", { options }), onChange: next => remember(next, false),
        onReference, onGenerate: generate, onError: problem });
      if (project) jobs();
      return;
    }
    if (!project) return;
    const { plan } = project;
    if (view === "advanced") return itemFields(get("fields"), plan, change);
    if (view !== "sequence") return;
    const seq = plan.sequences.find(s => s.id === sequenceId) ?? plan.sequences[0];
    sequenceId = seq?.id;
    get("sequence").replaceChildren(...plan.sequences.map(s =>
      new doc.defaultView.Option((s.id + " · " + s.trigger).replaceAll("_", " "), s.id)));
    get("sequence").value = sequenceId ?? "";
    get("add-sequence").disabled = plan.sequences.length >= 4;
    get("remove-sequence").disabled = plan.sequences.length <= 1;
    if (!seq) return;
    const options = { plan, sequenceId, images: project.files, issues };
    map = mountMap(get("map"), { ...options, selection, onSelect, onChange: change, onAddSequence: addSequence, onMove(id, position) {
      change({ ...plan, layout: { ...plan.layout, [id]: position } });
    } });
    showInspector(issues);
    if (!valid) {
      get("stage").textContent = "Fix the highlighted issues to resume playback. " + issues[0].message;
      return;
    }
    const at = Math.min(tick, seq.duration);
    stage = mountStage(get("stage"), { ...options, onTick(t, state) {
      tick = t;
      timeline?.setTick(t);
      map.highlight(state);
    } });
    stage.seek(at);
  }

  function onSelect(kind, id) {
    selection = kind && id ? { kind, id } : null;
    get("motion").open = false;
    showInspector(validate());
  }

  function showInspector(issues) {
    inspector?.destroy();
    timeline?.destroy();
    get("inspector").replaceChildren();
    get("timeline").replaceChildren();
    get("properties").hidden = !selection;
    if (!selection) {
      inspector = timeline = null;
      return;
    }
    inspector = mountInspector(get("inspector"), {
      plan: project.plan, sequenceId, selection, issues, onChange: change, onSelect,
    });
    const part = project.plan.parts.find(p => p.id === selection.id);
    if (part) get("inspector").append(action("View assets", () => onView("assets")));
    get("motion").hidden = !part && selection.kind !== "cue";
    if (!get("motion").hidden) {
      timeline = mountTimeline(get("timeline"), { plan: project.plan, sequenceId, issues,
        onChange: change, onSeek: t => stage?.seek(t) });
      timeline.setTick(tick);
    }
  }

  function reset(next, isSaved = true) {
    undo.length = redo.length = 0;
    project = next;
    saved = isSaved ? next : null;
    selection = sequenceId = null;
    tick = 0;
    valid = false;
    statuses = {};
    get("motion").open = false;
    get("issues").replaceChildren();
    get("jobs").replaceChildren();
    note(next ? isSaved ? "Draft saved" : "Unsaved draft" : "");
  }

  async function save() {
    if (!valid) throw new Error("Fix the highlighted draft errors before saving or revising.");
    await request("save", { project });
    saved = project;
    note("Draft saved");
    await onSaved(project.itemId);
  }

  async function build(only) {
    if (!valid) throw new Error("Fix the draft errors before generating.");
    statuses = {};
    onBuildStart();
    note("Generating…");
    let result;
    try {
      result = await request("generate", { project, only, maxOutputTokens: budget() });
    } catch (error) {
      note("Generation failed · draft kept");
      throw error;
    }
    remember(result.project, false);
    saved = project;
    statuses = result.statuses;
    if (result.built) note("Validated · ready to install with Isaac closed");
    else {
      const failure = Object.values(statuses).find(job => job.status === "failed");
      if (failure || result.error) problem(result.error || failure.message);
      note(failure || result.error ? "Draft saved · previous build kept" : "Asset saved · generate to rebuild");
    }
    onView("assets");
    await onSaved(project.itemId);
  }

  function generate(id) {
    if (!valid) return problem("Fix the draft errors before generating.");
    if (id && project.plan.parts.some(p => p.id === id)) selection = { kind: "part", id };
    return run(() => build(id));
  }

  get("dismiss").onclick = () => { selection = null; paint(); };
  get("undo").onclick = () => history(undo, redo);
  get("arrange").onclick = () => change({ ...project.plan, layout: {} });
  get("redo").onclick = () => history(redo, undo);
  get("save").onclick = () => run(save);
  get("build").onclick = () => generate();
  get("sequence").onchange = event => {
    sequenceId = event.target.value;
    selection = null;
    tick = 0;
    paint();
  };
  get("add-sequence").onclick = addSequence;
  function addSequence() {
    if (project.plan.sequences.length >= 4) return problem("An item supports up to four sequences.");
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
  }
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

  return {
    reset, controls, save, build,
    show(name) { view = name; paint(); },
    get dirty() { return project !== saved; },
    get plan() { return project?.plan; },
    destroy() { unsubscribe?.(); destroyViews(); },
  };
}
