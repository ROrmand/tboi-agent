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

export function createItemChat({
  library, infer, build, checkEffect, install, uninstall, modelClient,
  getBackend, getSession, smoke = false, rootDir = os.tmpdir(),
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
    const id = input.itemId;
    if (id != null) checkId(id);
    return change(async (targetModDir) => {
      const current = id == null ? null : await open(id);
      const pictures = await prepareReferences(input.references);
      onProgress("Reading your idea…");
      let previous = current?.intent ?? null;
      if (typeof previous === "string") {
        // Imported drafts predate structured intents. Recover context without a paid request.
        const original = await infer({ message: current.name });
        previous = { ...original, name: current.name, gameplaySummary: previous || current.description };
      }
      const intent = await infer({ message, previous, modelClient, pictures });
      if (intent.effect === "unsupported") {
        throw new Error("I can't build that effect yet. Try a different mechanic.");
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
        onProgress("Building the item and its art…");
        await build({
          packageDir, itemId, intent, message, modelClient,
          onProgress(stage) {
            const labels = { author: "Writing the effect…", art: "Drawing the item…", validate: "Checking the package…" };
            if (labels[stage]) onProgress(labels[stage]);
          },
          artBackend: await getBackend(),
        });
        onProgress("Checking the effect…");
        await checkEffect({ packageDir, intent });
        onProgress("Installing…");
        const { installed, message: guidance } = await install({ packageDir, intent, targetModDir });
        if (!installed && current) throw new Error(guidance || "The update could not be installed.");
        const messages = [
          ...(current?.messages ?? []),
          { role: "user", content: message,
            ...(pictures.length && { references: pictures.map(picture => picture.thumbnail) }) },
          { role: "assistant", content: [intent.gameplaySummary, guidance].filter(Boolean).join("\n\n") },
        ];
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
