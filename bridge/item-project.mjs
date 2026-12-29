import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import { assertValidItemId, computeBufferHash, ITEM_ID_PATTERN } from "./item-package.mjs";
import { checkConversationId } from "./item-conversations.mjs";
import { assertItemPlan } from "./item-plan.mjs";
import { validateHandler } from "./plan-handlers.mjs";
import { assertSketch } from "./plan-sketch.mjs";

const PNG = "data:image/png;base64,";
const MAX_IMAGE = 256 * 1024;
const MAX_JSON = 2 * 1024 * 1024;
const MAX_ART = 128 * 1024 * 1024;
const HISTORY = 5;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype)$/;

function checkId(id) {
  assertValidItemId(id);
  if (RESERVED.test(id)) throw new Error("Reserved project itemId");
  return id;
}

function record(value) {
  return value != null && (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);
}

function json(value) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > MAX_JSON) throw new Error("Project JSON too large");
  return text;
}

// Only paths derived from validated plan IDs and actual frame refs may reach disk.
function fileTypes(plan) {
  const types = new Map([["sources/icon.png", [32, 32]]]);
  for (const part of plan.parts) {
    types.set(`sources/${part.id}.png`, part.size);
    for (const clip of part.clips) {
      for (const { ref } of clip.frames) types.set(`frames/${part.id}/${clip.id}/${ref}.png`, part.size);
    }
  }
  for (const effect of plan.effects) {
    if (effect.kind === "custom_lua") types.set(`handlers/${effect.id}.lua`, effect);
  }
  return types;
}

async function checkPng(value, [width, height]) {
  if (!value.startsWith(PNG + "iVBORw0KGgo") || value.length > PNG.length + 4 * Math.ceil(MAX_IMAGE / 3)) {
    throw new Error("Invalid project PNG data URL");
  }
  const bytes = Buffer.from(value.slice(PNG.length), "base64");
  if (bytes.length > MAX_IMAGE || PNG + bytes.toString("base64") !== value) throw new Error("Invalid PNG encoding");
  // A decoder can accept a truncated file or ignore APNG's additional frames.
  for (let offset = 8; ; ) {
    if (offset + 12 > bytes.length) throw new Error("Truncated PNG");
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) {
      throw new Error("Invalid PNG chunk");
    }
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") throw new Error("Animated project PNG");
    offset = end + 4;
    if (type === "IEND") {
      if (length || offset !== bytes.length) throw new Error("Invalid PNG end");
      break;
    }
  }
  const image = sharp(bytes, { limitInputPixels: 128 ** 2, failOn: "warning" });
  const meta = await image.metadata();
  if (meta.format !== "png" || meta.width !== width || meta.height !== height) {
    throw new Error(`Expected a ${width}x${height} PNG`);
  }
  await image.raw().toBuffer();
}

export async function assertProject(project) {
  if (!record(project) || Object.keys(project).some(key => !["itemId", "plan", "files", "hashes", "sketch"].includes(key))
      || !record(project.files) || !record(project.hashes)) throw new Error("Invalid project");
  const { itemId, plan, files, hashes, sketch } = project;
  checkId(itemId);
  assertItemPlan(plan);
  json(plan);
  if (sketch !== undefined) {
    assertSketch(sketch);
    json(sketch);
  }
  const ids = new Set(["icon", ...plan.parts.map(p => p.id), ...plan.effects.map(e => e.id)]);
  for (const [id, hash] of Object.entries(hashes)) {
    if (!ids.has(id) || typeof hash !== "string" || !/^[a-f0-9]{64}$/i.test(hash)) throw new Error("Invalid project hash");
  }
  const types = fileTypes(plan);
  let total = 0;
  for (const [key, value] of Object.entries(files)) {
    const type = types.get(key);
    if (!type || typeof value !== "string") throw new Error("Invalid project file");
    if (Array.isArray(type)) {
      total += value.length;
      if (total > MAX_ART) throw new Error("Project art too large");
      await checkPng(value, type);
    } else {
      validateHandler(value, { plan, effect: type });
    }
  }
  return project;
}

async function info(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function directory(dir) {
  const stat = await info(dir);
  if (stat && !stat.isDirectory()) throw new Error("Unsafe project directory");
  return !!stat;
}

async function read(file, max = MAX_JSON) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error("Unsafe project file");
  return readFile(file);
}

async function readPlan(dir) {
  return assertItemPlan(JSON.parse(await read(path.join(dir, "plan.json"))));
}

async function load(dir, itemId) {
  const plan = await readPlan(dir);
  const hashes = JSON.parse(await read(path.join(dir, "hashes.json")));
  const project = { itemId, plan, hashes, files: {} };
  const sketch = path.join(dir, "sketch.json");
  if (await info(sketch)) project.sketch = JSON.parse(await read(sketch));
  const types = fileTypes(plan);
  const folders = new Set();
  for (const key of types.keys()) {
    for (let folder = path.posix.dirname(key); folder !== "."; folder = path.posix.dirname(folder)) folders.add(folder);
  }
  let total = 0;
  async function visit(folder) {
    const base = path.join(dir, folder);
    if (!await directory(base)) return;
    for (const name of await readdir(base)) {
      const key = folder + "/" + name;
      if (folders.has(key)) {
        await visit(key);
      } else {
        if (!types.has(key)) throw new Error("Unexpected project file");
        const bytes = await read(path.join(dir, key), MAX_IMAGE);
        if (key.endsWith(".png")) {
          const value = PNG + bytes.toString("base64");
          total += value.length;
          if (total > MAX_ART) throw new Error("Project art too large");
          project.files[key] = value;
        } else {
          project.files[key] = bytes.toString("utf8");
        }
      }
    }
  }
  for (const folder of ["sources", "frames", "handlers"]) await visit(folder);
  return assertProject(project);
}

// Keep the chat link and successful build receipt private to the store. Neither
// can be supplied by the renderer as part of an editable project or undo state.
async function chatId(dir) {
  const file = path.join(dir, "conversation.json");
  if (!await info(file)) return;
  const id = JSON.parse(await read(file, 128));
  checkConversationId(id);
  return id;
}

function planHash(plan) {
  return computeBufferHash(json(plan));
}

async function stage(dir, project, previous, conversationId) {
  const { plan, files, hashes, sketch } = project;
  if (previous) conversationId ??= await chatId(previous);
  if (conversationId) {
    checkConversationId(conversationId);
    await writeFile(path.join(dir, "conversation.json"), json(conversationId));
  }
  await writeFile(path.join(dir, "plan.json"), json(plan));
  await writeFile(path.join(dir, "hashes.json"), json(hashes));
  if (sketch !== undefined) await writeFile(path.join(dir, "sketch.json"), json(sketch));
  for (const [key, value] of Object.entries(files)) {
    const file = path.join(dir, key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, key.endsWith(".png") ? Buffer.from(value.slice(PNG.length), "base64") : value);
  }
  const history = path.join(dir, "history");
  await mkdir(history);
  if (!previous) return;
  const before = await load(previous, project.itemId);
  await writeFile(path.join(history, "1.json"), JSON.stringify(before));
  const receipt = path.join(previous, "build.json");
  if (await info(receipt) && isDeepStrictEqual(before, project)) {
    await writeFile(path.join(dir, "build.json"), await read(receipt, 512));
  }
  const old = path.join(previous, "history");
  if (!await directory(old)) return;
  for (let i = 1; i < HISTORY; i++) {
    const source = path.join(old, i + ".json");
    const stat = await info(source);
    if (!stat) break;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_ART + 8 * MAX_JSON) throw new Error("Unsafe snapshot");
    await copyFile(source, path.join(history, i + 1 + ".json"));
  }
}

// Serialize readers with the directory swap, including separately opened stores.
const queues = new Map();

export function createItemProjects({ rootDir }) {
  const root = path.resolve(rootDir, "projects");
  function run(task) {
    const result = (queues.get(root) ?? Promise.resolve()).then(async () => {
      await mkdir(root, { recursive: true });
      await directory(root);
      return task();
    });
    const release = () => {
      if (queues.get(root) === pending) queues.delete(root);
    };
    const pending = result.then(release, release);
    queues.set(root, pending);
    return result;
  }

  // A crash between renames leaves the previous complete directory recoverable.
  async function locate(id) {
    const dir = path.join(root, checkId(id));
    const backup = path.join(root, ".previous-" + id);
    let exists = await directory(dir);
    if (await directory(backup)) {
      if (exists) await rm(backup, { recursive: true });
      else await rename(backup, dir);
      exists = true;
    }
    return { dir, backup, exists };
  }

  async function put(project, conversationId) {
    await assertProject(project);
    const { dir, backup, exists } = await locate(project.itemId);
    const temp = await mkdtemp(path.join(root, ".new-"));
    try {
      await stage(temp, project, exists ? dir : null, conversationId);
      if (exists) await rename(dir, backup);
      try {
        await rename(temp, dir);
      } catch (error) {
        if (exists) await rename(backup, dir);
        throw error;
      }
      if (exists) await rm(backup, { recursive: true }).catch(() => {});
      return project;
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    list: () => run(async () => {
      const ids = new Set((await readdir(root)).map(name => name.replace(/^\.previous-/, "")));
      const records = [];
      for (const itemId of ids) {
        if (!ITEM_ID_PATTERN.test(itemId) || RESERVED.test(itemId)) continue;
        const { dir } = await locate(itemId);
        records.push({ itemId, name: (await readPlan(dir)).item.name });
      }
      return records;
    }),
    get: id => run(async () => {
      const { dir, exists } = await locate(id);
      return exists ? load(dir, id) : null;
    }),
    describe: id => run(async () => {
      const { dir, exists } = await locate(id);
      if (!exists) return null;
      const plan = await readPlan(dir);
      const file = path.join(dir, "build.json");
      const build = await info(file) && JSON.parse(await read(file, 512));
      return { plan, conversationId: await chatId(dir),
        buildHash: build && build.planHash === planHash(plan) ? build.packageHash : null };
    }),
    clearBuild: id => run(async () => {
      const { dir, exists } = await locate(id);
      if (exists) await rm(path.join(dir, "build.json"), { force: true });
    }),
    recordBuild: ({ itemId, plan }, packageHash) => run(async () => {
      const { dir, exists } = await locate(itemId);
      if (!exists) throw new Error("Project no longer exists.");
      if (!/^[a-f0-9]{64}$/.test(packageHash)) throw new Error("Invalid package hash.");
      const temp = path.join(dir, randomUUID() + ".tmp");
      try {
        await writeFile(temp, json({ planHash: planHash(plan), packageHash }), { flag: "wx" });
        await rename(temp, path.join(dir, "build.json"));
      } finally {
        await rm(temp, { force: true });
      }
    }),
    async put(project, { conversationId } = {}) {
      const input = structuredClone(project);
      return run(() => put(input, conversationId));
    },
    remove: id => run(async () => {
      const { dir, exists } = await locate(id);
      if (exists) await rm(dir, { recursive: true });
    }),
  };
}
