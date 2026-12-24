import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { installChatItem, uninstallChatItem } from "./item-install.mjs";
import { detectIsaacProcesses } from "./isaac-session.mjs";
import { readItemPackage, writeItemPackage } from "./item-package.mjs";

const sample = path.resolve(import.meta.dirname, "../content-contract/samples/ember-charm");
const closed = async () => ({ state: "closed", isaacRunning: false });

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "chat-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const targetModDir = path.join(root, "mod");
  const packageDir = path.join(root, "pkg");
  const pkg = await readItemPackage(sample);
  await writeItemPackage(packageDir, { ...pkg, iconBuffer: await readFile(pkg.iconPath) });
  await mkdir(path.join(targetModDir, "content"), { recursive: true });
  await writeFile(path.join(targetModDir, "main.lua"), 'local mod = RegisterMod("test", 1)\n');
  await writeFile(path.join(targetModDir, "content/items.xml"), '<items>\n  <passive name="Base"/>\n</items>\n');
  return { targetModDir, packageDir, itemId: "ember_charm" };
}

test("chat installs without review and removes only the selected item", async (t) => {
  const args = await fixture(t);
  const file = (name) => path.join(args.targetModDir, name);
  const read = (name) => readFile(file(name), "utf8");
  const pkg = await readItemPackage(args.packageDir);
  const second = path.join(args.packageDir, "../other");
  await writeItemPackage(second, {
    spec: { ...pkg.spec, itemId: "other_charm", name: "Other Charm" },
    xml: pkg.xml.replaceAll("ember_charm", "other_charm").replaceAll("Ember Charm", "Other Charm"),
    lua: pkg.lua.replaceAll("ember_charm", "other_charm"),
    iconBuffer: await readFile(path.join(sample, "icon.png")),
  });
  const first = await installChatItem({ ...args, packageDir: second }, closed);
  assert.ok(first.installed, first.message);
  const before = await read("custom_items/registry.lua");
  const installed = await installChatItem(args, closed);
  assert.ok(installed.installed, installed.message);
  assert.match(installed.message, /Save File 2 or 3/);
  assert.doesNotMatch(installed.message, /review|approv/i);
  assert.match(await read("main.lua"), /custom_items\.registry/);
  assert.match(await read("content/items.xml"), /Ember Charm/);
  await writeFile(file("custom_items/ember_charm/keep.txt"), "keep");
  await writeFile(file("art-reservations.json"), "reserved");
  const result = await uninstallChatItem(args, closed);
  assert.ok(result.removed, result.message);
  assert.equal(await read("custom_items/registry.lua"), before);
  assert.match(await read("content/items.xml"), /Base[\s\S]*Other Charm/);
  assert.doesNotMatch(await read("content/items.xml"), /Ember Charm/);
  assert.equal(await read("art-reservations.json"), "reserved");
  assert.equal(await read("custom_items/ember_charm/keep.txt"), "keep");
  await assert.rejects(read("custom_items/ember_charm/item.lua"), { code: "ENOENT" });
  await assert.rejects(read("resources/gfx/items/collectibles/custom/ember_charm.png"), { code: "ENOENT" });
});

test("chat refuses active, unknown, and failed process checks even for unchanged items", async (t) => {
  const args = await fixture(t);
  assert.ok((await installChatItem(args, closed)).installed);
  for (const detect of [
    async () => ({ state: "running", isaacRunning: true }),
    async () => ({ state: "unknown", isaacRunning: false }),
    async () => { throw new Error("failed"); },
    () => detectIsaacProcesses({ platform: "win32", exec: async () => ({ stdout: "" }) }),
  ]) {
    assert.equal((await installChatItem(args, detect)).installed, false);
    assert.equal((await uninstallChatItem(args, detect)).removed, false);
  }
  assert.equal((await uninstallChatItem({ ...args, itemId: "../mod" }, closed)).removed, false);
  assert.match(await readFile(path.join(args.targetModDir, "content/items.xml"), "utf8"), /Ember Charm/);
});

test("invalid packages and linked mod directories cannot mutate the target", async (t) => {
  const args = await fixture(t);
  const lua = path.join(args.packageDir, "item.lua");
  await writeFile(lua, 'os.execute("unsafe")');
  assert.equal((await installChatItem(args, closed)).installed, false);
  await cp(path.join(sample, "item.lua"), lua);
  const custom = path.join(args.targetModDir, "custom_items");
  await symlink(args.packageDir, custom, "junction");
  assert.equal((await installChatItem(args, closed)).installed, false);
  assert.equal((await uninstallChatItem(args, closed)).removed, false);
  await assert.rejects(readFile(path.join(custom, "registry.lua")), { code: "ENOENT" });
});

test("chat rechecks Isaac before writing and refuses to discard unexpected registry data", async (t) => {
  const args = await fixture(t);
  const registry = path.join(args.targetModDir, "custom_items/registry.lua");
  let checks = 0;
  const started = async () => ++checks === 1 ? closed() : { state: "running", isaacRunning: true };
  assert.equal((await installChatItem(args, started)).installed, false);
  await assert.rejects(readFile(registry), { code: "ENOENT" });
  assert.ok((await installChatItem(args, closed)).installed);
  checks = 0;
  assert.equal((await uninstallChatItem(args, started)).removed, false);
  const changed = (await readFile(registry, "utf8")) + "-- local additions\n";
  await writeFile(registry, changed);
  assert.equal((await uninstallChatItem(args, closed)).removed, false);
  assert.equal(await readFile(registry, "utf8"), changed);
  await readFile(path.join(args.targetModDir, "custom_items/ember_charm/item.lua"));
});

test("chat installs effectAssets beside each other and uninstalls owned files only", async (t) => {
  const args = await fixture(t);
  const pkg = await readItemPackage(args.packageDir);
  const effectPkgDir = path.join(args.packageDir, "../effect_item");
  const iconBuffer = await readFile(path.join(sample, "icon.png"));
  const placedAtlas = await sharp({
    create: { width: 64, height: 32, channels: 4, background: { r: 90, g: 190, b: 250, alpha: 1 } },
  }).png().toBuffer();
  const placedAnm2 = Buffer.from(
    `<AnimatedActor>\n` +
    `  <Info Fps="30" />\n` +
    `  <Content><Spritesheets><Spritesheet Path="placed_object.png" Id="0" /></Spritesheets><Layers><Layer Name="Effect" Id="0" SpritesheetId="0" /></Layers></Content>\n` +
    `  <Animations DefaultAnimation="Idle">\n` +
    `    <Animation Name="Idle" FrameNum="1" Loop="true"><LayerAnimations><LayerAnimation LayerId="0" Visible="true"><Frame XCrop="0" YCrop="0" Width="32" Height="32" Delay="1" /></LayerAnimation></LayerAnimations></Animation>\n` +
    `    <Animation Name="Arm" FrameNum="1" Loop="false"><LayerAnimations><LayerAnimation LayerId="0" Visible="true"><Frame XCrop="32" YCrop="0" Width="32" Height="32" Delay="1" /></LayerAnimation></LayerAnimations></Animation>\n` +
    `  </Animations>\n` +
    `</AnimatedActor>\n`,
    "utf8",
  );

  await writeItemPackage(effectPkgDir, {
    spec: {
      ...pkg.spec,
      itemId: "charge_pad",
      name: "Charge Pad",
      effectAssets: [{ id: "placed_object", atlas: "effects/placed_object.png", anm2: "effects/placed_object.anm2" }],
    },
    xml: pkg.xml.replaceAll("ember_charm", "charge_pad").replaceAll("Ember Charm", "Charge Pad"),
    lua: pkg.lua.replaceAll("ember_charm", "charge_pad"),
    iconBuffer,
    extraFiles: {
      "effects/placed_object.png": placedAtlas,
      "effects/placed_object.anm2": placedAnm2,
    },
  });

  const installed = await installChatItem({ targetModDir: args.targetModDir, packageDir: effectPkgDir }, closed);
  assert.ok(installed.installed, installed.message);

  const file = (name) => path.join(args.targetModDir, name);
  assert.deepEqual(await readFile(file("resources/gfx/effects/custom/charge_pad/placed_object.png")), placedAtlas);
  assert.deepEqual(await readFile(file("resources/gfx/effects/custom/charge_pad/placed_object.anm2")), placedAnm2);

  await writeFile(file("resources/gfx/effects/custom/charge_pad/keep.png"), "keep");
  await mkdir(file("resources/gfx/effects/custom/other_item"), { recursive: true });
  await writeFile(file("resources/gfx/effects/custom/other_item/placed_object.png"), "other");

  const removed = await uninstallChatItem({ itemId: "charge_pad", targetModDir: args.targetModDir }, closed);
  assert.ok(removed.removed, removed.message);
  await assert.rejects(readFile(file("resources/gfx/effects/custom/charge_pad/placed_object.png")), { code: "ENOENT" });
  await assert.rejects(readFile(file("resources/gfx/effects/custom/charge_pad/placed_object.anm2")), { code: "ENOENT" });
  await assert.rejects(readFile(file("resources/gfx/items/collectibles/custom/charge_pad.png")), { code: "ENOENT" });
  await assert.rejects(readFile(file("custom_items/charge_pad/item.lua")), { code: "ENOENT" });
  assert.equal(await readFile(file("resources/gfx/effects/custom/charge_pad/keep.png"), "utf8"), "keep");
  assert.equal(await readFile(file("resources/gfx/effects/custom/other_item/placed_object.png"), "utf8"), "other");
});
