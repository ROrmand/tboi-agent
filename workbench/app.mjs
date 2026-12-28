import { DEFAULT_GENERATION_TOKENS, MIN_GENERATION_TOKENS, MAX_GENERATION_TOKENS,
  validGenerationBudget } from "../bridge/generation-budget.mjs";

export function stripIpcErrorPrefix(error, fallback = "Unexpected workbench error.") {
  const raw =
    typeof error === "string"
      ? error
      : typeof error?.message === "string"
        ? error.message
        : "";
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^(?:WorkbenchStoreError|Error):\s*/i, "")
    .trim();
  return cleaned || fallback;
}

export function describeReloadRequirement(sync) {
  const action = sync?.reloadAction;
  if (action === "restart") {
    return {
      tone: "warn",
      value: "Restart required",
      detail: sync?.message || "Close Isaac, sync changes, and relaunch.",
    };
  }
  if (action === "luamod") {
    return {
      tone: "warn",
      value: "Reload (luamod)",
      detail: sync?.message || "Lua-only change can reload via luamod.",
    };
  }
  if (action === "launch") {
    return {
      tone: "warn",
      value: "Launch to load",
      detail: sync?.message || "Sync changes and launch REPENTOGON to load.",
    };
  }
  if (sync?.state === "error") {
    return {
      tone: "error",
      value: "Check sync error",
      detail: sync?.message || "Could not determine reload or restart requirement.",
    };
  }
  return {
    tone: "neutral",
    value: "No reload needed",
    detail: sync?.message || "No mod changes pending reload or restart.",
  };
}

export function formatStatusSnapshot(snapshot, ipcError = "") {
  if (ipcError || !snapshot) {
    const message = ipcError || "Status snapshot unavailable.";
    return {
      badges: {
        app: { tone: "error", value: "IPC error", detail: message },
        bridge: { tone: "error", value: "Unavailable", detail: message },
        isaac: { tone: "error", value: "Unavailable", detail: message },
        sync: { tone: "error", value: "Unavailable", detail: message },
        reload: { tone: "error", value: "Unknown", detail: message },
      },
      errors: [message],
      checkedAtLabel: "Status check failed",
    };
  }

  const errors = [];

  const appVersion = snapshot.app?.version ? `v${snapshot.app.version}` : "ready";
  const appBadge = {
    tone: snapshot.app?.state === "ready" ? "ok" : "error",
    value: snapshot.app?.state === "ready" ? `Ready (${appVersion})` : "Error",
    detail: `Electron ${snapshot.app?.electronVersion || "n/a"} · Node ${snapshot.app?.nodeVersion || "n/a"}`,
  };

  let bridgeBadge;
  if (snapshot.bridge?.state === "running") {
    bridgeBadge = {
      tone: "ok",
      value: `Running (:${snapshot.bridge.port})`,
      detail: snapshot.bridge.message,
    };
  } else if (snapshot.bridge?.state === "stopped") {
    bridgeBadge = {
      tone: "neutral",
      value: `Stopped (:${snapshot.bridge.port})`,
      detail: snapshot.bridge.message,
    };
  } else {
    const detail = snapshot.bridge?.message || "Bridge probe error.";
    errors.push(`Bridge: ${detail}`);
    bridgeBadge = { tone: "error", value: "Error", detail };
  }

  let isaacBadge;
  if (snapshot.isaac?.state === "running") {
    const pidText =
      Array.isArray(snapshot.isaac.pids) && snapshot.isaac.pids.length > 0
        ? ` (PID ${snapshot.isaac.pids[0]})`
        : "";
    isaacBadge = {
      tone: "ok",
      value: `Running${pidText}`,
      detail: snapshot.isaac.message,
    };
  } else if (snapshot.isaac?.state === "closed") {
    isaacBadge = {
      tone: "neutral",
      value: snapshot.isaac.launcherRunning ? "Closed (Launcher open)" : "Closed",
      detail: snapshot.isaac.message,
    };
  } else {
    const detail = snapshot.isaac?.message || "Isaac process probe error.";
    errors.push(`Isaac: ${detail}`);
    isaacBadge = { tone: "error", value: "Error", detail };
  }

  let syncBadge;
  switch (snapshot.sync?.state) {
    case "synced":
      syncBadge = { tone: "ok", value: "Synced", detail: snapshot.sync.message };
      break;
    case "lua-only":
      syncBadge = { tone: "warn", value: "Lua changed", detail: snapshot.sync.message };
      break;
    case "restart-required":
      syncBadge = { tone: "warn", value: "XML / ID changed", detail: snapshot.sync.message };
      break;
    case "idle":
      syncBadge = { tone: "neutral", value: "Idle", detail: snapshot.sync.message };
      break;
    case "unknown":
      syncBadge = { tone: "neutral", value: "Unknown", detail: snapshot.sync.message };
      break;
    default: {
      const detail = snapshot.sync?.message || "Mod sync probe error.";
      errors.push(`Mod sync: ${detail}`);
      syncBadge = { tone: "error", value: "Error", detail };
      break;
    }
  }

  const reloadBadge = describeReloadRequirement(snapshot.sync);

  let checkedAtLabel = "Checked just now";
  if (snapshot.checkedAt) {
    const parsed = new Date(snapshot.checkedAt);
    if (!Number.isNaN(parsed.getTime())) {
      checkedAtLabel = `Checked ${parsed.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })}`;
    }
  }

  return {
    badges: {
      app: appBadge,
      bridge: bridgeBadge,
      isaac: isaacBadge,
      sync: syncBadge,
      reload: reloadBadge,
    },
    errors,
    checkedAtLabel,
  };
}


function timeLabel(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { month: "short", day: "numeric" });
}

async function readPicture(file) {
  if (file.size > 5 * 1024 * 1024) throw new Error("Each picture must be 5 MiB or smaller.");
  const invalid = new Error("Choose a valid static PNG, JPEG or WebP picture.");
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw invalid;
  const data = await file.arrayBuffer();
  const decoder = new ImageDecoder({ data, type: file.type });
  try {
    await decoder.tracks.ready;
    if (decoder.tracks.selectedTrack?.frameCount !== 1 || decoder.tracks.selectedTrack.animated) throw invalid;
  } catch {
    throw invalid;
  } finally {
    decoder.close();
  }
  return `data:${file.type};base64,${new Uint8Array(data).toBase64()}`;
}

export function mountWorkbench({ doc = document, api = window.workbenchApi,
  compact = window.matchMedia("(max-width: 740px)"), confirmAction = window.confirm.bind(window) } = {}) {
  const get = id => doc.getElementById(id);
  const message = get("message");
  const drawer = get("drawer");
  const limit = get("token-limit");
  const storageKey = "workbench.generationTokens";
  let maxOutputTokens = DEFAULT_GENERATION_TOKENS;
  try {
    const saved = Number(doc.defaultView?.localStorage.getItem(storageKey));
    if (validGenerationBudget(saved)) maxOutputTokens = saved;
  } catch { /* Storage may be disabled. Keep the session setting. */ }
  limit.min = MIN_GENERATION_TOKENS;
  limit.max = MAX_GENERATION_TOKENS;
  limit.value = String(maxOutputTokens);
  function saveLimit() {
    const value = Number(limit.value);
    if (!validGenerationBudget(value)) return;
    maxOutputTokens = value;
    try {
      doc.defaultView?.localStorage?.setItem(storageKey, String(value));
    } catch { /* Continue with the current session setting. */ }
  }
  limit.addEventListener("change", saveLimit);
  const conversationKey = "workbench.conversationId";
  const draftKey = record => record?.conversationId ?? record?.itemId ?? null;
  const drafts = new Map();
  let references = [];
  let records = [];
  let current = null;
  let busy = false;
  const activities = new Map();
  let sending = null;
  const conversation = get("thread");

  function following() {
    return conversation.scrollHeight - conversation.clientHeight - conversation.scrollTop <= 40;
  }

  function element(tag, text = "", className = "") {
    const node = doc.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  }

  function appendPreviews(parent, previews, frames = false) {
    if (!Array.isArray(previews)) return;
    for (const preview of previews) {
      if (typeof preview?.id !== "string" || !preview.id.trim() || typeof preview.dataUrl !== "string" ||
          !/^data:image\/(?:png|webp);base64,[a-z0-9+/]+=*$/i.test(preview.dataUrl)) continue;
      const strip = element("span", "", "frames");
      const label = preview.id.trim().replaceAll("_", " ");
      const img = element("img");
      img.src = preview.dataUrl;
      img.alt = frames ? `${label} frames` : label;
      img.addEventListener("error", () => { strip.hidden = true; });
      strip.replaceChildren(element("small", label), img);
      if (preview.id === "effect" && preview.dataUrl.startsWith("data:image/webp;")) {
        const replay = element("button", "Replay");
        replay.type = "button";
        replay.addEventListener("click", () => { img.src = preview.dataUrl; });
        strip.appendChild(replay);
      }
      parent.appendChild(strip);
    }
  }

  let stopSequence;
  let playbackId = 0;

  function appendStoryboard(card, record) {
    const stages = record.intent?.storyboard;
    if (!Array.isArray(stages) || !stages.length || stages.some(stage => !stage?.asset)) return;
    const panel = element("section", "", "storyboard");
    const list = element("ol");
    const screen = element("div", "", "sequence-screen");
    const play = element("button", "Play sequence");
    const edit = element("button", "Edit in chat");
    const previews = Array.isArray(record.effectPreviews) ? record.effectPreviews : [];
    const sequence = stages.map(({ asset, clip, event, description, end, motion }) => {
      const id = asset === "placed_object" ? (clip === "Arm" ? "placed_object_arm" : "placed_object_idle") : asset;
      const url = asset === "tear" ? record.tearDataUrl : previews.find(p => p?.id === id)?.dataUrl;
      const available = typeof url === "string" && /^data:image\/webp;base64,[a-z0-9+/]+=*$/i.test(url);
      const ticks = asset === "placed_object" ? 24 : asset === "effect" ? 12 : 16;
      const row = element("li");
      const label = [event, String(asset).replaceAll("_", " "), clip].filter(Boolean).join(" · ");
      row.replaceChildren(element("b", label), element("div", description),
        element("small", [motion, end && `Ends on ${end}`, `${ticks} ticks`, !available && "Preview unavailable"].filter(Boolean).join(" · ")));
      list.appendChild(row);
      return { row, label, url, ticks, available };
    });
    play.disabled = sequence.some(stage => !stage.available);
    let timer;
    let active;
    function clearStage() {
      clearTimeout(timer);
      screen.replaceChildren();
      if (active) active.setAttribute("aria-current", "false");
      active = null;
    }
    stopSequence = clearStage;
    function show(index) {
      clearStage();
      if (index === sequence.length) return;
      const { row, label, url, ticks } = sequence[index];
      active = row;
      row.setAttribute("aria-current", "step");
      const img = element("img");
      img.alt = label;
      // Give each run its own image resource so a finished one-shot elsewhere can't freeze this clip.
      img.src = url.replace(";base64,", `;playback=${++playbackId};base64,`);
      screen.appendChild(img);
      timer = setTimeout(() => show(index + 1), Math.round(ticks * 1000 / 30));
    }
    play.addEventListener("click", () => {
      play.textContent = "Replay sequence";
      show(0);
    });
    edit.addEventListener("click", () => {
      if (!message.value.trim()) message.value = "Change the storyboard so that ";
      controls();
      message.focus();
    });
    const actions = element("div", "", "tools");
    actions.replaceChildren(play, edit);
    panel.replaceChildren(element("h3", "Storyboard"), list,
      element("small", "Representative timing at 30 fps. In game, events determine when each stage ends."),
      screen, actions);
    card.appendChild(panel);
  }

  function itemView(record, row) {
    const node = element(row ? "button" : "div", "", row ? "row" : "item");
    const slot = element("span", "?", "slot");
    if (/^data:image\/png;base64,/i.test(record.iconDataUrl)) {
      const img = element("img");
      img.alt = "";
      img.src = record.iconDataUrl;
      img.addEventListener("error", () => { slot.textContent = "?"; });
      slot.replaceChildren(img);
    }
    const copy = element("span", "", "copy");
    copy.appendChild(element("strong", record.name));
    copy.appendChild(element("span", record.description, "effect"));
    const meta = [`Quality ${record.quality ?? "?"}`, record.itemType];
    if (row) meta.push(timeLabel(record.updatedAt));
    else meta.push(record.installed ? "Installed" : record.previouslyInstalled ? "Earlier version installed" : "Not installed");
    copy.appendChild(element("small", meta.filter(Boolean).join(" · ")));
    if (!row) {
      appendPreviews(copy, [{ id: "tear", dataUrl: record.tearDataUrl }], true);
      appendPreviews(copy, record.effectPreviews, true);
    }
    node.replaceChildren(slot, copy);
    if (row) {
      node.title = [record.name, record.description, record.updatedAt].join("\n");
      node.setAttribute("aria-current", record.itemId === current?.itemId);
      node.addEventListener("click", () => run(async () => {
        const opened = await api.openItem(record.itemId);
        select(opened);
      }));
    }
    return node;
  }

  function library() {
    get("count").textContent = String(records.length);
    get("items").replaceChildren(...(records.length
      ? records.map(record => itemView(record, true))
      : [element("p", "Your items will appear here.", "empty")]));
  }

  function showLibrary(open) {
    get("library").hidden = !open;
    get("toggle-library").setAttribute("aria-expanded", open);
  }
  showLibrary(!compact.matches);
  compact.addEventListener("change", () => showLibrary(!compact.matches));
  get("toggle-library").addEventListener("click", () => showLibrary(get("library").hidden));
  get("thread").addEventListener("click", () => { if (compact.matches) showLibrary(false); });

  function thumbnails(urls, removable = false) {
    return urls.map((url, index) => {
      const frame = element("span", "", "picture");
      const img = element("img");
      img.src = url;
      img.alt = `Reference picture ${index + 1}`;
      frame.appendChild(img);
      if (removable) {
        const remove = element("button", "×");
        remove.type = "button";
        remove.setAttribute("aria-label", `Remove picture ${index + 1}`);
        remove.addEventListener("click", () => {
          references.splice(index, 1);
          showPictures();
          controls();
          message.focus();
        });
        frame.appendChild(remove);
      }
      return frame;
    });
  }

  function showPictures() {
    get("references").replaceChildren(...thumbnails(references, true));
    get("picture-note").hidden = !references.length;
  }

  function thread(pending, follow = true) {
    get("welcome").hidden = Boolean(current || pending || activities.size);
    const history = [...(current?.messages ?? [])];
    if (pending) history.push(pending);
    const messages = history.map(({ role, content, references, previews }) => {
      const row = element("p", content, role === "user" ? "user" : "assistant");
      if (Array.isArray(references) && references.length) {
        const pictures = element("span", "", "pictures");
        const urls = references.filter(url => /^data:image\/(png|jpeg|webp);base64,/i.test(url));
        pictures.replaceChildren(...thumbnails(urls));
        row.appendChild(pictures);
      }
      if (role === "assistant") appendPreviews(row, previews);
      return row;
    });
    for (const [index, activity] of activities) {
      messages[index] = [activity, ...(messages[index] ? [messages[index]] : [])];
    }
    get("messages").replaceChildren(...messages.flat());
    get("package-actions").hidden = get("card").hidden = !current?.itemId || Boolean(pending);
    stopSequence?.();
    stopSequence = null;
    get("card").replaceChildren(...(current?.itemId ? [itemView(current, false)] : []));
    if (current?.itemId && !pending) appendStoryboard(get("card"), current);
    if (follow) conversation.scrollTop = conversation.scrollHeight;
  }

  function select(record, follow = true) {
    if (!sending && (!record || draftKey(record) !== draftKey(current))) activities.clear();
    drafts.set(draftKey(current), { text: message.value, references });
    current = record;
    if (!sending && record?.failed && record.messages?.length) {
      const index = record.messages.length - 1;
      if (!activities.has(index)) startActivity(index).finish(true);
    }
    try {
      const storage = doc.defaultView?.localStorage;
      if (record?.conversationId) storage?.setItem(conversationKey, record.conversationId);
      else storage?.removeItem(conversationKey);
    } catch { /* Continue without relaunch persistence. */ }
    const draft = drafts.get(draftKey(record));
    message.value = draft?.text ?? "";
    references = draft?.references ?? [];
    showPictures();
    message.placeholder = record ? "Ask a question or request a change…" : "Describe an item or ask a question…";
    if (compact.matches) showLibrary(false);
    library();
    thread(null, follow);
  }

  function controls() {
    message.disabled = busy;
    limit.disabled = busy;
    get("attach").disabled = busy || references.length >= 4;
    get("references").inert = busy;
    get("retry-draft").hidden = !current?.draftIntent && !current?.lastError && !(current?.failed && current.turnKind === "generate");
    get("retry-draft").disabled = busy;
    get("send").disabled = busy || !message.value.trim();
    for (const id of ["new-item", "advanced", "example", "retry", "items", "open-editor"]) get(id).inert = busy;
    for (const id of ["inspect", "validate", "reload", "sync"]) {
      get(id).disabled = busy || !current?.packageDir;
    }
    for (const id of ["refresh", "log", "launch"]) get(id).disabled = busy;
    get("package-actions").inert = busy;
    get("delete").hidden = !current?.itemId;
    get("delete").disabled = busy;
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    controls();
    get("error").textContent = get("tool-error").textContent = "";
    try {
      await action();
    } catch (error) {
      get(drawer.open ? "tool-error" : "error").textContent = stripIpcErrorPrefix(error);
    } finally {
      busy = false;
      controls();
      if (!drawer.open && (get("library").hidden || !compact.matches)) message.focus();
    }
  }

  function load() {
    return run(async () => {
      get("retry").hidden = true;
      try {
        records = await api.listItems();
        library();
        let id;
        try { id = doc.defaultView?.localStorage?.getItem(conversationKey); } catch { /* Optional. */ }
        if (!current && id) select(await api.resumeConversation(id));
      } catch (error) {
        get("retry").hidden = false;
        throw error;
      }
    });
  }
  get("retry").addEventListener("click", load);
  get("open-editor").addEventListener("click", () => run(async () => {
    const { openEditor } = await import("./editor/editor.mjs");
    const { selected, changed } = await openEditor({
      api, maxOutputTokens, itemId: current?.intent?.editorHash ? current.itemId : null,
    });
    if (!changed) return;
    records = await api.listItems();
    if (selected) select(await api.openItem(selected));
    else if (current?.itemId && !records.some(item => item.itemId === current.itemId)) select(null);
    else library();
  }));
  get("new-item").addEventListener("click", () => run(() => select(null)));
  get("example").addEventListener("click", () => {
    message.value = "Make a red potion that gives me a damage boost.";
    controls();
    message.focus();
  });
  function attach(files) {
    if (!files.length) return;
    return run(async () => {
      if (references.length + files.length > 4) throw new Error("Attach up to 4 pictures per message.");
      references.push(...await Promise.all(files.map(readPicture)));
      showPictures();
    });
  }
  const picker = get("pictures");
  get("attach").addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    const files = [...picker.files];
    picker.value = "";
    return attach(files);
  });
  get("composer").addEventListener("dragover", event => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  });
  get("composer").addEventListener("drop", event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    return attach([...event.dataTransfer.files]);
  });
  get("composer").addEventListener("paste", event => {
    if (!event.clipboardData.files.length) return;
    event.preventDefault();
    return attach([...event.clipboardData.files]);
  });
  message.addEventListener("input", controls);
  message.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      get("composer").requestSubmit();
    }
  });
  const unsubscribeArt = api?.onArtStatus?.(line => {
    if (typeof line === "string") get("art-status").textContent = line.trim();
  });
  function startActivity(index) {
    const panel = element("details", "", "activity");
    const summary = element("summary", "Working…");
    const steps = element("ol");
    panel.dataset.state = "running";
    panel.open = true;
    panel.replaceChildren(summary, steps);
    activities.set(index, panel);
    let last;
    return {
      append(line) {
        if (last) last.dataset.state = "done";
        last = element("li", line);
        last.dataset.state = "running";
        steps.appendChild(last);
        summary.textContent = `Working · Step ${steps.children.length}`;
      },
      finish(failed, replyIndex = index) {
        const count = steps.children.length;
        panel.dataset.state = failed ? "failed" : "done";
        if (last) last.dataset.state = panel.dataset.state;
        summary.textContent = (failed ? "Failed" : "Completed") +
          (count ? ` · ${count} step${count === 1 ? "" : "s"}` : "");
        if (!failed && following()) panel.open = false;
        if (replyIndex !== index) {
          activities.delete(index);
          activities.set(replyIndex, panel);
        }
      },
    };
  }
  const unsubscribe = api?.onProgress?.(line => {
    if (!sending || typeof line !== "string" || !line.trim()) return;
    const follow = following();
    sending.append(line.trim());
    if (follow) conversation.scrollTop = conversation.scrollHeight;
  });
  get("composer").addEventListener("submit", event => {
    event.preventDefault();
    const text = message.value.trim();
    if (text) return send(text);
  });
  for (const [id, text] of Object.entries({
    install: "Install package", design: "Explain design", artwork: "Show artwork", animations: "Show animations",
  })) {
    get(id).addEventListener("click", () => {
      if (current?.itemId) return send(text, true);
    });
  }

  get("retry-draft").addEventListener("click", () => send("Retry", true));

  function send(text, shortcut = false) {
    return run(async () => {
      saveLimit();
      const pictures = shortcut ? [] : references;
      const length = current?.messages?.length ?? 0;
      activities.delete(length);
      sending = startActivity(length + 1);
      thread({ role: "user", content: text, references: pictures });
      const input = { itemId: current?.itemId ?? null, message: text, maxOutputTokens };
      if (current?.conversationId) input.conversationId = current.conversationId;
      if (pictures.length) input.references = pictures;
      let record;
      try {
        record = await api.sendMessage(input);
      } catch (error) {
        const follow = following();
        sending.finish(true, length);
        sending = null;
        thread(null, follow);
        throw error;
      }
      const follow = following();
      const replyIndex = record.messages.at(-1)?.role === "assistant"
        ? record.messages.length - 1 : record.messages.length;
      sending.finish(record.failed, replyIndex);
      if (!shortcut) {
        message.value = "";
        references = [];
      }
      if (record.itemId) records = [record, ...records.filter(item => item.itemId !== record.itemId)];
      try {
        select(record, follow);
      } finally {
        sending = null;
      }
    });
  }

  async function status() {
    const area = get("status-bar");
    area.textContent = "Checking…";
    let snapshot;
    try {
      snapshot = await api.getStatus(current?.packageDir);
    } catch (error) {
      area.textContent = "Status unavailable";
      throw error;
    }
    const { badges, errors, checkedAtLabel } = formatStatusSnapshot(snapshot);
    area.replaceChildren(...Object.entries(badges).map(([key, badge]) => {
      const row = element("div", key);
      row.dataset.tone = badge.tone;
      row.title = badge.detail;
      row.appendChild(element("strong", badge.value));
      return row;
    }), element("small", errors.join(" ") || checkedAtLabel));
  }
  get("advanced").addEventListener("click", () => run(async () => {
    get("package-name").textContent = current?.name || "Package";
    get("package-path").textContent = current?.packageDir || "Select an item with a package to inspect it.";
    get("result").textContent = "";
    get("details").replaceChildren();
    drawer.showModal();
    await status();
  }));
  get("close").addEventListener("click", () => drawer.close());
  get("refresh").addEventListener("click", () => run(status));
  const tools = {
    inspect: dir => api.inspectPackage(dir),
    validate: dir => api.validatePackage(dir),
    reload: dir => api.getReloadGuidance(dir),
    sync: async () => {
      const { record, message } = await api.syncItem(current.itemId);
      records = [record, ...records.filter(item => item.itemId !== record.itemId)];
      select(record);
      get("package-path").textContent = record.packageDir;
      return { message };
    },
    launch: () => api.launchRepentogon(),
    log: () => api.openLog(),
  };
  for (const [id, invoke] of Object.entries(tools)) {
    get(id).addEventListener("click", () => run(async () => {
      get("result").textContent = "";
      get("details").replaceChildren();
      const result = await invoke(current?.packageDir);
      if (id === "inspect") {
        for (const key of ["spec", "lua", "xml", "validation"]) {
          const section = element("details");
          const value = result[key];
          section.appendChild(element("summary", key.toUpperCase()));
          section.appendChild(element("pre", typeof value === "string" ? value : JSON.stringify(value, null, 2)));
          get("details").appendChild(section);
        }
      } else {
        get("result").textContent = result.message || JSON.stringify(result.guidance ?? result, null, 2);
      }
      if (id === "sync" || id === "launch") await status();
    }));
  }
  get("delete").addEventListener("click", () => run(async () => {
    if (!current || !confirmAction(`Delete “${current.name}” and its conversation${current.installed || current.previouslyInstalled ? " and remove it from the mod" : ""}?`)) return;
    const key = draftKey(current);
    const id = current.itemId;
    await api.deleteItem(id);
    records = records.filter(record => record.itemId !== id);
    drawer.close();
    select(null);
    drafts.delete(key);
  }));

  return { ready: load(), destroy() { stopSequence?.(); unsubscribe?.(); unsubscribeArt?.(); } };
}

if (typeof window !== "undefined") {
  const workbench = mountWorkbench();
  window.addEventListener("pagehide", workbench.destroy, { once: true });
}
