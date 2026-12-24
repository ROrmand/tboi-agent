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

export function mountWorkbench({ doc = document, api = window.workbenchApi,
  compact = window.matchMedia("(max-width: 740px)"), confirmAction = window.confirm.bind(window) } = {}) {
  const get = id => doc.getElementById(id);
  const message = get("message");
  const drawer = get("drawer");
  const drafts = new Map();
  let records = [];
  let current = null;
  let busy = false;
  let sending = false;

  function element(tag, text = "", className = "") {
    const node = doc.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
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
    else meta.push(record.installed ? "Installed" : "Not installed");
    copy.appendChild(element("small", meta.filter(Boolean).join(" · ")));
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

  function thread(pending = "") {
    get("welcome").hidden = Boolean(current || pending);
    const messages = (current?.messages ?? []).map(({ role, content }) =>
      element("p", content, role === "user" ? "user" : "assistant"));
    if (pending) messages.push(element("p", pending, "user"));
    get("messages").replaceChildren(...messages);
    get("card").hidden = !current || Boolean(pending);
    get("card").replaceChildren(...(current ? [itemView(current, false)] : []));
    get("thread").scrollTop = get("thread").scrollHeight;
  }

  function select(record) {
    drafts.set(current?.itemId ?? null, message.value);
    current = record;
    message.value = drafts.get(record?.itemId ?? null) ?? "";
    message.placeholder = record ? "Describe what to change…" : "Describe your item…";
    if (compact.matches) showLibrary(false);
    library();
    thread();
  }

  function controls() {
    message.disabled = busy;
    get("send").disabled = busy || !message.value.trim();
    for (const id of ["new-item", "advanced", "example", "retry", "items"]) get(id).inert = busy;
    for (const id of ["inspect", "validate", "reload", "sync"]) {
      get(id).disabled = busy || !current?.packageDir;
    }
    for (const id of ["refresh", "log", "launch"]) get(id).disabled = busy;
    get("delete").hidden = !current;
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
      } catch (error) {
        get("retry").hidden = false;
        throw error;
      }
    });
  }
  get("retry").addEventListener("click", load);
  get("new-item").addEventListener("click", () => run(() => select(null)));
  get("example").addEventListener("click", () => {
    message.value = "Make a red potion that gives me a damage boost.";
    controls();
    message.focus();
  });
  message.addEventListener("input", controls);
  message.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      get("composer").requestSubmit();
    }
  });
  const unsubscribe = api?.onProgress?.(line => {
    if (sending && typeof line === "string") get("progress").textContent = line;
  });
  get("composer").addEventListener("submit", event => {
    event.preventDefault();
    const text = message.value.trim();
    if (!text) return;
    return run(async () => {
      const original = message.value;
      message.value = "";
      sending = true;
      get("progress").textContent = "Working…";
      thread(text);
      try {
        const record = await api.sendMessage({ itemId: current?.itemId ?? null, message: text });
        records = [record, ...records.filter(item => item.itemId !== record.itemId)];
        select(record);
      } catch (error) {
        message.value = original;
        thread();
        throw error;
      } finally {
        sending = false;
        get("progress").textContent = "";
      }
    });
  });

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
    if (!current || !confirmAction(`Delete “${current.name}” and its conversation${current.installed ? " and remove it from the mod" : ""}?`)) return;
    const id = current.itemId;
    await api.deleteItem(id);
    records = records.filter(record => record.itemId !== id);
    drawer.close();
    select(null);
    drafts.delete(id);
  }));

  return { ready: load(), destroy: () => unsubscribe?.() };
}

if (typeof window !== "undefined") {
  const workbench = mountWorkbench();
  window.addEventListener("pagehide", workbench.destroy, { once: true });
}
