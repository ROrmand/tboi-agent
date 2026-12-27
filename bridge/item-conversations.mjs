import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertValidItemId } from "./item-package.mjs";

const PREVIEW_HISTORY_LIMIT = 3;

export function checkConversationId(id) {
  if (typeof id !== "string" || !/^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|item-[a-z][a-z0-9_-]{1,47})$/.test(id)) {
    throw new Error("Invalid conversation ID.");
  }
}

function normalize({ conversationId, itemId, messages, turnKind, failed, draftIntent, lastError, rejected }) {
  checkConversationId(conversationId);
  if (!["generate", "install", "chat", "design", "artwork", "animations"].includes(turnKind)
      || typeof failed !== "boolean") throw new Error("Invalid conversation.");
  if (draftIntent != null && (typeof draftIntent !== "object" || Array.isArray(draftIntent))) {
    throw new Error("Invalid draft intent.");
  }
  if (lastError != null && (typeof lastError !== "string" || lastError.length > 500)) throw new Error("Invalid draft error.");
  if (rejected != null && (!draftIntent || typeof rejected.lua !== "string" || rejected.lua.length > 64000 ||
      typeof rejected.errors !== "string" || rejected.errors.length > 4000)) throw new Error("Invalid repair input.");
  return { ...(lastError && { lastError }), ...(rejected && { rejected: { lua: rejected.lua, errors: rejected.errors } }),
    conversationId, ...(itemId != null && { itemId: assertValidItemId(itemId) }), ...(draftIntent && { draftIntent }),
    messages: chat(messages), turnKind, failed };
}

export function createConversationStore(rootDir) {
  const dir = path.join(rootDir, "conversations");
  async function file(id) {
    checkConversationId(id);
    await mkdir(dir, { recursive: true });
    if (!(await lstat(dir)).isDirectory()) throw new Error("Unsafe conversation directory.");
    return path.join(dir, id + ".json");
  }

  return {
    async get(id) {
      const target = await file(id);
      try {
        if (!(await lstat(target)).isFile()) throw new Error("Unsafe conversation file.");
        const record = normalize(JSON.parse(await readFile(target, "utf8")));
        if (record.conversationId !== id) throw new Error("Unexpected conversation ID.");
        return record;
      } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    },
    async put(input) {
      const record = normalize(input);
      const target = await file(record.conversationId);
      const temp = target + "." + randomUUID() + ".tmp";
      await writeFile(temp, JSON.stringify(record), { flag: "wx" });
      try {
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true });
      }
      return record;
    },
    async remove(id) {
      await rm(await file(id), { force: true });
    },
  };
}

export function isAssetPreviewUrl(url) {
  if (typeof url !== "string") return false;
  if (/^data:image\/png;base64,iVBORw0KGgo[a-zA-Z0-9+/]*={0,2}$/.test(url)) return true;
  if (!/^data:image\/webp;base64,UklGR[a-zA-Z0-9+/]+={0,2}$/.test(url)) return false;
  const header = Buffer.from(url.slice(23, 39), "base64");
  return header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP";
}

export function chat(messages) {
  if (!Array.isArray(messages)) throw new Error("Invalid messages");
  const normalized = messages.map(({ role, content, references, previews }) => {
    if (!["user", "assistant"].includes(role) || typeof content !== "string") {
      throw new Error("Invalid chat message");
    }
    if (previews !== undefined) {
      if (role !== "assistant" || !Array.isArray(previews) || previews.some(p =>
        typeof p?.id !== "string" || !isAssetPreviewUrl(p.dataUrl))) {
        throw new Error("Invalid asset preview");
      }
      return { role, content, previews: previews.map(({ id, dataUrl }) => ({ id, dataUrl })) };
    }
    if (references === undefined) return { role, content };
    if (role !== "user" || !Array.isArray(references) || references.length > 4 ||
        references.some(url => typeof url !== "string" || url.length > 262144 ||
          !/^data:image\/webp;base64,[a-zA-Z0-9+/]+={0,2}$/.test(url))) {
      throw new Error("Invalid picture preview");
    }
    return { role, content, references };
  });

  // Validate even expired previews. Keep each ordered set on its newest reply only.
  const retained = [];
  for (let i = normalized.length - 1; i >= 0; i--) {
    const { previews } = normalized[i];
    if (!previews?.length) continue;
    if (retained.length === PREVIEW_HISTORY_LIMIT || retained.some(set => isDeepStrictEqual(set, previews))) {
      delete normalized[i].previews;
    } else {
      retained.push(previews);
    }
  }
  return normalized;
}

