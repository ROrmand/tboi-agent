import { access, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkConditionHandlers, checkConditionMetadata } from '../scripts/generate-condition-metadata.mjs';
import { checkEffectMetadata } from '../scripts/generate-effect-metadata.mjs';
import {
  generateCustomItemsRegistryLua,
  mergeCustomItemsXml,
  readInstalledCustomItemDescriptors,
} from "./custom-items-manifest.mjs";
import { buildPackageSyncEntries, isPathInside, ItemPackageError, validateSyncEntry } from "./item-package.mjs";
import { validateItemPackage } from "./item-validate.mjs";

const root = path.resolve(import.meta.dirname, "..");

// Isaac loads these at startup. Generated art and save data stay in the
// installed mod directory and are not part of this copy.
export const MOD_FILES = [
  "main.lua",
  "condition_metadata.lua",
  "effect_metadata.lua",
  "expanded_effects.lua",
  "expanded_conditions.lua",
  "event_context.lua",
  "power_ledger.lua",
  "vanilla_audit.lua",
  "pickup_probe.lua",
  "pickup_capture.lua",
  "nebius_prompt.lua",
  "metadata.xml",
  "content/items.xml",
  "content/players.xml",
  "content/costumes2.xml",
  "content/sounds.xml",
  "content/entities2.xml",
  "content/gfx/characterportraits.anm2",
  "content/gfx/characterportraits.png",
  "content/gfx/charactermenu.anm2",
  "content/gfx/charactermenu.png",
  "resources/gfx/nebius_creator/white.png",
  "resources/gfx/ui/boss/nebius_creator_name.png",
  "resources/gfx/ui/boss/playername_aisaac.png",
  "resources/gfx/ui/stage/playerportrait_aisaac.png",
  "resources/gfx/characters/costumes/character_aisaac.png",
  "resources/gfx/characters/aisaac_techx.anm2",
  "resources/gfx/characters/creator_angel.anm2",
  "resources/gfx/characters/costumes/costume_creator_angel.png",
  "resources/gfx/characters/costumes/costume_aisaac_techx.png",
  "resources/gfx/items/collectibles/ember_orb.png",
  "resources/gfx/items/collectibles/generator_q0.png",
  "resources/gfx/items/collectibles/generator_q1.png",
  "resources/gfx/items/collectibles/generator_q2.png",
  "resources/gfx/items/collectibles/generator_q3.png",
  "resources/gfx/items/collectibles/generator_q4.png",
  "resources/gfx/items/collectibles/singularity_terminal.png",
];

async function collectCustomEntries(
  packageDirs = [],
  extraEntries = [],
  { luaOnly = false, validate = true } = {},
) {
  const entries = [];
  const seenTargets = new Set();

  for (const pkgDir of packageDirs) {
    if (validate) {
      const report = await validateItemPackage(pkgDir);
      if (!report.valid) {
        throw new ItemPackageError(
          "VALIDATION_FAILED",
          `Custom item package validation failed for ${pkgDir}:\n${report.truncatedSummary}`,
          { packageDir: report.packageDir, report },
        );
      }
    }
    const pkgEntries = await buildPackageSyncEntries(pkgDir);
    for (const entry of pkgEntries) {
      if (seenTargets.has(entry.targetRelative)) {
        throw new ItemPackageError(
          "DUPLICATE_SYNC_TARGET",
          `Duplicate custom sync target across packages: ${entry.targetRelative}`,
        );
      }
      seenTargets.add(entry.targetRelative);
      entries.push(entry);
    }
  }

  for (const rawEntry of extraEntries) {
    const entry = validateSyncEntry(rawEntry);
    try {
      await access(entry.sourcePath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        throw new ItemPackageError("MISSING_FILE", `Missing sync source file: ${entry.sourcePath}`);
      }
      throw error;
    }
    if (seenTargets.has(entry.targetRelative)) {
      throw new ItemPackageError(
        "DUPLICATE_SYNC_TARGET",
        `Duplicate custom sync target: ${entry.targetRelative}`,
      );
    }
    seenTargets.add(entry.targetRelative);
    entries.push(entry);
  }

  if (luaOnly) {
    return entries.filter((entry) => entry.kind === "lua" && entry.targetRelative.endsWith(".lua"));
  }
  return entries;
}

async function copyAllowlistedEntries(entries, target) {
  const to = path.resolve(target);
  const resolvedPairs = entries.map((entry) => {
    const destination = path.resolve(to, entry.targetRelative);
    if (!isPathInside(to, destination)) {
      throw new ItemPackageError(
        "UNSAFE_SYNC_TARGET",
        `Custom sync target escapes mod directory: ${entry.targetRelative}`,
      );
    }
    return { entry, destination };
  });

  const copied = [];
  for (const { entry, destination } of resolvedPairs) {
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(entry.sourcePath, destination);
    copied.push(entry.targetRelative);
  }
  return copied;
}

export async function syncCustomPackages(
  packageDirs,
  target,
  { luaOnly = false, validate = true } = {},
) {
  if (!Array.isArray(packageDirs)) {
    throw new ItemPackageError("INVALID_ARGUMENT", "packageDirs must be an array of package directories");
  }
  const entries = await collectCustomEntries(packageDirs, [], { luaOnly, validate });
  const copied = await copyAllowlistedEntries(entries, target);
  return { copied, luaOnly: Boolean(luaOnly) };
}

export async function syncMod(source, target, options = {}) {
  const from = path.resolve(source);
  const to = path.resolve(target);
  await checkConditionMetadata(path.join(from, 'condition_metadata.lua'));
  checkConditionHandlers(await readFile(path.join(from, 'main.lua'), 'utf8'));
  await checkEffectMetadata(path.join(from, 'effect_metadata.lua'));

  const hasCustomOptions =
    options?.customPackageDirs !== undefined || options?.extraEntries !== undefined;
  const customEntries = hasCustomOptions
    ? await collectCustomEntries(
      options.customPackageDirs ?? [],
      options.extraEntries ?? [],
      { luaOnly: Boolean(options.luaOnly), validate: options.validate ?? true },
    )
    : [];

  if (from.toLowerCase() === to.toLowerCase()) {
    if (!hasCustomOptions) return { copied: [], skipped: true };
    const copiedCustom = await copyAllowlistedEntries(customEntries, to);
    return { copied: [], copiedCustom, skipped: copiedCustom.length === 0 };
  }

  const copied = [];
  for (const relative of MOD_FILES) {
    const destination = path.join(to, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(from, relative), destination);
    copied.push(relative);
  }

  let copiedCustom = null;
  if (hasCustomOptions) {
    copiedCustom = await copyAllowlistedEntries(customEntries, to);
  }

  const installedCustomDescriptors = await readInstalledCustomItemDescriptors(to);
  if (installedCustomDescriptors.length > 0) {
    const targetItemsXmlPath = path.join(to, "content", "items.xml");
    let baseItemsXml = null;
    try {
      baseItemsXml = await readFile(targetItemsXmlPath, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (typeof baseItemsXml === "string" && /<\/items\s*>/i.test(baseItemsXml)) {
      const mergedItemsXml = await mergeCustomItemsXml(baseItemsXml, installedCustomDescriptors);
      await writeFile(targetItemsXmlPath, mergedItemsXml, "utf8");
      const registryLua = generateCustomItemsRegistryLua(installedCustomDescriptors);
      const registryPath = path.join(to, "custom_items", "registry.lua");
      await mkdir(path.dirname(registryPath), { recursive: true });
      await writeFile(registryPath, registryLua, "utf8");
    }
  }

  if (!hasCustomOptions) {
    return { copied, skipped: false };
  }

  return { copied, copiedCustom, skipped: false };
}

export async function installedModDirectory(env = process.env) {
  const fileEnv = await readEnv(path.join(root, ".env"));
  const configured = env.ISAAC_MOD_DIRECTORY || fileEnv.ISAAC_MOD_DIRECTORY;
  return configured
    ? path.resolve(root, configured)
    : path.join(root, "demo", "live-sprite-swap");
}

async function readEnv(file) {
  const values = {};
  try {
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
      const index = line.indexOf("=");
      if (index > 0 && !line.trimStart().startsWith("#")) values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return values;
}

if (process.argv[1]?.endsWith("sync-mod.mjs")) {
  const source = path.join(root, "demo", "live-sprite-swap");
  const target = await installedModDirectory();
  const result = await syncMod(source, target);
  if (result.skipped) console.log("Isaac mod directory is the repository copy. Nothing to copy.");
  else console.log(`Updated ${result.copied.length} mod files at ${target}. Restart Isaac to load Lua changes.`);
}
