import { DEFAULT_GENERATION_TOKENS, validGenerationBudget } from "../bridge/generation-budget.mjs";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { slugifyItemId } from "../bridge/item-author.mjs";
import { ITEM_ID_PATTERN } from "../bridge/item-package.mjs";
import { validateItemPackage } from "../bridge/item-validate.mjs";
import { prepareReferences } from "../bridge/item-references.mjs";

function checkId(itemId) {
  if (typeof itemId !== "string" || !ITEM_ID_PATTERN.test(itemId)) {
    throw new Error("Invalid library item.");
  }
}

function malformedIntent() {
  return new Error("I couldn't read the generated item details. Your draft is still here. Try sending it again.");
}

function describeEffect(intent, onProgress) {
  if (intent.effect === "unsupported" || intent.fidelity === "blocked") {
    throw new Error((intent.reason || "I can't build that mechanic yet.") + " Your draft is still here.");
  }
  if (intent.effect !== "custom") return intent.gameplaySummary;
  if (!intent.delivered?.trim()) throw malformedIntent();
  if (intent.fidelity === "exact") return intent.delivered;
  if (intent.fidelity !== "lookalike" || !intent.gap?.trim()) throw malformedIntent();
  onProgress("Building an approximation of the requested behavior");
  return [intent.delivered, "What differs: " + intent.gap].join("\n\n");
}

export function createItemChat({
  library, infer, build, checkEffect, install, uninstall, modelClient,
  getBackend, ensureArt, getSession, smoke = false, rootDir = os.tmpdir(),
}) {
  let migration;
  let busy = false;

  async function ready() {
    migration ??= library.migrate().catch((error) => {
      migration = null;
      throw error;
    });
    await migration;
  }

  async function open(itemId) {
    checkId(itemId);
    await ready();
    const record = await library.get(itemId);
    if (!record) throw new Error("This item is no longer in your library.");
    return record;
  }

  async function change(operation) {
    if (smoke) throw new Error("Changes are disabled during the launcher check.");
    if (busy) throw new Error("Wait for the current item to finish.");
    busy = true;
    try {
      const session = await getSession();
      if (session.state !== "closed") {
        throw new Error(session.state === "running"
          ? "Close Isaac and send again to update your items."
          : "I couldn't confirm Isaac is closed. Check the launcher and try again.");
      }
      await ready();
      return await operation(session.targetModDir);
    } finally {
      busy = false;
    }
  }

  async function send(input, onProgress = () => {}) {
    const message = typeof input?.message === "string" ? input.message.trim() : "";
    if (!message || message.length > 4000) throw new Error("Enter an idea in 1–4000 characters.");
    const { maxOutputTokens = DEFAULT_GENERATION_TOKENS } = input;
    if (!validGenerationBudget(maxOutputTokens)) throw new Error("Invalid token limit. Check the value beside Send.");
    const id = input.itemId;
    if (id != null) checkId(id);
    onProgress("Checking Isaac and the item library");
    return change(async (targetModDir) => {
      const current = id == null ? null : await open(id);
      if (input.references?.length) onProgress("Preparing reference pictures");
      const pictures = await prepareReferences(input.references);
      onProgress("Inferring mechanics, quality and artwork");
      let previous = current?.intent ?? null;
      if (typeof previous === "string") {
        // Imported drafts predate structured intents. Recover context without a paid request.
        const original = await infer({ message: current.name });
        previous = { ...original, name: current.name, gameplaySummary: previous || current.description };
      }
      let intent;
      try {
        intent = await infer({ message, previous, modelClient, pictures, onProgress, maxOutputTokens });
      } catch (error) {
        if (error.code !== "INVALID_ITEM_INTENT" && error.code !== "MODEL_INVALID_JSON") throw error;
        throw malformedIntent();
      }
      const behavior = describeEffect(intent, onProgress);
      const artBackend = await getBackend();
      if (artBackend === "comfyui") {
        onProgress("Checking ComfyUI readiness");
        await ensureArt(onProgress);
      }
      const slug = slugifyItemId(intent.name, message, intent.itemType);
      let itemId = id ?? slug;
      if (!current && await library.get(itemId)) {
        itemId = slug.slice(0, 39) + "_" + randomBytes(4).toString("hex");
      }
      checkId(itemId);
      const temp = await mkdtemp(path.join(rootDir, "item-chat-"));
      try {
        const packageDir = path.join(temp, "package");
        await build({
          packageDir, itemId, intent, message, modelClient, maxOutputTokens,
          onProgress(stage) {
            const labels = {
              author: "Writing item.lua and collectible XML",
              art: "Preparing sprites with " + ({ comfyui: "ComfyUI", nebius: "Nebius", placeholder: "placeholder art" })[artBackend],
              validate: "Validating Lua, XML, images and manifest",
            };
            onProgress(labels[stage] ?? stage);
          },
          artBackend,
        });
        onProgress("Checking Lua callbacks against the requested effect");
        await checkEffect({ packageDir, intent });
        onProgress("Syncing the collectible and updating the mod registry");
        const { installed, message: guidance } = await install({ packageDir, intent, targetModDir });
        if (!installed && current) throw new Error(guidance || "The update could not be installed.");
        const messages = [
          ...(current?.messages ?? []),
          { role: "user", content: message,
            ...(pictures.length && { references: pictures.map(picture => picture.thumbnail) }) },
          { role: "assistant", content: [behavior, guidance].filter(Boolean).join("\n\n") },
        ];
        onProgress(installed ? "Saving the installed item to the library" : "Installation blocked · saving the local package");
        return await library.put({ itemId, packageDir, intent, messages, installed });
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    });
  }

  return {
    async list() { await ready(); return library.list(); },
    open,
    send,
    sync(itemId) {
      checkId(itemId);
      return change(async (targetModDir) => {
        const current = await open(itemId);
        const { intent, packageDir } = current;
        if (!intent || typeof intent !== "object") {
          throw new Error("Send a change to rebuild this imported item before installing it.");
        }
        const report = await validateItemPackage(packageDir);
        if (!report.valid || report.itemId !== itemId) throw new Error("The item package failed validation.");
        await checkEffect({ packageDir, intent });
        const { installed, message } = await install({ packageDir, intent, targetModDir });
        if (!installed) throw new Error(message || "The item could not be installed.");
        const record = current.installed ? current : await library.put({
          ...current, installed, messages: [...current.messages, { role: "assistant", content: message }],
        });
        return { record, message };
      });
    },
    remove(itemId) {
      checkId(itemId);
      return change(async (targetModDir) => {
        const record = await open(itemId);
        if (record.installed) {
          const result = await uninstall({ itemId, targetModDir });
          if (!result.removed) throw new Error(result.message || "The item could not be removed.");
        }
        return library.remove(itemId);
      });
    },
  };
}
