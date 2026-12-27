import { chat, createConversationStore, checkConversationId } from "./item-conversations.mjs";
import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertValidItemId, assertValidItemSpec, isPathInside, ItemPackageError, readItemPackage,
} from "./item-package.mjs";
import { createWorkbenchStore } from "./workbench-store.mjs";

class UnsafePathError extends Error {}

async function checkPath(root, target) {
  if (!isPathInside(root, target)) throw new Error("Path outside workbench");
  let current = root;
  for (const component of path.relative(root, target).split(path.sep)) {
    current = path.join(current, component);
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new UnsafePathError("Unsafe link in workbench path");
  }
}

async function entries(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export function createItemLibrary({ rootDir }) {
  const root = path.resolve(rootDir);
  const library = path.join(root, "library");
  const drafts = path.join(root, "drafts");
  const packages = path.join(root, "packages");
  const store = createWorkbenchStore({ baseDir: drafts });
  const file = (id) => path.join(library, `item-${assertValidItemId(id)}.json`);
  let queue = Promise.resolve();

  function run(task) {
    const result = queue.then(async () => {
      await mkdir(library, { recursive: true });
      await checkPath(root, library);
      return task();
    });
    queue = result.catch(() => {});
    return result;
  }

  async function load(id) {
    const target = file(id);
    try {
      await checkPath(root, target);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
    const { generation, ...record } = JSON.parse(await readFile(target, "utf8"));
    if (record.itemId !== id) throw new Error("Unexpected library itemId");
    if (record.deleted === true) return record;
    if (typeof generation !== "string" || !/^[a-f0-9-]{36}$/.test(generation)) {
      throw new Error("Invalid library package generation");
    }
    const packageDir = path.join(library, `${id}-${generation}`);
    await checkPath(root, packageDir);
    return { ...record, packageDir };
  }

  async function get(id) {
    const record = await load(id);
    return record?.deleted ? null : record;
  }

  // Publish the package and its chat together. Only the JSON pointer is replaced.
  async function publish(data, previous) {
    const target = file(data.itemId);
    const temp = `${target}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(data, null, 2), { flag: "wx" });
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
    // A cleanup failure cannot undo a committed pointer.
    if (previous) await rm(previous.packageDir, { recursive: true, force: true }).catch(() => {});
  }

  async function put({ itemId, packageDir, messages, intent = "", installed = false, conversationId }, updatedAt) {
    const previous = await get(itemId);
    if (typeof installed !== "boolean") throw new Error("Invalid installed flag");
    conversationId ??= previous?.conversationId;
    if (conversationId != null) checkConversationId(conversationId);
    const source = path.resolve(root, packageDir);
    await checkPath(root, source);
    const generation = randomUUID();
    const destination = path.join(library, `${itemId}-${generation}`);
    if (isPathInside(source, destination)) throw new Error("Invalid package source");
    try {
      await cp(source, destination, {
        recursive: true,
        filter: async (entry) => {
          const info = await lstat(entry);
          if (!info.isFile() && !info.isDirectory()) throw new UnsafePathError("Unsafe package entry");
          return true;
        },
      });
      const { spec, iconPath, manifestMatches, tearAssets } = await readItemPackage(destination);
      assertValidItemSpec(spec);
      if (spec.itemId !== itemId) throw new Error("Package itemId mismatch");
      if (!manifestMatches) throw new ItemPackageError("INVALID_MANIFEST", "Package manifest mismatch");
      const { name, description, quality, itemType } = spec;
      const effectPreviews = await Promise.all((spec.effectAssets ?? []).map(async ({ id, atlas }) => ({
        id, dataUrl: `data:image/png;base64,${(await readFile(path.join(destination, atlas))).toString("base64")}`,
      })));
      const tear = tearAssets.find(asset => asset.path === (spec.tearAssets?.atlas ?? "tear.png"));
      const record = {
        itemId, name, description, quality, itemType, updatedAt: updatedAt ?? new Date().toISOString(),
        iconDataUrl: `data:image/png;base64,${(await readFile(iconPath)).toString("base64")}`,
        intent, messages: chat(messages), installed,
        ...(conversationId && { conversationId }),
        ...(!installed && (previous?.installed || previous?.previouslyInstalled) && { previouslyInstalled: true }),
        ...(tear && { tearDataUrl: "data:image/png;base64," + (await readFile(path.join(destination, tear.path))).toString("base64") }),
        ...(effectPreviews.length && { effectPreviews }),
      };
      await publish({ ...record, generation }, previous);
      return { ...record, packageDir: destination };
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
  }

  async function migrate() {
    const revisions = [];
    if (!(await entries(root)).some((entry) => entry.name === "drafts" && entry.isDirectory())) return;
    for (const dir of await entries(drafts)) {
      if (!dir.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_-]{1,63}$/.test(dir.name)) continue;
      const folder = path.join(drafts, dir.name, "revisions");
      if (!(await entries(path.dirname(folder))).some((entry) => entry.name === "revisions" && entry.isDirectory())) continue;
      for (const entry of await entries(folder)) {
        if (!entry.isFile() || !/^rev-\d{4,}\.json$/.test(entry.name)) continue;
        try {
          const revision = await store.getRevision(dir.name, entry.name.slice(0, -5));
          if (revision.packagePath) revisions.push(revision);
        } catch (error) {
          if (error.code !== "CORRUPT_DRAFT") throw error;
        }
      }
    }
    revisions.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
      || b.revisionNumber - a.revisionNumber);
    for (const revision of revisions) {
      const packageDir = path.resolve(root, revision.packagePath);
      if (!isPathInside(packages, packageDir)) continue;
      try {
        const specPath = path.join(packageDir, "spec.json");
        await checkPath(root, specPath);
        const { itemId } = JSON.parse(await readFile(specPath, "utf8"));
        if (await load(itemId)) continue; // Includes explicit deletion markers.
        const messages = [revision.prompt, revision.refinement].filter(Boolean)
          .map((content) => ({ role: "user", content }));
        await put({ itemId, packageDir, messages, intent: revision.prompt }, revision.createdAt);
      } catch (error) {
        if (error instanceof ItemPackageError || error instanceof SyntaxError ||
            error.code === "ENOENT" || error instanceof UnsafePathError) continue;
        throw error;
      }
    }
  }

  return {
    conversations: createConversationStore(root),
    migrate: () => run(migrate),
    get: (id) => run(() => get(id)),
    put: (input) => run(() => put(input)),
    list: () => run(async () => {
      const records = [];
      for (const entry of await entries(library)) {
        const match = /^item-(.+)\.json$/.exec(entry.name);
        if (!match || !entry.isFile()) continue;
        const record = await get(match[1]);
        if (record) records.push(record);
      }
      return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }),
    remove: (itemId) => run(async () => {
      const previous = await get(itemId);
      if (previous) await publish({ itemId, deleted: true }, previous);
      return previous;
    }),
  };
}
