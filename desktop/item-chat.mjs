import { DEFAULT_GENERATION_TOKENS, validGenerationBudget } from "../bridge/generation-budget.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createConversationStore, isAssetPreviewUrl } from "../bridge/item-conversations.mjs";
import { artTargets, classifyTurn, resumesDraft, recentMemory, answerQuestion } from "../bridge/item-dialogue.mjs";
import { reviseArt } from "../bridge/art-revision.mjs";
import { sanitizeAuthorErrorMessage, slugifyItemId } from "../bridge/item-author.mjs";
import { computePackageManifest, ITEM_ID_PATTERN } from "../bridge/item-package.mjs";
import { validateItemPackage } from "../bridge/item-validate.mjs";
import { prepareReferences } from "../bridge/item-references.mjs";
import { draftPlan } from "../bridge/plan-draft.mjs";
import { reviseProject } from "../bridge/plan-revision.mjs";

const triggers = {
  on_use: "When you use the item", on_fire: "When you fire a tear",
  on_hit: "When a tear hits an enemy", on_kill: "When you kill an enemy",
  on_room_enter: "When you enter a room", on_room_clear: "When you clear a room",
};

function effectText({ kind, params: p }) {
  switch (kind) {
    case "stat_boost": return `+${p.amount} ${p.stat} for the room`;
    case "heal": return `restore ${p.amount / 2} heart${p.amount === 2 ? "" : "s"}`;
    case "give_pickup": return `give ${p.amount} ${p.pickup}${p.amount === 1 ? "" : "s"}`;
    case "damage_radius": return `deal ${p.damage} damage to nearby enemies`;
    case "status_radius": return `${p.status} nearby enemies for ${p.duration} ticks`;
    case "custom_lua": return p.summary;
  }
}

function planSummary({ item, sequences, parts, effects }) {
  const words = id => id.replaceAll("_", " ");
  const lines = [item.name];
  if (parts.length) lines.push("Visuals include " + parts.map(part => words(part.id)).join(", ") + ".");
  for (const { trigger, id, cues, decisions, bindings } of sequences) {
    lines.push(`${triggers[trigger]}, the ${words(id)} sequence starts.`);
    const weights = new Map(decisions.flatMap(d => d.outcomes.map(o => [o.id, o.weight])));
    for (const cue of cues.toSorted((a, b) => (a.tick ?? Infinity) - (b.tick ?? Infinity))) {
      const time = cue.event ? "on impact" : `at tick ${cue.tick}`;
      const actions = bindings.filter(b => b.cue === cue.id);
      const gameplay = actions.filter(b => b.effect);
      const steps = (gameplay.length ? gameplay : actions).map(b =>
        (b.outcome ? `${words(b.outcome)} (${weights.get(b.outcome)}%) → ` : "") +
        (b.effect ? effectText(effects.find(e => e.id === b.effect)) : `play ${words(b.clip)} on ${words(b.part)}`));
      lines.push(`• ${words(cue.id)} ${time}` + (steps.length ? " — " + steps.join(" / ") : ""));
    }
  }
  return lines.join("\n") + "\n\nOpen Sequence to review the timing and effects.";
}

function editorRecord(itemId, record, details) {
  const { name, description, type, quality } = details?.plan.item ?? {};
  const buildCurrent = Boolean(record?.intent?.editorHash && details?.buildHash === record.intent.editorHash);
  return {
    itemId, messages: [], installed: false, ...record, editorProject: true, buildCurrent,
    ...(details && { name, description, itemType: type, quality }),
    conversationId: details?.conversationId ?? record?.conversationId ?? "item-" + itemId,
    ...(!buildCurrent && record?.installed && { installed: false, previouslyInstalled: true }),
  };
}

function checkId(itemId) {
  if (typeof itemId !== "string" || !ITEM_ID_PATTERN.test(itemId)) {
    throw new Error("Invalid library item.");
  }
}

function malformedIntent(detail) {
  const reason = typeof detail === "string" && detail.trim() ? ` ${detail.trim()}` : "";
  return new Error(`I couldn't read the generated item details.${reason} Your draft is still here. Try sending it again.`);
}

function checkIntent(intent, onProgress) {
  if (intent.effect === "unsupported" || intent.fidelity === "blocked") {
    throw new Error((intent.reason || "I can't build that mechanic yet.") + " Your draft is still here.");
  }
  if (intent.effect !== "custom") return;
  if (!intent.delivered?.trim()) throw malformedIntent("The reply omitted the delivered behavior.");
  if (intent.fidelity === "exact") return;
  if (intent.fidelity !== "lookalike" || !intent.gap?.trim()) {
    throw malformedIntent("The lookalike reply omitted what differs from the wish.");
  }
  onProgress("Building an approximation of the requested behavior");
}

function design(item, detailed = false) {
  const { intent } = item;
  const behavior = intent?.delivered || intent?.gameplaySummary || item.description;
  const plan = detailed && intent?.composition;
  return [
    [item.name ?? intent.name, `Quality ${item.quality ?? intent.quality}`, item.itemType ?? intent.itemType].join(" · "),
    behavior, intent?.gap && "What differs: " + intent.gap,
    detailed && intent?.gameplaySummary !== behavior && intent?.gameplaySummary,
    plan && [plan.triggers.join(", "), ...plan.actions].join(" → "),
    plan && "The design uses " + [...plan.callbacks, ...plan.apis].join(", ") + ".",
    detailed && intent?.artDirection,
  ].filter(Boolean).join("\n\n");
}

function preview(item, kind) {
  const animations = kind === "animations";
  const previews = [
    ...(!animations ? [{ id: "icon", dataUrl: item?.iconDataUrl }] : []),
    { id: "tear", dataUrl: item?.tearDataUrl },
    ...(item?.effectPreviews ?? []),
  ].filter(p => isAssetPreviewUrl(p.dataUrl));
  if (!previews.length) return { content: animations
    ? "There are no saved animation sheets to preview." : "There is no saved artwork to preview." };
  return { content: animations
    ? `Here are the saved animation frames for ${item.name}. Would you like to change the motion or review the design?`
    : `Here’s the artwork for ${item.name}. Would you like to change the colors or see the animation frames?`, previews };
}

function failure(error) {
  const reason = sanitizeAuthorErrorMessage(error?.message || "The request failed.")
    .split(/[\r\n]/)[0].replace(/\bsk-[\w-]+/gi, "[REDACTED]")
    .replace(/((?:api[_-]?key|token|password)\s*[:=]\s*)\S+/gi, "$1[REDACTED]").slice(0, 300);
  return /draft is still here/i.test(reason) ? reason : reason + " Your draft is still here.";
}

export function createItemChat({
  library, infer, build, checkEffect, install, uninstall, modelClient,
  getBackend, ensureArt, getSession, smoke = false, rootDir = os.tmpdir(), projects,
}) {
  const conversations = library.conversations ?? createConversationStore(rootDir);
  let migration;
  let busy = false;

  async function ready() {
    migration ??= library.migrate().catch((error) => {
      migration = null;
      throw error;
    });
    await migration;
  }

  async function withHistory(record, itemId = record.itemId, initialize = false) {
    const conversationId = record.conversationId ?? "item-" + itemId;
    const conversation = await conversations.get(conversationId);
    if (!conversation && !initialize && !projects) return record;
    if (conversation && conversation.itemId !== itemId) throw new Error("Conversation item mismatch.");
    const history = conversation ?? {
      conversationId, itemId, messages: record.messages, turnKind: "generate", failed: false,
    };
    return { ...record, ...history };
  }

  async function readRecord(itemId, record, initialize) {
    if (projects && (!record || record.intent?.editorHash)) {
      const details = await projects.describe(itemId);
      if (details || record) record = editorRecord(itemId, record, details);
    }
    if (!record) throw new Error("Item not found. This item is no longer in your library.");
    return withHistory(record, itemId, initialize);
  }

  async function open(itemId) {
    checkId(itemId);
    await ready();
    return readRecord(itemId, await library.get(itemId), true);
  }

  async function resume(conversationId) {
    await ready();
    const conversation = await conversations.get(conversationId);
    // A manually saved project or imported package may have no chat turns yet.
    if (!conversation && conversationId.startsWith("item-")) {
      const item = await open(conversationId.slice(5));
      if (item.conversationId === conversationId) return item;
    }
    if (!conversation) throw new Error("Conversation not found.");
    if (!conversation.itemId) return conversation;
    const item = await open(conversation.itemId);
    if (item.conversationId !== conversationId) throw new Error("Conversation item mismatch.");
    return item;
  }

  async function change(operation) {
    if (smoke) throw new Error("Changes are disabled during the launcher check.");
    if (busy) throw new Error("Wait for the current item to finish.");
    busy = true;
    try {
      await ready();
      return await operation();
    } finally {
      busy = false;
    }
  }

  async function closedSession() {
    const session = await getSession();
    if (session.state !== "closed") {
      throw new Error(session.state === "running"
        ? "Close Isaac and send again to update your items."
        : "I couldn't confirm Isaac is closed. Check the launcher and try again.");
    }
    return session.targetModDir;
  }

  async function draft({ current, message, turns, pictures, maxOutputTokens, onProgress, conversation }) {
    await closedSession();
    const project = current?.editorProject ? await projects.get(current.itemId) : null;
    if (current?.editorProject && !project) throw new Error("The editable project is missing.");
    if (current?.lastError && resumesDraft(message)) {
      const original = current?.messages.findLast(turn => turn.role === "user" &&
        classifyTurn(turn.content, project?.plan.parts) === "generate" && !resumesDraft(turn.content));
      message = original?.content ?? conversation.draftIntent?.wish?.slice(-4000) ?? message;
      if (!pictures.length && original?.references) pictures = await prepareReferences(original.references);
    }
    const targets = project && artTargets(message, project.plan.parts);
    if (targets?.length) {
      onProgress("Updating visual descriptions");
      const { next, content } = await reviseArt({ project, targets, message, pictures, modelClient, maxOutputTokens });
      if (!next) {
        conversation.turnKind = "chat";
        return { record: current, content };
      }
      await projects.put(next, { conversationId: conversation.conversationId });
      return { record: await open(next.itemId), content };
    }
    onProgress(project ? "Revising the saved plan" : "Drafting the item plan");
    // The plan API accepts only a validated plan as previous. Keep legacy
    // behavior and bounded text history separate from that editable input.
    const legacy = conversation.draftIntent;
    const context = { turns, ...(legacy && { originalItem: {
      name: legacy.name, behavior: legacy.delivered || legacy.gameplaySummary, wish: legacy.wish,
      itemType: legacy.itemType, quality: legacy.quality, artDirection: legacy.artDirection,
    } }) };
    const plan = await draftPlan({
      message, previous: project?.plan, sketch: project?.sketch, pictures, maxOutputTokens,
      modelClient: modelClient && (request => {
        if (turns.length || legacy) request.prompt += "\nEarlier discussion for context only: " + JSON.stringify(context);
        return typeof modelClient === "function" ? modelClient(request) : modelClient.complete(request);
      }),
    });
    const next = project ? reviseProject(project, plan) : {
      itemId: "editor_" + randomBytes(12).toString("hex"), plan, files: {}, hashes: {},
    };
    await projects.put(next, { conversationId: conversation.conversationId });
    const details = await projects.describe(next.itemId);
    return { record: editorRecord(next.itemId, project ? await library.get(next.itemId) : null, details), plan };
  }

  async function generate({ current, message, turns, pictures, maxOutputTokens, onProgress, conversation }) {
    if (current?.intent?.editorHash) throw new Error("Open the item editor to revise this project.");
    await closedSession();
    const retry = current?.draftIntent && !pictures.length && resumesDraft(message);
    onProgress(retry ? "Resuming saved design" : "Inferring mechanics, quality and artwork");
    let previous = current?.draftIntent ?? current?.intent ?? null;
    if (typeof previous === "string") {
      // Imported drafts predate structured intents. Recover context without a paid request.
      const original = await infer({ message: current.name });
      previous = { ...original, name: current.name, gameplaySummary: previous || current.description };
    }
    let intent;
    try {
      intent = retry ? previous : await infer({ message, previous, turns, modelClient, pictures, onProgress, maxOutputTokens });
    } catch (error) {
      if (error.code !== "INVALID_ITEM_INTENT" && error.code !== "MODEL_INVALID_JSON") throw error;
      throw malformedIntent(error.message);
    }
    checkIntent(intent, onProgress);
    if (!retry) delete conversation.rejected;
    conversation.draftIntent = intent;
    if (retry) message = intent.wish?.slice(-4000) || intent.gameplaySummary || intent.name;
    const artBackend = await getBackend();
    if (artBackend === "comfyui") {
      onProgress("Checking ComfyUI readiness");
      await ensureArt(onProgress);
    }
    const slug = slugifyItemId(intent.name, message, intent.itemType);
    let itemId = current?.itemId ?? slug;
    if (!current?.itemId && await library.get(itemId)) {
      itemId = slug.slice(0, 39) + "_" + randomBytes(4).toString("hex");
    }
    checkId(itemId);
    const temp = await mkdtemp(path.join(rootDir, "item-chat-"));
    try {
      const packageDir = path.join(temp, "package");
      const built = await build({
        packageDir, itemId, intent, message, modelClient, maxOutputTokens,
        rejected: conversation.rejected,
        onRejected({ lua, errors }) {
          conversation.rejected = { lua: lua.slice(0, 64000), errors: errors.slice(0, 4000) };
        },
        onProgress(stage) {
          const labels = {
            author: conversation.rejected ? "Repairing saved Lua" : "Writing item.lua and collectible XML",
            art: "Preparing sprites with " + ({ comfyui: "ComfyUI", nebius: "Nebius", placeholder: "placeholder art" })[artBackend],
            validate: "Validating Lua, XML, images and manifest",
          };
          onProgress(labels[stage] ?? stage);
        },
        artBackend,
      });
      if (built?.storyboard?.length) intent = { ...intent, storyboard: built.storyboard };
      onProgress("Checking Lua callbacks against the requested effect");
      await checkEffect({ packageDir, intent });
      onProgress("Saving the local package");
      return await library.put({ itemId, packageDir, intent, installed: false,
        conversationId: conversation.conversationId, messages: conversation.messages });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }

  async function installSaved(current) {
    if (!current?.itemId || (current.editorProject && !current.packageDir)) throw new Error("Generate a package first.");
    const targetModDir = await closedSession();
    const { itemId, intent, packageDir } = current;
    if (!intent || typeof intent !== "object") {
      throw new Error("Send a change to rebuild this imported item before installing it.");
    }
    const report = await validateItemPackage(packageDir);
    if (!report.valid || report.itemId !== itemId) throw new Error("The item package failed validation.");
    if (intent.editorHash) {
      if ((await computePackageManifest(packageDir)).packageHash !== intent.editorHash) {
        throw new Error("The package differs from the validated editor build. Generate it again.");
      }
      if (!current.buildCurrent) throw new Error("Generate the current draft before installing it.");
    } else {
      await checkEffect({ packageDir, intent });
    }
    const { installed, message } = await install({ packageDir, intent, targetModDir });
    if (!installed) throw new Error(message || "The item could not be installed.");
    const record = current.installed ? current : await library.put({ ...current, installed });
    if (current.editorProject) Object.assign(record, { editorProject: true, buildCurrent: true });
    return { record, message: message || "Package installed." };
  }

  async function send(input, onProgress = () => {}) {
    const message = typeof input?.message === "string" ? input.message.trim() : "";
    if (!message || message.length > 4000) throw new Error("Enter an idea in 1–4000 characters.");
    const { maxOutputTokens = DEFAULT_GENERATION_TOKENS } = input;
    if (!validGenerationBudget(maxOutputTokens)) throw new Error("Invalid token limit. Check the value beside Send.");
    const id = input.itemId;
    if (id != null) checkId(id);
    return change(async () => {
      const current = input.conversationId != null ? await resume(input.conversationId)
        : id != null ? await open(id) : null;
      if (id != null && current.itemId !== id) throw new Error("Conversation item mismatch.");
      const details = current?.editorProject ? await projects.describe(current.itemId) : null;
      let turnKind = classifyTurn(message, details?.plan.parts);
      if (turnKind === "design" && !current?.itemId) turnKind = "chat";
      if (input.references?.length) onProgress("Preparing reference pictures");
      const prior = current?.messages ?? [];
      const pictures = await prepareReferences(input.references);
      const user = { role: "user", content: message,
        ...(pictures.length && { references: pictures.map(picture => picture.thumbnail) }) };
      const fork = projects && turnKind === "generate" && current?.itemId && !current.editorProject;
      const original = fork ? {
        name: current.name, quality: current.quality, itemType: current.itemType,
        gameplaySummary: typeof current.intent === "string" ? current.intent : current.description,
        ...(typeof current.intent === "object" && current.intent),
      } : undefined;
      const conversation = await conversations.put({
        conversationId: fork ? randomUUID() : current?.conversationId ?? randomUUID(),
        itemId: fork ? undefined : current?.itemId,
        lastError: current?.lastError, rejected: current?.rejected,
        messages: [...prior, user], turnKind, failed: false, draftIntent: current?.draftIntent ?? original,
      });
      let record = fork ? null : current;
      let reply;
      let omitted;
      try {
        if (turnKind === "generate" || turnKind === "chat") {
          const memory = recentMemory(prior);
          omitted = memory.omitted;
          const turns = memory.turns;
          if (turnKind === "chat") {
            const previous = details ? { name: current.name, gameplaySummary: planSummary(details.plan) }
              : current?.draftIntent ?? current?.intent ?? null;
            reply = { content: await answerQuestion({ message, turns, lastError: current?.lastError, previous,
              modelClient, maxOutputTokens }) };
          } else {
            const references = !pictures.length && !(current?.draftIntent && resumesDraft(message)) && !current?.itemId && prior.findLast(turn => turn.references)?.references;
            const options = { current, message, turns, pictures: references ? await prepareReferences(references) : pictures,
              maxOutputTokens, onProgress, conversation };
            if (projects) {
              const result = await draft(options);
              record = result.record;
              reply = { content: result.content ?? planSummary(result.plan) + " Choose Generate assets when you're ready to build." };
            } else {
              record = await generate(options);
              const status = record.previouslyInstalled ? "The earlier version is still installed." : "This package isn’t installed yet.";
              const { previews } = preview(record, "artwork");
              reply = { ...(previews && { previews }), content: design(record) + "\n\nSaved locally. " + status +
                " Would you like to install it, hear about the design, see the artwork, or view the animation frames?" };
            }
            delete conversation.draftIntent;
            delete conversation.rejected;
            delete conversation.lastError;
          }
        } else if (turnKind === "install") {
          const result = await installSaved(current);
          record = result.record;
          reply = { content: result.message };
        } else if (turnKind === "design") {
          reply = { content: details ? planSummary(details.plan) : design(current, true) };
        } else {
          reply = preview(current, turnKind);
        }
      } catch (error) {
        conversation.failed = true;
        let reason = failure(error);
        if (turnKind === "generate") conversation.lastError = reason;
        if (!projects && turnKind === "generate" && conversation.draftIntent && conversation.draftIntent !== current?.draftIntent) {
          reason = `I designed ${conversation.draftIntent.name}, but couldn’t save a new package. ` + reason;
        }
        if (turnKind === "generate" && current?.packageDir) reason += " Your previous package is unchanged.";
        reply = { content: reason };
      }
      if (omitted) reply.content += "\n\nThe full conversation is saved. Some older messages were left out of the model context.";
      conversation.messages.push({ role: "assistant", ...reply });
      const saved = await conversations.put({ ...conversation, itemId: record?.itemId });
      const { draftIntent, rejected, lastError, ...item } = record ?? {};
      return { ...item, ...saved };
    });
  }

  return {
    async list() {
      await ready();
      const records = new Map((await library.list()).map(record => [record.itemId, record]));
      if (projects) for (const { itemId } of await projects.list()) {
        if (!records.has(itemId)) records.set(itemId, null);
      }
      return Promise.all([...records].map(([id, record]) => readRecord(id, record, false)));
    },
    open,
    resume,
    send,
    // Serialize project writes with chat generation, installation and removal.
    edit: operation => change(async () => {
      await closedSession();
      return operation();
    }),
    sync(itemId) {
      checkId(itemId);
      return change(async () => {
        const current = await open(itemId);
        const { record, message } = await installSaved(current);
        const saved = await conversations.put({ ...current, turnKind: "install", failed: false,
          messages: [...current.messages, { role: "assistant", content: message }] });
        return { record: { ...record, ...saved }, message };
      });
    },
    remove(itemId, { editorOnly = false } = {}) {
      checkId(itemId);
      return change(async () => {
        const targetModDir = await closedSession();
        const record = await open(itemId);
        if (editorOnly && !record.editorProject) throw new Error("This ID belongs to a chat item.");
        if (record.installed || record.previouslyInstalled) {
          const result = await uninstall({ itemId, targetModDir });
          if (!result.removed) throw new Error(result.message || "The item could not be removed.");
        }
        const removed = await library.remove(itemId);
        if (record.editorProject) await projects.remove(itemId);
        await conversations.remove(record.conversationId);
        return removed ?? record;
      });
    },
  };
}
