import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LuaFactory } from "wasmoon";
import {
  CUSTOM_ITEMS_END_MARKER,
  CUSTOM_ITEMS_START_MARKER,
  CustomItemsManifestError,
  ensureCustomItemsRegistryLoader,
  extractItemNamesFromItemsXml,
  generateCustomItemsRegistryLua,
  isReservedShellItemName,
  mergeCustomItemsXml,
  syncCustomCollectiblesToMod,
} from "./custom-items-manifest.mjs";
import { authorItemPackage, createAuthorProvider } from "./item-author.mjs";
import { readItemPackage } from "./item-package.mjs";
import {
  checkForbiddenLuaPatterns,
  parseXmlDocument,
  validateItemPackage,
  validateLuaSyntax,
} from "./item-validate.mjs";
import { parseIsaacLog } from "./log-scenarios.mjs";
import { createWorkbenchStore } from "./workbench-store.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DEMO_MOD_DIR = path.join(REPO_ROOT, "demo", "live-sprite-swap");
const DEMO_ITEMS_XML_PATH = path.join(DEMO_MOD_DIR, "content", "items.xml");
const RUNTIME_GENERATED_DIR = path.join(REPO_ROOT, "runtime", "generated");
const EMBER_CHARM_DIR = path.join(
  REPO_ROOT,
  "content-contract",
  "samples",
  "ember-charm",
);

async function snapshotDirEntries(dirPath) {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .map((entry) => `${entry.isDirectory() ? "d" : "f"}:${entry.name}`)
      .sort();
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function sha256File(filePath) {
  const buf = await readFile(filePath);
  return createHash("sha256").update(buf).digest("hex");
}

test("isReservedShellItemName protects all 128 passive shells, 8 active shells, and reserved generator collectibles", () => {
  // All 128 passive shells: Generated Passive 00..127
  for (let i = 0; i < 128; i += 1) {
    const suffix = i < 100 ? String(i).padStart(2, "0") : String(i);
    assert.equal(isReservedShellItemName(`Generated Passive ${suffix}`), true, `slot ${suffix}`);
  }
  assert.equal(isReservedShellItemName("generated passive 00"), true);
  assert.equal(isReservedShellItemName("GENERATED PASSIVE 127"), true);
  assert.equal(isReservedShellItemName("Generated Passive 128"), false);

  // All 8 active shells: Generated Active 00..07
  for (let i = 0; i < 8; i += 1) {
    const suffix = String(i).padStart(2, "0");
    assert.equal(isReservedShellItemName(`Generated Active ${suffix}`), true, `active ${suffix}`);
  }
  assert.equal(isReservedShellItemName("generated active 07"), true);
  assert.equal(isReservedShellItemName("Generated Active 08"), false);

  // Reserved generator collectibles
  assert.equal(isReservedShellItemName("Singularity Terminal"), true);
  assert.equal(isReservedShellItemName("singularity terminal"), true);
  assert.equal(isReservedShellItemName("Ember Orb"), true);
  assert.equal(isReservedShellItemName("AI Item"), true);
  for (let q = 0; q <= 4; q += 1) {
    assert.equal(isReservedShellItemName(`Generator Q${q}`), true);
    assert.equal(isReservedShellItemName(`Generator ${q}`), true);
  }
  assert.equal(isReservedShellItemName("Generator Q5"), false);

  // Legitimate custom names
  assert.equal(isReservedShellItemName("Ember Charm"), false);
  assert.equal(isReservedShellItemName("Prism Volley"), false);
  assert.equal(isReservedShellItemName(""), false);
  assert.equal(isReservedShellItemName(null), false);
});

test("mergeCustomItemsXml preserves all 128 passive & 8 active shells, merges real collectibles idempotently, reverses cleanly, and rejects collisions", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "tboi-coexist-xml-"));
  try {
    const baseItemsXml = await readFile(DEMO_ITEMS_XML_PATH, "utf8");
    const baseNames = extractItemNamesFromItemsXml(baseItemsXml);

    // Baseline verification: 128 passive shells + 8 active shells + generator items
    for (let i = 0; i < 128; i += 1) {
      const suffix = i < 100 ? String(i).padStart(2, "0") : String(i);
      assert.ok(baseNames.includes(`Generated Passive ${suffix}`), `missing Generated Passive ${suffix}`);
    }
    for (let i = 0; i < 8; i += 1) {
      const suffix = String(i).padStart(2, "0");
      assert.ok(baseNames.includes(`Generated Active ${suffix}`), `missing Generated Active ${suffix}`);
    }

    // Author a Milestone 7 active item with custom tears
    const authored = await authorItemPackage({
      draftId: "draft-coexist-active",
      revisionId: "rev-0001",
      packagesDir: path.join(tempRoot, "packages"),
      provider: createAuthorProvider({ mode: "template" }),
      artBackend: "placeholder",
      input: {
        title: "Cinder Cannon",
        prompt: "4 room charges: unleash a scorching pulse and fire custom ember tears.",
        refinement: "Crisp custom regular tear sprites.",
        quality: 3,
        itemType: "active",
        hasCustomTears: true,
        notes: "Milestone 10 coexistence active test item.",
      },
    });
    assert.equal(authored.ok, true, authored.validationReport.truncatedSummary);

    // Merge Ember Charm (passive) + Cinder Cannon (active w/ custom tears)
    const mergedOnce = await mergeCustomItemsXml(baseItemsXml, [
      EMBER_CHARM_DIR,
      authored.packageDir,
    ]);

    assert.ok(mergedOnce.includes(CUSTOM_ITEMS_START_MARKER));
    assert.ok(mergedOnce.includes(CUSTOM_ITEMS_END_MARKER));

    const parsedMerged = parseXmlDocument(mergedOnce);
    assert.equal(parsedMerged.ok, true);
    assert.equal(parsedMerged.root.tag, "items");

    const mergedNames = extractItemNamesFromItemsXml(mergedOnce);
    assert.equal(mergedNames.length, baseNames.length + 2);
    assert.ok(mergedNames.includes("Ember Charm"));
    assert.ok(mergedNames.includes("Cinder Cannon"));

    // All 128 passive shells and 8 active shells remain completely untouched
    const baseShellLines = baseItemsXml
      .split(/\r?\n/)
      .filter((line) => /Generated (?:Passive|Active) \d+/.test(line));
    assert.equal(baseShellLines.length, 136);
    for (const line of baseShellLines) {
      assert.ok(mergedOnce.includes(line), `shell line mutated or missing: ${line}`);
    }

    // Verify real <passive> and <active> entries live strictly inside the delimited block
    const startIdx = mergedOnce.indexOf(CUSTOM_ITEMS_START_MARKER);
    const endIdx = mergedOnce.indexOf(CUSTOM_ITEMS_END_MARKER);
    assert.ok(startIdx > 0 && endIdx > startIdx);
    const blockText = mergedOnce.slice(startIdx, endIdx);
    assert.match(blockText, /<passive\b[^>]*name="Ember Charm"[^>]*gfx="custom\/ember_charm\.png"/);
    assert.match(blockText, /<active\b[^>]*name="Cinder Cannon"[^>]*gfx="custom\/cinder_cannon\.png"[^>]*maxcharges="4"/);

    // 100% idempotent when merged twice
    const mergedTwice = await mergeCustomItemsXml(mergedOnce, [
      EMBER_CHARM_DIR,
      authored.packageDir,
    ]);
    assert.equal(mergedTwice, mergedOnce);

    // Cleanly reversible when merged with []
    const restored = await mergeCustomItemsXml(mergedOnce, []);
    assert.equal(restored, baseItemsXml);

    // Collision rejection: Generated Passive 00 (case-insensitive)
    await assert.rejects(
      mergeCustomItemsXml(baseItemsXml, [
        {
          itemId: "fake_passive_shell",
          xml: '<passive id="fake_passive_shell" name="generated passive 00" description="Collision" quality="2" gfx="custom/fake_passive_shell.png" />',
        },
      ]),
      (error) => error instanceof CustomItemsManifestError && error.code === "RESERVED_ITEM_NAME_COLLISION",
    );

    // Collision rejection: Generated Active 07
    await assert.rejects(
      mergeCustomItemsXml(baseItemsXml, [
        {
          itemId: "fake_active_shell",
          xml: '<active id="fake_active_shell" name="Generated Active 07" description="Collision" quality="3" maxcharges="6" gfx="custom/fake_active_shell.png" />',
        },
      ]),
      (error) => error instanceof CustomItemsManifestError && error.code === "RESERVED_ITEM_NAME_COLLISION",
    );

    // Collision rejection: existing non-shell collectible in baseItemsXml
    const customBaseXml = baseItemsXml.replace(
      "</items>",
      '  <passive name="Existing Mod Relic" description="Already present" gfx="ember_orb.png" quality="2" />\n</items>',
    );
    await assert.rejects(
      mergeCustomItemsXml(customBaseXml, [
        {
          itemId: "existing_relic_dup",
          xml: '<passive id="existing_relic_dup" name="existing mod relic" description="Dup" quality="2" gfx="custom/existing_relic_dup.png" />',
        },
      ]),
      (error) => error instanceof CustomItemsManifestError && error.code === "EXISTING_ITEM_NAME_COLLISION",
    );

    // Collision rejection: duplicate custom item names in the same batch (case-insensitive)
    await assert.rejects(
      mergeCustomItemsXml(baseItemsXml, [
        EMBER_CHARM_DIR,
        {
          itemId: "ember_charm_alt",
          xml: '<passive id="ember_charm_alt" name="ember charm" description="Duplicate name" quality="2" gfx="custom/ember_charm_alt.png" />',
        },
      ]),
      (error) => error instanceof CustomItemsManifestError && error.code === "DUPLICATE_CUSTOM_ITEM_NAME",
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("generated custom_items/registry.lua executes in wasmoon, loads Ember Charm as real collectible 901, ignores shell IDs, and emits Milestone 9 scenario logs", async () => {
  const emberPkg = await readItemPackage(EMBER_CHARM_DIR);
  const registryLua = generateCustomItemsRegistryLua([
    {
      itemId: emberPkg.spec.itemId,
      spec: emberPkg.spec,
      revisionId: "rev-0001",
    },
    {
      itemId: "missing_relic",
      name: "Missing Relic",
      itemType: "passive",
      revisionId: "rev-0002",
    },
    {
      itemId: "broken_relic",
      name: "Broken Relic",
      itemType: "active",
      revisionId: "rev-0003",
    },
  ]);

  // Verify generated Lua passes offline syntax & static safety validation
  const syntaxCheck = await validateLuaSyntax(registryLua);
  assert.equal(syntaxCheck.valid, true, syntaxCheck.errors[0]?.message);
  assert.deepEqual(checkForbiddenLuaPatterns(registryLua), []);

  const factory = new LuaFactory();
  const lua = await factory.createEngine();
  try {
    const printedLogs = [];

    lua.global.set("__host_ember_charm_src", emberPkg.lua);
    lua.global.set("__host_registry_src", registryLua);
    lua.global.set("__host_record_log", (line) => {
      printedLogs.push(String(line));
    });

    const outcome = await lua.doString(`
      -- Mock Isaac API: Isaac.GetItemIdByName, RegisterMod, ModCallbacks, CacheFlag, print
      ModCallbacks = {
        MC_EVALUATE_CACHE = 8,
        MC_USE_ITEM = 3,
        MC_POST_FIRE_TEAR = 61,
      }
      CacheFlag = {
        CACHE_DAMAGE = 1,
        CACHE_SPEED = 16,
      }

      local SHELL_PASSIVE_00_ID = 701
      local REAL_EMBER_CHARM_ID = 901
      local REAL_BROKEN_RELIC_ID = 902

      Isaac = {
        GetItemIdByName = function(name)
          if name == "Ember Charm" then
            return REAL_EMBER_CHARM_ID
          elseif name == "Broken Relic" then
            return REAL_BROKEN_RELIC_ID
          elseif name == "Generated Passive 00" then
            return SHELL_PASSIVE_00_ID
          end
          return -1
        end,
      }

      function print(...)
        local parts = {}
        for i = 1, select("#", ...) do
          parts[i] = tostring(select(i, ...))
        end
        __host_record_log(table.concat(parts, "\t"))
      end

      function RegisterMod(modName, apiVersion)
        local callbacks = {}
        return {
          Name = modName,
          ApiVersion = apiVersion,
          _callbacks = callbacks,
          AddCallback = function(self, callbackId, fn, param)
            table.insert(callbacks, {
              callbackId = callbackId,
              fn = fn,
              param = param,
            })
          end,
        }
      end

      -- Preload real content-contract/samples/ember-charm/item.lua and a faulty item module
      package.preload["custom_items.ember_charm.item"] = function()
        local chunk, err = load(__host_ember_charm_src, "custom_items/ember_charm/item.lua", "t")
        assert(chunk, err)
        return chunk()
      end
      package.preload["custom_items.broken_relic.item"] = function()
        return {
          id = "broken_relic",
          register = function()
            error("simulated registration boom")
          end,
        }
      end

      local registryChunk, regErr = load(__host_registry_src, "custom_items/registry.lua", "t")
      assert(registryChunk, regErr)
      local registry = registryChunk()

      local mod = RegisterMod("LiveSpriteSwapDemo", 1)
      local regResult = registry.registerAll(mod)

      local function makePlayer(ownedIds)
        return {
          Damage = 3.5,
          HasCollectible = function(_, id)
            return ownedIds[id] == true
          end,
        }
      end

      local function fireEvaluateCache(player, cacheFlag)
        for _, cb in ipairs(mod._callbacks) do
          if cb.callbackId == ModCallbacks.MC_EVALUATE_CACHE then
            if cb.param == nil or cb.param == cacheFlag then
              cb.fn(mod, player, cacheFlag)
            end
          end
        end
      end

      -- Player holding real collectible ID 901 gets +0.5 damage
      local playerWithReal = makePlayer({ [REAL_EMBER_CHARM_ID] = true })
      fireEvaluateCache(playerWithReal, CacheFlag.CACHE_DAMAGE)

      -- Player holding ONLY shell ID 701 (Generated Passive 00) gets NO bonus
      local playerWithShell = makePlayer({ [SHELL_PASSIVE_00_ID] = true })
      fireEvaluateCache(playerWithShell, CacheFlag.CACHE_DAMAGE)

      -- Player holding real collectible 901 on unrelated cache flag gets NO bonus
      local playerOtherFlag = makePlayer({ [REAL_EMBER_CHARM_ID] = true })
      fireEvaluateCache(playerOtherFlag, CacheFlag.CACHE_SPEED)

      return {
        entryCount = #registry.ENTRIES,
        emberModulePath = registry.ENTRIES[1].modulePath,
        loadedCount = #regResult.loaded,
        blockedCount = #regResult.blocked,
        failedCount = #regResult.failed,
        resolvedEmberId = regResult.byId["ember_charm"],
        realDamage = playerWithReal.Damage,
        shellDamage = playerWithShell.Damage,
        otherFlagDamage = playerOtherFlag.Damage,
      }
    `);

    assert.equal(outcome.entryCount, 3);
    assert.equal(outcome.emberModulePath, "custom_items.ember_charm.item");
    assert.equal(outcome.loadedCount, 1);
    assert.equal(outcome.blockedCount, 1);
    assert.equal(outcome.failedCount, 1);
    assert.equal(outcome.resolvedEmberId, 901);
    assert.equal(outcome.realDamage, 4.0);
    assert.equal(outcome.shellDamage, 3.5);
    assert.equal(outcome.otherFlagDamage, 3.5);

    // Verify emitted [WORKBENCH_SCENARIO] logs parse cleanly through Milestone 9's parseIsaacLog
    const simulatedIsaacLog = printedLogs
      .map((line) => `[INFO] - [Lua] ${line}`)
      .join("\n");

    const emberParsed = parseIsaacLog(simulatedIsaacLog, {
      itemId: "ember_charm",
      revisionId: "rev-0001",
    });
    assert.equal(emberParsed.parseWarnings.length, 0);
    assert.equal(emberParsed.structuredEvents.length, 1);
    assert.equal(emberParsed.structuredEvents[0].event, "loaded");
    assert.match(emberParsed.structuredEvents[0].detail, /901/);
    assert.equal(emberParsed.errors.length, 0);

    const missingParsed = parseIsaacLog(simulatedIsaacLog, {
      itemId: "missing_relic",
      revisionId: "rev-0002",
    });
    assert.equal(missingParsed.parseWarnings.length, 0);
    assert.equal(missingParsed.structuredEvents.length, 1);
    assert.equal(missingParsed.structuredEvents[0].event, "blocked");
    assert.equal(missingParsed.parsedStatus, "blocked");

    const brokenParsed = parseIsaacLog(simulatedIsaacLog, {
      itemId: "broken_relic",
      revisionId: "rev-0003",
    });
    assert.equal(brokenParsed.parseWarnings.length, 0);
    assert.equal(brokenParsed.structuredEvents.length, 1);
    assert.equal(brokenParsed.structuredEvents[0].event, "assert_fail");
    assert.equal(brokenParsed.parsedStatus, "fail");
    assert.match(brokenParsed.truncatedError, /simulated registration boom/);
  } finally {
    lua.global.close();
  }
});

test("full workbench pipeline (draft -> author -> validate -> syncCustomCollectiblesToMod) enforces Milestone 5 safety and leaves runtime/generated/ and demo/live-sprite-swap/ untouched", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "tboi-coexist-e2e-"));

  // Snapshot repo state BEFORE running the full workbench pipeline
  const demoItemsHashBefore = await sha256File(DEMO_ITEMS_XML_PATH);
  const demoMainHashBefore = await sha256File(path.join(DEMO_MOD_DIR, "main.lua"));
  const demoEntriesBefore = await snapshotDirEntries(DEMO_MOD_DIR);
  const runtimeGeneratedBefore = await snapshotDirEntries(RUNTIME_GENERATED_DIR);

  try {
    // 1. Draft (Milestone 2 store in temp dir)
    const store = createWorkbenchStore({
      baseDir: path.join(tempRoot, "workbench", "drafts"),
    });
    const created = await store.createDraft({
      title: "Solar Lance",
      prompt: "4 room charges: release a solar blast and shoot custom radiant tears.",
      refinement: "Keep RegularTear1-RegularTear13 sizing clean.",
      quality: 3,
      itemType: "active",
      notes: "Milestone 10 end-to-end coexistence test.",
    });

    // 2. Author (Milestone 7 authoring + Milestone 6 placeholder art & regular tear packer)
    const authored = await authorItemPackage({
      draftId: created.draft.draftId,
      revisionId: created.revision.revisionId,
      packagesDir: path.join(tempRoot, "workbench", "packages"),
      provider: createAuthorProvider({ mode: "template" }),
      artBackend: "placeholder",
      input: {
        title: created.revision.title,
        prompt: created.revision.prompt,
        refinement: created.revision.refinement,
        quality: created.revision.quality,
        itemType: created.revision.itemType,
        hasCustomTears: true,
        notes: created.revision.notes,
      },
    });
    assert.equal(authored.ok, true, authored.validationReport.truncatedSummary);

    // 3. Validate offline (Milestone 4)
    const emberReport = await validateItemPackage(EMBER_CHARM_DIR);
    assert.equal(emberReport.valid, true, emberReport.truncatedSummary);
    const solarReport = await validateItemPackage(authored.packageDir);
    assert.equal(solarReport.valid, true, solarReport.truncatedSummary);

    // Save revision in draft store referencing the authored package
    await store.saveRevision(created.draft.draftId, {
      title: created.revision.title,
      prompt: created.revision.prompt,
      refinement: created.revision.refinement,
      quality: created.revision.quality,
      itemType: created.revision.itemType,
      notes: created.revision.notes,
      packagePath: authored.packageDir,
      spec: authored.spec,
      validationReport: solarReport,
    });

    // 4. Prepare a temp installed mod directory with items.xml and protected save/ledger fixtures
    const tempModDir = path.join(tempRoot, "installed_mod");
    await mkdir(path.join(tempModDir, "content"), { recursive: true });
    await cp(DEMO_ITEMS_XML_PATH, path.join(tempModDir, "content", "items.xml"));
    await writeFile(path.join(tempModDir, "save1.dat"), "protected-save-1", "utf8");
    await writeFile(path.join(tempModDir, "art-reservations.json"), '{"reserved":[]}\n', "utf8");
    await writeFile(path.join(tempModDir, "job-journal.json"), '{"jobs":[]}\n', "utf8");

    // Milestone 5 safety: refuse mergeItemsXml when Isaac is running
    await assert.rejects(
      syncCustomCollectiblesToMod([EMBER_CHARM_DIR, authored.packageDir], tempModDir, {
        mergeItemsXml: true,
        isaacRunning: true,
      }),
      (error) => error instanceof CustomItemsManifestError && error.code === "ISAAC_RUNNING_RESTART_REQUIRED",
    );

    // Safety guard: refuse targeting repo demo/live-sprite-swap/ or runtime/generated/
    await assert.rejects(
      syncCustomCollectiblesToMod([EMBER_CHARM_DIR], DEMO_MOD_DIR, {
        mergeItemsXml: true,
        isaacRunning: false,
      }),
      (error) => error instanceof CustomItemsManifestError && error.code === "FORBIDDEN_TARGET_DIR",
    );
    await assert.rejects(
      syncCustomCollectiblesToMod([EMBER_CHARM_DIR], RUNTIME_GENERATED_DIR, {
        mergeItemsXml: false,
      }),
      (error) => error instanceof CustomItemsManifestError && error.code === "FORBIDDEN_TARGET_DIR",
    );

    // 5. Sync custom collectibles when Isaac is closed
    const syncResult = await syncCustomCollectiblesToMod(
      [
        { packageDir: EMBER_CHARM_DIR, revisionId: "rev-0001" },
        {
          packageDir: authored.packageDir,
          draftId: created.draft.draftId,
          revisionId: "rev-0002",
        },
      ],
      tempModDir,
      {
        mergeItemsXml: true,
        isaacRunning: false,
      },
    );

    assert.equal(syncResult.ok, true);
    assert.equal(syncResult.itemsXmlMerged, true);
    assert.equal(syncResult.registryPath, "custom_items/registry.lua");
    assert.equal(syncResult.packages.length, 2);

    // Verify custom package files, tear assets, registry.lua, and merged items.xml exist in temp target
    const syncedRegistry = await readFile(path.join(tempModDir, "custom_items", "registry.lua"), "utf8");
    assert.match(syncedRegistry, /custom_items\." \.\. "ember_charm" \.\. "\.item/);
    assert.match(syncedRegistry, /custom_items\." \.\. "solar_lance" \.\. "\.item/);
    assert.equal((await validateLuaSyntax(syncedRegistry)).valid, true);

    await readFile(path.join(tempModDir, "custom_items", "ember_charm", "item.lua"), "utf8");
    await readFile(path.join(tempModDir, "custom_items", "solar_lance", "item.lua"), "utf8");
    await readFile(path.join(tempModDir, "resources", "gfx", "items", "collectibles", "custom", "ember_charm.png"));
    await readFile(path.join(tempModDir, "resources", "gfx", "items", "collectibles", "custom", "solar_lance.png"));
    await readFile(path.join(tempModDir, "resources", "gfx", "tears", "custom", "solar_lance", "tear.png"));
    await readFile(path.join(tempModDir, "resources", "gfx", "tears", "custom", "solar_lance", "tear.anm2"), "utf8");

    const mergedTargetXml = await readFile(path.join(tempModDir, "content", "items.xml"), "utf8");
    const targetNames = extractItemNamesFromItemsXml(mergedTargetXml);
    assert.ok(targetNames.includes("Generated Passive 00"));
    assert.ok(targetNames.includes("Generated Passive 127"));
    assert.ok(targetNames.includes("Generated Active 00"));
    assert.ok(targetNames.includes("Generated Active 07"));
    assert.ok(targetNames.includes("Ember Charm"));
    assert.ok(targetNames.includes("Solar Lance"));

    // Protected save & ledger files in target remain completely untouched
    assert.equal(await readFile(path.join(tempModDir, "save1.dat"), "utf8"), "protected-save-1");
    assert.equal(await readFile(path.join(tempModDir, "art-reservations.json"), "utf8"), '{"reserved":[]}\n');
    assert.equal(await readFile(path.join(tempModDir, "job-journal.json"), "utf8"), '{"jobs":[]}\n');

    // Repo demo/live-sprite-swap/ and runtime/generated/ remain 100% untouched
    assert.equal(await sha256File(DEMO_ITEMS_XML_PATH), demoItemsHashBefore);
    assert.equal(await sha256File(path.join(DEMO_MOD_DIR, "main.lua")), demoMainHashBefore);
    assert.deepEqual(await snapshotDirEntries(DEMO_MOD_DIR), demoEntriesBefore);
    assert.deepEqual(await snapshotDirEntries(RUNTIME_GENERATED_DIR), runtimeGeneratedBefore);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("generated custom_items/registry.lua prefers Isaac global include() over require() and ensureCustomItemsRegistryLoader is idempotent", async () => {
  const emberPkg = await readItemPackage(EMBER_CHARM_DIR);
  const registryLua = generateCustomItemsRegistryLua([
    {
      itemId: emberPkg.spec.itemId,
      spec: emberPkg.spec,
      revisionId: "rev-0001",
    },
  ]);

  const factory = new LuaFactory();
  const lua = await factory.createEngine();
  try {
    lua.global.set("__host_ember_charm_src", emberPkg.lua);
    lua.global.set("__host_registry_src", registryLua);

    const outcome = await lua.doString(`
      ModCallbacks = { MC_EVALUATE_CACHE = 8 }
      CacheFlag = { CACHE_DAMAGE = 1 }
      Isaac = {
        GetItemIdByName = function(name)
          return name == "Ember Charm" and 915 or -1
        end,
      }
      local includeCalls = {}
      function include(modulePath)
        table.insert(includeCalls, modulePath)
        if modulePath == "custom_items.ember_charm.item" then
          local chunk, err = load(__host_ember_charm_src, "custom_items/ember_charm/item.lua", "t")
          assert(chunk, err)
          return chunk()
        end
        error("unexpected include: " .. tostring(modulePath))
      end
      local mod = {
        _callbacks = {},
        AddCallback = function(self, id, fn)
          table.insert(self._callbacks, { id = id, fn = fn })
        end,
      }
      local regChunk, regErr = load(__host_registry_src, "custom_items/registry.lua", "t")
      assert(regChunk, regErr)
      local reg = regChunk()
      local res = reg.registerAll(mod)
      return {
        includeCount = #includeCalls,
        firstInclude = includeCalls[1],
        loadedCount = #res.loaded,
        resolvedId = res.byId["ember_charm"],
      }
    `);

    assert.equal(outcome.includeCount, 1);
    assert.equal(outcome.firstInclude, "custom_items.ember_charm.item");
    assert.equal(outcome.loadedCount, 1);
    assert.equal(outcome.resolvedId, 915);
  } finally {
    lua.global.close();
  }

  const baseMain = 'local Demo = RegisterMod("Live Sprite Swap Demo", 1)\n';
  const first = ensureCustomItemsRegistryLoader(baseMain);
  assert.equal(first.changed, true);
  assert.match(first.source, /^do$/m);
  assert.match(first.source, /customItemsRegistry\.registerAll\(Demo\)/);
  assert.equal((await validateLuaSyntax(first.source)).valid, true);

  const second = ensureCustomItemsRegistryLoader(first.source);
  assert.equal(second.changed, false);
  assert.equal(second.source, first.source);
});

