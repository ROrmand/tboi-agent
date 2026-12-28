import { DEFAULT_GENERATION_TOKENS, validGenerationBudget } from "../bridge/generation-budget.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createConversationStore, isAssetPreviewUrl } from "../bridge/item-conversations.mjs";
import { classifyTurn, resumesDraft, recentMemory, answerQuestion } from "../bridge/item-dialogue.mjs";
import { sanitizeAuthorErrorMessage, slugifyItemId } from "../bridge/item-author.mjs";
import { computePackageManifest, ITEM_ID_PATTERN } from "../bridge/item-package.mjs";
import { validateItemPackage } from "../bridge/item-validate.mjs";
import { prepareReferences } from "../bridge/item-references.mjs";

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
    if (!conversation && !initialize) return record;
    if (conversation && conversation.itemId !== itemId) throw new Error("Conversation item mismatch.");
    const history = conversation ?? await conversations.put({
      conversationId, itemId, messages: record.messages, turnKind: "generate", failed: false,
    });
    return { ...record, ...history };
  }

  async function open(itemId) {
    checkId(itemId);
    await ready();
    const record = await library.get(itemId);
    if (!record) throw new Error("This item is no longer in your library.");
    return withHistory(record, itemId, true);
  }

  async function resume(conversationId) {
    await ready();
    const conversation = await conversations.get(conversationId);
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
    if (!current?.itemId) throw new Error("Generate a package first.");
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
    } else {
      await checkEffect({ packageDir, intent });
    }
    const { installed, message } = await install({ packageDir, intent, targetModDir });
    if (!installed) throw new Error(message || "The item could not be installed.");
    const record = current.installed ? current : await library.put({ ...current, installed });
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
      let turnKind = classifyTurn(message);
      if (turnKind === "design" && !current?.itemId) turnKind = "chat";
      if (input.references?.length) onProgress("Preparing reference pictures");
      const prior = current?.messages ?? [];
      const pictures = await prepareReferences(input.references);
      const user = { role: "user", content: message,
        ...(pictures.length && { references: pictures.map(picture => picture.thumbnail) }) };
      const conversation = await conversations.put({
        conversationId: current?.conversationId ?? randomUUID(), itemId: current?.itemId,
        lastError: current?.lastError, rejected: current?.rejected,
        messages: [...prior, user], turnKind, failed: false, draftIntent: current?.draftIntent,
      });
      let record = current;
      let reply;
      let omitted;
      try {
        if (turnKind === "generate" || turnKind === "chat") {
          const memory = recentMemory(prior);
          omitted = memory.omitted;
          const turns = memory.turns;
          if (turnKind === "chat") {
            reply = { content: await answerQuestion({ message, turns, lastError: current?.lastError, previous: current?.draftIntent ?? current?.intent ?? null,
              modelClient, maxOutputTokens }) };
          } else {
            const references = !pictures.length && !(current?.draftIntent && resumesDraft(message)) && !current?.itemId && prior.findLast(turn => turn.references)?.references;
            record = await generate({ current, message, turns, pictures: references ? await prepareReferences(references) : pictures,
              maxOutputTokens, onProgress, conversation });
            delete conversation.draftIntent;
            delete conversation.rejected;
            delete conversation.lastError;
            const status = record.previouslyInstalled ? "The earlier version is still installed." : "This package isn’t installed yet.";
            const { previews } = preview(record, "artwork");
            reply = { ...(previews && { previews }), content: design(record) + "\n\nSaved locally. " + status +
              " Would you like to install it, hear about the design, see the artwork, or view the animation frames?" };
          }
        } else if (turnKind === "install") {
          const result = await installSaved(current);
          record = result.record;
          reply = { content: result.message };
        } else if (turnKind === "design") {
          reply = { content: design(current, true) };
        } else {
          reply = preview(current, turnKind);
        }
      } catch (error) {
        conversation.failed = true;
        let reason = failure(error);
        if (turnKind === "generate") conversation.lastError = reason;
        if (turnKind === "generate" && conversation.draftIntent && conversation.draftIntent !== current?.draftIntent) {
          reason = `I designed ${conversation.draftIntent.name}, but couldn’t save a new package. ` + reason;
        }
        if (turnKind === "generate" && current?.itemId) reason += " Your previous package is unchanged.";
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
      return Promise.all((await library.list()).map(record => withHistory(record)));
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
    remove(itemId) {
      checkId(itemId);
      return change(async () => {
        const targetModDir = await closedSession();
        const record = await open(itemId);
        if (record.installed || record.previouslyInstalled) {
          const result = await uninstall({ itemId, targetModDir });
          if (!result.removed) throw new Error(result.message || "The item could not be removed.");
        }
        const removed = await library.remove(itemId);
        if (record.intent?.editorHash) await projects.remove(itemId);
        await conversations.remove(record.conversationId);
        return removed;
      });
    },
  };
}
