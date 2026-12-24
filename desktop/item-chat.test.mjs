import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createItemLibrary } from "../bridge/item-library.mjs";
import { createAuthorProvider } from "../bridge/item-author.mjs";
import { buildChatPackage } from "../bridge/item-build.mjs";
import { assertItemEffect } from "../bridge/item-effect.mjs";
import { createItemChat } from "./item-chat.mjs";

function fixture(overrides = {}) {
  const entries = new Map();
  const calls = [];
  const chat = createItemChat({
    library: {
      async migrate() { calls.push("migrate"); },
      list: () => [...entries.values()],
      get: (id) => entries.get(id),
      put(record) {
        calls.push("save");
        entries.set(record.itemId, record);
        return record;
      },
      remove(id) { entries.delete(id); },
    },
    getSession: () => ({ state: "closed", targetModDir: "test" }),
    getBackend: () => "placeholder",
    infer({ message, previous }) {
      calls.push("infer");
      return { name: message, effect: previous?.effect ?? "stat_up", gameplaySummary: "+1 damage" };
    },
    build() { calls.push("build"); },
    checkEffect() { calls.push("check"); },
    install() {
      calls.push("install");
      return { installed: true, message: "Restart Isaac." };
    },
    uninstall() { calls.push("uninstall"); },
    ...overrides,
  });
  return { chat, entries, calls };
}

test("one send checks before install, rename keeps identity and conversation", async () => {
  const { chat, calls } = fixture();
  const first = await chat.send({ message: "Big Hit" });
  assert.deepEqual(calls, ["migrate", "infer", "build", "check", "install", "save"]);
  await assert.rejects(access(first.packageDir), { code: "ENOENT" });
  const edited = await chat.send({ itemId: first.itemId, message: "Bigger Hit" });
  assert.equal(edited.itemId, first.itemId);
  assert.equal(edited.messages.length, 4);
  assert.match(edited.messages.at(-1).content, /Restart Isaac/);
  assert.deepEqual(await chat.list(), [edited]);
  const other = await chat.send({ message: "Big Hit" });
  assert.notEqual(other.itemId, first.itemId);
  await chat.remove(first.itemId);
  assert.equal(calls.at(-1), "uninstall");
  assert.deepEqual(await chat.list(), [other]);
});

test("staged package survives cleanup and library restart", async (t) => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "chat-library-"));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const { chat } = fixture({
    rootDir,
    library: createItemLibrary({ rootDir }),
    infer: ({ message }) => ({
      name: message, description: "Damage up", gameplaySummary: "Extra damage",
      effect: "stat_up", quality: 2, itemType: "passive", artNeeds: ["icon"], hasCustomTears: false,
    }),
    modelClient: ({ input }) => createAuthorProvider().draft({ input }),
    build: buildChatPackage,
    checkEffect: assertItemEffect,
  });
  const item = await chat.send({ message: "Big Hit" });
  await access(path.join(item.packageDir, "item.lua"));
  assert.deepEqual(await createItemLibrary({ rootDir }).list(), [item]);
});

test("effect failure leaves the working item intact and cleans the staged package", async () => {
  let staged;
  const { chat, entries, calls } = fixture({
    checkEffect({ packageDir }) {
      staged = packageDir;
      throw new Error("Missing arc");
    },
  });
  const current = { itemId: "bow", messages: [], installed: true };
  entries.set("bow", current);
  await assert.rejects(chat.send({ itemId: "bow", message: "Arc" }), /Missing arc/);
  assert.equal(await chat.open("bow"), current);
  assert.deepEqual(calls, ["migrate", "infer", "build"]);
  await assert.rejects(access(staged), { code: "ENOENT" });
});

test("reject unsafe requests and overlapping mutations before generation", async () => {
  for (const state of ["error", "running"]) {
    const { chat, calls } = fixture({ getSession: () => ({ state }) });
    await assert.rejects(chat.send({ message: "Hit" }), /Isaac/);
    assert.deepEqual(calls, []);
  }
  const { chat } = fixture();
  await assert.rejects(chat.send({ message: " " }), /idea/);
  await assert.rejects(chat.send({ message: "Hit", itemId: "../" }), /Invalid/);
  const first = chat.send({ message: "Hit" });
  await assert.rejects(chat.send({ message: "Again" }), /Wait/);
  await first;
  await assert.rejects(fixture({ smoke: true }).chat.send({ message: "Hit" }), /disabled/);
});
