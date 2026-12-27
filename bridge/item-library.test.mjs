import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createItemLibrary } from "./item-library.mjs";
import { readItemPackage, writeItemPackage } from "./item-package.mjs";
import { createWorkbenchStore } from "./workbench-store.mjs";

async function fixture(t) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "item-library-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const sample = await readItemPackage(path.resolve(import.meta.dirname, "../content-contract/samples/ember-charm"));
  const { itemId } = sample.spec;
  async function stage(name) {
    const packageDir = path.join(rootDir, "packages", name);
    await writeItemPackage(packageDir, {
      spec: { ...sample.spec, name }, xml: sample.xml, lua: sample.lua,
      iconBuffer: await readFile(sample.iconPath),
    });
    return packageDir;
  }
  return { rootDir, itemId, stage, library: createItemLibrary({ rootDir }) };
}

test("publishes one current package and the complete supplied conversation across restarts", async (t) => {
  const { rootDir, itemId, stage, library } = await fixture(t);
  assert.equal(await library.get(itemId), null);
  const messages = [{ role: "user", content: "A charm" }];
  const first = await library.put({ itemId, packageDir: await stage("First"), messages });
  messages.push({ role: "assistant", content: "Done" });
  const source = await stage("Second");
  const current = await library.put({
    itemId, packageDir: source, messages, installed: true, intent: "Warmth",
  });
  await rm(source, { recursive: true });
  await assert.rejects(readItemPackage(first.packageDir), { code: "MISSING_FILE" });
  assert.equal((await readItemPackage(current.packageDir)).manifestMatches, true);
  assert.deepEqual(current.messages, messages);
  assert.equal(current.name, "Second");
  assert.equal(current.installed, true);
  assert.equal(current.intent, "Warmth");
  assert.match(current.iconDataUrl, /^data:image\/png;base64,iVBOR/);
  assert.deepEqual(await createItemLibrary({ rootDir }).list(), [current]);
});

test("conversation and library saves keep the newest three distinct preview sets and all text", async (t) => {
  const { rootDir, itemId, stage, library } = await fixture(t);
  const conversationId = "item-" + itemId;
  const image = (id, suffix) => ({ id, dataUrl: "data:image/png;base64,iVBORw0KGgo" + suffix });
  const messages = ["A", "B", "C", "D", "C"].map((suffix, i) => ({
    role: "assistant", content: "Reply " + i, previews: [image("icon", "A"), image("tear", suffix)],
  }));
  messages.push({ role: "user", content: "Again", references: ["data:image/webp;base64,UklGRg=="] },
    { role: "assistant", content: "No art", previews: [] });
  const original = structuredClone(messages);
  const expected = structuredClone(messages);
  delete expected[0].previews;
  delete expected[2].previews;
  const input = { conversationId, itemId, messages, turnKind: "artwork", failed: false };
  await library.conversations.put(input);
  await library.put({ ...input, packageDir: await stage("Charm"), installed: true });
  assert.deepEqual(messages, original);
  for (const dir of ["conversations", "library"]) {
    const record = JSON.parse(await readFile(path.join(rootDir, dir, conversationId + ".json"), "utf8"));
    assert.deepEqual(record.messages, expected);
  }
  const reopened = createItemLibrary({ rootDir });
  assert.deepEqual((await reopened.conversations.get(conversationId)).messages, expected);
  const current = await reopened.get(itemId);
  assert.deepEqual(current.messages, expected);
  assert.equal(current.installed, true);
  assert.equal((await readItemPackage(current.packageDir)).manifestMatches, true);
  messages[0].previews[0].dataUrl = "file:///bad.png";
  await assert.rejects(library.conversations.put(input), /preview/);
});

test("installed history survives multiple local edits and clears when the latest version installs", async (t) => {
  const { stage, library, itemId } = await fixture(t);
  const input = { itemId, messages: [], packageDir: await stage("Charm") };
  await library.put({ ...input, installed: true });
  await library.put(input);
  const latest = await library.put(input);
  assert.equal(latest.installed, false);
  assert.equal(latest.previouslyInstalled, true);
  const installed = await library.put({ ...input, installed: true });
  assert.ok(!installed.previouslyInstalled);
});

test("conversations reject unsafe IDs, untrusted previews and linked directories", async (t) => {
  const { rootDir, library, itemId } = await fixture(t);
  const conversationId = "item-" + itemId;
  const input = { conversationId, itemId, messages: [], turnKind: "chat", failed: false };
  await assert.rejects(library.conversations.remove("../library"), /Invalid/);
  await assert.rejects(library.conversations.put({ ...input, messages: [
    { role: "assistant", content: "Art", previews: [{ id: "icon", dataUrl: "file:///bad.png" }] },
  ] }), /preview/);
  await symlink(rootDir, path.join(rootDir, "conversations"), "junction");
  await assert.rejects(library.conversations.put(input), /Unsafe/);
});

test("rejects unsafe paths, links, mismatched IDs and damaged replacements without losing the item", async (t) => {
  const { rootDir, itemId, stage, library } = await fixture(t);
  const packageDir = await stage("Good");
  const input = { itemId, packageDir, messages: [] };
  const previous = await library.put(input);
  await assert.rejects(library.remove("../packages"));
  await assert.rejects(library.put({ ...input, packageDir: ".." }), /outside/);
  await assert.rejects(library.put({ ...input, itemId: "wrong_id" }), /mismatch/);
  await assert.rejects(library.put({ ...input, messages: [{}] }), /chat/);
  const linked = await stage("Linked");
  await symlink(path.join(rootDir, "library"), path.join(linked, "escape"), "junction");
  await assert.rejects(library.put({ ...input, packageDir: linked }), /Unsafe/);
  await writeFile(path.join(packageDir, "item.lua"), "changed");
  await assert.rejects(library.put(input), /manifest/);
  assert.deepEqual(await library.list(), [previous]);
  assert.equal((await readItemPackage(previous.packageDir)).manifestMatches, true);
});

test("migration picks the newest packaged revision across drafts and respects edits and deletion", async (t) => {
  const { rootDir, itemId, stage, library } = await fixture(t);
  let time = Date.now();
  const store = createWorkbenchStore({ baseDir: path.join(rootDir, "drafts"), now: () => ++time });
  const input = { prompt: "Old", quality: 2, itemType: "passive" };
  await store.createDraft({ ...input, packagePath: await stage("Old") });
  const packagePath = await stage("Latest");
  const { draft, revision } = await store.createDraft({ ...input, prompt: "New", packagePath });
  await store.saveRevision(draft.draftId, input);
  await library.migrate();
  const migrated = await library.get(itemId);
  assert.equal(migrated.name, "Latest");
  assert.equal(migrated.updatedAt, revision.createdAt);
  assert.deepEqual(migrated.messages, [{ role: "user", content: "New" }]);
  await library.migrate();
  assert.deepEqual(await library.list(), [migrated]);
  const edited = await library.put({ itemId, packageDir: await stage("Edited"), messages: [] });
  await library.migrate();
  assert.deepEqual(await library.list(), [edited]);
  await library.remove(itemId);
  const reopened = createItemLibrary({ rootDir });
  await reopened.migrate();
  assert.deepEqual(await reopened.list(), []);
  assert.equal(await reopened.get(itemId), null);
  assert.deepEqual(await store.getRevision(draft.draftId, revision.revisionId), revision);
  assert.equal((await readItemPackage(packagePath)).manifestMatches, true);
});
