import { lstat, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assertSafeTargetModDir, ensureCustomItemsRegistryLoader, generateCustomItemsRegistryLua,
  mergeCustomItemsXml, readInstalledCustomItemDescriptors, syncCustomCollectiblesToMod,
} from "./custom-items-manifest.mjs";
import {
  assertValidItemId, buildPackageSyncEntries, getDeclaredEffectAssetPaths, getDeclaredTearAssetPaths,
  OPTIONAL_TEAR_FILES, packageSyncTargets,
} from "./item-package.mjs";
import { detectIsaacProcesses } from "./isaac-session.mjs";

const registry = "custom_items/registry.lua";
const itemsXml = "content/items.xml";

async function requireClosed(detect) {
  const status = await Promise.resolve().then(() => detect()).catch(() => null);
  if (status?.state !== "closed" || status.isaacRunning !== false) {
    throw new Error("Close Isaac and try again when the game can be verified closed.");
  }
  return status;
}

// A lexical allowlist alone cannot prevent writes through a junction or linked file.
async function checkPaths(root, files) {
  const checked = new Set();
  for (const file of files) {
    let current = root;
    for (const part of file.split("/")) {
      current = path.join(current, part);
      if (checked.has(current)) continue;
      const info = await lstat(current).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!info) break;
      if (info.isSymbolicLink() || (info.isFile() && info.nlink > 1)) {
        throw new Error("A linked mod file or folder prevents safe changes.");
      }
      if (current === path.join(root, file) ? !info.isFile() : !info.isDirectory()) {
        throw new Error("Check the installed mod folder for conflicting files or directories.");
      }
      checked.add(current);
    }
  }
}

async function installedMod(targetModDir) {
  if (!targetModDir?.trim()) throw new Error("Configure the installed Isaac mod folder and retry.");
  const root = assertSafeTargetModDir(await realpath(assertSafeTargetModDir(targetModDir)));
  await checkPaths(root, ["main.lua", itemsXml, registry]);
  const main = await readFile(path.join(root, "main.lua"), "utf8");
  if (ensureCustomItemsRegistryLoader(main).reason) {
    throw new Error("Check the installed mod folder. The item loader could not be added.");
  }
  return root;
}

function guidance(error) {
  return error.code === "ENOENT"
    ? "Check that the item package and installed Isaac mod are present, then retry."
    : error.message;
}

// The caller checks the effect against the intent. This path never records a review.
export async function installChatItem({ packageDir, intent, targetModDir }, detect = detectIsaacProcesses) {
  try {
    await requireClosed(detect);
    const root = await installedMod(targetModDir);
    const entries = await buildPackageSyncEntries(packageDir.trim());
    await checkPaths(root, entries.map((entry) => entry.targetRelative));
    const result = await syncCustomCollectiblesToMod([packageDir], root, {
      mergeItemsXml: true,
      preserveInstalled: true,
      ensureMainLuaLoader: true,
      detectProcesses: () => requireClosed(detect),
    });
    const item = result.packages.find((entry) => entry.packageDir);
    return {
      installed: true,
      message: `Installed ${item.name}. Start Isaac through REPENTOGON and enable the mod. Test on Save File 2 or 3 only.`,
    };
  } catch (error) {
    return { installed: false, message: guidance(error) };
  }
}

export async function uninstallChatItem({ itemId, targetModDir }, detect = detectIsaacProcesses) {
  try {
    assertValidItemId(itemId);
    await requireClosed(detect);
    const root = await installedMod(targetModDir);
    const dir = path.join(root, "custom_items", itemId);
    await checkPaths(root, [`custom_items/${itemId}/manifest.json`]);
    const installed = await readInstalledCustomItemDescriptors(root);
    const item = installed.find((entry) => entry.itemId === itemId);
    if (!item) {
      const existing = await lstat(dir).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (existing) throw new Error("Cannot verify the installed item. Its files were left in place.");
      return { removed: true, message: "This item is already absent from the mod." };
    }

    const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
    if (manifest.itemId !== itemId) throw new Error("The installed item manifest does not match.");
    const allowed = new Set([
      ...OPTIONAL_TEAR_FILES, ...getDeclaredTearAssetPaths(item.spec), ...getDeclaredEffectAssetPaths(item.spec),
    ]);
    const assets = manifest.files.map((file) => file.path).filter((file) => allowed.has(file));
    const files = packageSyncTargets(itemId, assets, dir, item.spec).map((entry) => entry.targetRelative);
    await checkPaths(root, files);

    const registryPath = path.join(root, registry);
    const xmlPath = path.join(root, itemsXml);
    const currentRegistry = await readFile(registryPath, "utf8");
    const xml = await readFile(xmlPath, "utf8");
    if (generateCustomItemsRegistryLua(installed) !== currentRegistry ||
        await mergeCustomItemsXml(xml, installed) !== xml) {
      throw new Error("The installed item list has changed. Check the mod before removing this item.");
    }
    const remaining = installed.filter((entry) => entry !== item);
    const nextXml = await mergeCustomItemsXml(xml, remaining);
    const nextRegistry = generateCustomItemsRegistryLua(remaining);
    await requireClosed(detect);
    await writeFile(xmlPath, nextXml);
    await writeFile(registryPath, nextRegistry);
    for (const file of files) await rm(path.join(root, file), { force: true });
    await rmdir(dir).catch((error) => {
      if (error.code !== "ENOTEMPTY") throw error;
    });
    return { removed: true, message: `Removed ${item.spec.name} from the mod.` };
  } catch (error) {
    return { removed: false, message: guidance(error) };
  }
}
