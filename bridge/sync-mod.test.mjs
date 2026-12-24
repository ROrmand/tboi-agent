import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { MOD_FILES, syncCustomPackages, syncMod } from "./sync-mod.mjs";
import { writeItemPackage } from "./item-package.mjs";
import { renderConditionMetadata } from '../scripts/generate-condition-metadata.mjs';
import { renderEffectMetadata } from '../scripts/generate-effect-metadata.mjs';

const SAMPLE_PACKAGE_DIR = path.resolve(import.meta.dirname, "..", "content-contract", "samples", "ember-charm");

test('stale effect metadata fails before any source is copied', async () => {
  const source=await mkdtemp(path.join(os.tmpdir(),'effect-src-'));
  const target=path.join(source,'target');
  try {
    await writeFile(path.join(source,'main.lua'),await readFile(new URL('../demo/live-sprite-swap/main.lua',import.meta.url),'utf8'));
    await writeFile(path.join(source,'condition_metadata.lua'),renderConditionMetadata());
    await writeFile(path.join(source,'effect_metadata.lua'),'return {}\n');
    await assert.rejects(syncMod(source,target),/Stale effect metadata/);
    await assert.rejects(readFile(path.join(target,'main.lua')),{code:'ENOENT'});
  } finally {await rm(source,{recursive:true,force:true});}
});

test("sync copies the Lua and XML Isaac loads and leaves generated art alone", async () => {
  const mainSource = await readFile(new URL('../demo/live-sprite-swap/main.lua', import.meta.url), 'utf8');
  const source = await mkdtemp(path.join(os.tmpdir(), "mod-src-"));
  const target = await mkdtemp(path.join(os.tmpdir(), "mod-dst-"));
  try {
    for (const relative of MOD_FILES) {
      const file = path.join(source, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, relative === 'condition_metadata.lua' ? renderConditionMetadata() : relative === 'effect_metadata.lua' ? renderEffectMetadata() : relative === 'main.lua' ? mainSource : `source ${relative}`);
    }
    const art = path.join(target, "resources", "gfx", "items", "collectibles", "generated_slot_00.png");
    await mkdir(path.dirname(art), { recursive: true });
    await writeFile(art, "keep");
    const save = path.join(target, "save1.dat");
    await writeFile(save, "protected save file 1");
    assert.equal(MOD_FILES.some(relative => /save|\.dat$/i.test(relative)), false);
    const result = await syncMod(source, target);
    assert.deepEqual(result.copied, MOD_FILES);
    assert.equal(await readFile(path.join(target, "main.lua"), "utf8"), mainSource);
    assert.equal(await readFile(art, "utf8"), "keep");
    assert.equal(await readFile(save, "utf8"), "protected save file 1");
    assert.deepEqual(await syncMod(source, source), { copied: [], skipped: true });
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

test("syncMod with customPackageDirs copies only MOD_FILES and allowlisted custom files while ignoring stray files", async () => {
  const mainSource = await readFile(new URL("../demo/live-sprite-swap/main.lua", import.meta.url), "utf8");
  const source = await mkdtemp(path.join(os.tmpdir(), "mod-src-custom-"));
  const target = await mkdtemp(path.join(os.tmpdir(), "mod-dst-custom-"));
  const pkgBase = await mkdtemp(path.join(os.tmpdir(), "mod-pkg-custom-"));
  try {
    for (const relative of MOD_FILES) {
      const file = path.join(source, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        relative === "condition_metadata.lua"
          ? renderConditionMetadata()
          : relative === "effect_metadata.lua"
            ? renderEffectMetadata()
            : relative === "main.lua"
              ? mainSource
              : `source ${relative}`,
      );
    }
    // Stray files in source mod dir must NOT be copied
    await writeFile(path.join(source, "stray-source.txt"), "do not copy");

    // Existing generated art and save files in target must be preserved
    const art = path.join(target, "resources", "gfx", "items", "collectibles", "generated_slot_00.png");
    await mkdir(path.dirname(art), { recursive: true });
    await writeFile(art, "keep");
    const save = path.join(target, "save1.dat");
    await writeFile(save, "protected save file 1");

    // Build a temporary custom package copy with stray files inside it
    const pkgDir = path.join(pkgBase, "ember_charm");
    const sampleSpec = JSON.parse(await readFile(path.join(SAMPLE_PACKAGE_DIR, "spec.json"), "utf8"));
    const sampleXml = await readFile(path.join(SAMPLE_PACKAGE_DIR, "item.xml"), "utf8");
    const sampleLua = await readFile(path.join(SAMPLE_PACKAGE_DIR, "item.lua"), "utf8");
    const sampleIcon = await readFile(path.join(SAMPLE_PACKAGE_DIR, "icon.png"));
    await writeItemPackage(pkgDir, {
      spec: sampleSpec,
      xml: sampleXml,
      lua: sampleLua,
      iconBuffer: sampleIcon,
    });
    await writeFile(path.join(pkgDir, "notes.txt"), "stray notes");
    await writeFile(path.join(pkgDir, "secret.tmp"), "stray secret");

    const result = await syncMod(source, target, { customPackageDirs: [pkgDir] });
    assert.deepEqual(result.copied, MOD_FILES);
    assert.deepEqual(result.copiedCustom, [
      "custom_items/ember_charm/item.lua",
      "custom_items/ember_charm/item.xml",
      "custom_items/ember_charm/spec.json",
      "custom_items/ember_charm/manifest.json",
      "resources/gfx/items/collectibles/custom/ember_charm.png",
    ]);
    assert.equal(result.skipped, false);

    // Verify allowlisted custom files were copied
    assert.equal(await readFile(path.join(target, "custom_items/ember_charm/item.lua"), "utf8"), sampleLua);
    assert.equal(await readFile(path.join(target, "custom_items/ember_charm/item.xml"), "utf8"), sampleXml);
    assert.deepEqual(
      await readFile(path.join(target, "resources/gfx/items/collectibles/custom/ember_charm.png")),
      sampleIcon,
    );

    // Verify stray files were NOT copied anywhere
    await assert.rejects(readFile(path.join(target, "stray-source.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(target, "custom_items/ember_charm/notes.txt")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(target, "custom_items/ember_charm/secret.tmp")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(target, "notes.txt")), { code: "ENOENT" });

    // Verify existing target files stay untouched
    assert.equal(await readFile(art, "utf8"), "keep");
    assert.equal(await readFile(save, "utf8"), "protected save file 1");
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
    await rm(pkgBase, { recursive: true, force: true });
  }
});

test("syncMod rejects invalid custom package before copying MOD_FILES", async () => {
  const mainSource = await readFile(new URL("../demo/live-sprite-swap/main.lua", import.meta.url), "utf8");
  const source = await mkdtemp(path.join(os.tmpdir(), "mod-src-fail-"));
  const target = await mkdtemp(path.join(os.tmpdir(), "mod-dst-fail-"));
  const badPkg = await mkdtemp(path.join(os.tmpdir(), "mod-bad-pkg-"));
  try {
    await writeFile(path.join(source, "main.lua"), mainSource);
    await writeFile(path.join(source, "condition_metadata.lua"), renderConditionMetadata());
    await writeFile(path.join(source, "effect_metadata.lua"), renderEffectMetadata());
    await writeFile(path.join(badPkg, "spec.json"), JSON.stringify({ itemId: "../escape" }));

    await assert.rejects(syncMod(source, target, { customPackageDirs: [badPkg] }), /Invalid itemId/);
    await assert.rejects(readFile(path.join(target, "main.lua")), { code: "ENOENT" });
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
    await rm(badPkg, { recursive: true, force: true });
  }
});

function buildValidTearAnm2() {
  const animations = Array.from(
    { length: 13 },
    (_, i) => `    <Animation Name="RegularTear${i + 1}" FrameNum="15" Loop="true" />`,
  ).join("\n");
  return (
    `<AnimatedActor>\n` +
    `  <Info Fps="30" />\n` +
    `  <Content><Spritesheets><Spritesheet Path="tear.png" Id="0" /></Spritesheets></Content>\n` +
    `  <Animations DefaultAnimation="RegularTear6">\n` +
    `${animations}\n` +
    `  </Animations>\n` +
    `</AnimatedActor>\n`
  );
}

test("syncCustomPackages with luaOnly copies only .lua entries and preserves other files", async () => {
  const target = await mkdtemp(path.join(os.tmpdir(), "mod-dst-luaonly-"));
  const pkgBase = await mkdtemp(path.join(os.tmpdir(), "mod-pkg-luaonly-"));
  try {
    const pkgDir = path.join(pkgBase, "spark_tear");
    const sampleIcon = await readFile(path.join(SAMPLE_PACKAGE_DIR, "icon.png"));
    const tearAtlas = await sharp({
      create: { width: 256, height: 64, channels: 4, background: { r: 120, g: 210, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();
    await writeItemPackage(pkgDir, {
      spec: {
        schemaVersion: 1,
        itemId: "spark_tear",
        name: "Spark Tear",
        description: "Crackling shots",
        quality: 3,
        itemType: "passive",
        tags: ["tears"],
        hasCustomTears: true,
        callbacksNeeded: ["MC_POST_FIRE_TEAR"],
        requiredApis: ["EntityTear:GetSprite"],
        gameplaySummary: "Fires custom crackling tears.",
        testScenario: {
          setup: "Start Save File 2.",
          action: "Give Spark Tear and fire.",
          expected: "Custom tear sprite appears.",
        },
        tearAssets: {
          atlas: "tear.png",
          anm2: "tear.anm2",
        },
      },
      xml: '<passive id="spark_tear" name="Spark Tear" description="Crackling shots" quality="3" gfx="custom/spark_tear.png" />\n',
      lua: 'return { id = "spark_tear", register = function() end }\n',
      iconBuffer: sampleIcon,
      extraFiles: {
        "tear.png": tearAtlas,
        "tear.anm2": buildValidTearAnm2(),
      },
    });
    await writeFile(path.join(pkgDir, "notes.txt"), "ignore me");

    const luaOnlyResult = await syncCustomPackages([pkgDir], target, { luaOnly: true });
    assert.equal(luaOnlyResult.luaOnly, true);
    assert.deepEqual(luaOnlyResult.copied, ["custom_items/spark_tear/item.lua"]);

    // Lua copied, non-Lua files NOT copied
    assert.match(await readFile(path.join(target, "custom_items/spark_tear/item.lua"), "utf8"), /spark_tear/);
    await assert.rejects(readFile(path.join(target, "custom_items/spark_tear/item.xml")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(target, "custom_items/spark_tear/spec.json")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(target, "custom_items/spark_tear/manifest.json")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(target, "resources/gfx/items/collectibles/custom/spark_tear.png")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(target, "resources/gfx/tears/custom/spark_tear/tear.png")), { code: "ENOENT" });

    // Full sync copies all allowlisted files including tear art, still excluding notes.txt
    const fullResult = await syncCustomPackages([pkgDir], target);
    assert.equal(fullResult.luaOnly, false);
    assert.deepEqual(fullResult.copied, [
      "custom_items/spark_tear/item.lua",
      "custom_items/spark_tear/item.xml",
      "custom_items/spark_tear/spec.json",
      "custom_items/spark_tear/manifest.json",
      "resources/gfx/items/collectibles/custom/spark_tear.png",
      "resources/gfx/tears/custom/spark_tear/tear.anm2",
      "resources/gfx/tears/custom/spark_tear/tear.png",
    ]);
    await assert.rejects(readFile(path.join(target, "custom_items/spark_tear/notes.txt")), { code: "ENOENT" });
  } finally {
    await rm(target, { recursive: true, force: true });
    await rm(pkgBase, { recursive: true, force: true });
  }
});

test("syncCustomPackages rejects packages that fail offline validation before copying any files", async () => {
  const target = await mkdtemp(path.join(os.tmpdir(), "mod-dst-invalid-"));
  const pkgBase = await mkdtemp(path.join(os.tmpdir(), "mod-pkg-invalid-"));
  try {
    const sampleSpec = JSON.parse(await readFile(path.join(SAMPLE_PACKAGE_DIR, "spec.json"), "utf8"));
    const sampleXml = await readFile(path.join(SAMPLE_PACKAGE_DIR, "item.xml"), "utf8");
    const sampleIcon = await readFile(path.join(SAMPLE_PACKAGE_DIR, "icon.png"));

    // Package with forbidden Lua pattern + syntax mismatch
    const unsafePkg = path.join(pkgBase, "unsafe_charm");
    await writeItemPackage(unsafePkg, {
      spec: sampleSpec,
      xml: sampleXml,
      lua: 'local function bad()\n  os.execute("echo nope")\nend\nreturn { id = "ember_charm", register = bad }\n',
      iconBuffer: sampleIcon,
    });

    await assert.rejects(
      syncCustomPackages([unsafePkg], target),
      (error) => {
        assert.equal(error.code, "VALIDATION_FAILED");
        assert.match(error.message, /forbidden-os-execute/);
        return true;
      },
    );

    // No files should have been copied into target
    await assert.rejects(
      readFile(path.join(target, "custom_items/ember_charm/item.lua")),
      { code: "ENOENT" },
    );
    await assert.rejects(
      readFile(path.join(target, "resources/gfx/items/collectibles/custom/ember_charm.png")),
      { code: "ENOENT" },
    );

    // Also verify invalid second package blocks copying even the first valid package
    const validPkg = path.join(pkgBase, "valid_charm");
    const sampleLua = await readFile(path.join(SAMPLE_PACKAGE_DIR, "item.lua"), "utf8");
    await writeItemPackage(validPkg, {
      spec: { ...sampleSpec, itemId: "valid_charm" },
      xml: '<passive id="valid_charm" name="Ember Charm" description="Warmth beneath the ribs" quality="2" cache="damage" gfx="custom/valid_charm.png" />\n',
      lua: sampleLua,
      iconBuffer: sampleIcon,
    });

    await assert.rejects(
      syncCustomPackages([validPkg, unsafePkg], target),
      (error) => error.code === "VALIDATION_FAILED",
    );
    await assert.rejects(
      readFile(path.join(target, "custom_items/valid_charm/item.lua")),
      { code: "ENOENT" },
    );
  } finally {
    await rm(target, { recursive: true, force: true });
    await rm(pkgBase, { recursive: true, force: true });
  }
});

test("syncMod preserves installed custom items in content/items.xml and regenerates custom_items/registry.lua", async () => {
  const mainSource = await readFile(new URL("../demo/live-sprite-swap/main.lua", import.meta.url), "utf8");
  const baseItemsXml = await readFile(new URL("../demo/live-sprite-swap/content/items.xml", import.meta.url), "utf8");
  const source = await mkdtemp(path.join(os.tmpdir(), "mod-src-preserve-"));
  const target = await mkdtemp(path.join(os.tmpdir(), "mod-dst-preserve-"));
  try {
    for (const relative of MOD_FILES) {
      const file = path.join(source, relative);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(
        file,
        relative === "condition_metadata.lua"
          ? renderConditionMetadata()
          : relative === "effect_metadata.lua"
            ? renderEffectMetadata()
            : relative === "main.lua"
              ? mainSource
              : relative === "content/items.xml"
                ? baseItemsXml
                : `source ${relative}`,
      );
    }

    // Pre-install Ember Charm in target/custom_items/ before running syncMod
    await syncCustomPackages([SAMPLE_PACKAGE_DIR], target);

    const result = await syncMod(source, target);
    assert.deepEqual(result.copied, MOD_FILES);
    const mergedItemsXml = await readFile(path.join(target, "content", "items.xml"), "utf8");
    assert.match(mergedItemsXml, /name="Generated Passive 00"/);
    assert.match(mergedItemsXml, /name="Ember Charm"/);
    const registryLua = await readFile(path.join(target, "custom_items", "registry.lua"), "utf8");
    assert.match(registryLua, /id = "ember_charm"/);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(target, { recursive: true, force: true });
  }
});

function buildValidEffectAnm2(atlasName, clips) {
  const names = Object.keys(clips);
  const animations = names.map((name) => {
    const frames = clips[name]
      .map((cell) => `          <Frame XCrop="${cell * 32}" YCrop="0" Width="32" Height="32" Delay="1" />`)
      .join("\n");
    return (
      `    <Animation Name="${name}" FrameNum="${clips[name].length}" Loop="true">\n` +
      `      <LayerAnimations><LayerAnimation LayerId="0" Visible="true">\n${frames}\n      </LayerAnimation></LayerAnimations>\n` +
      `    </Animation>`
    );
  }).join("\n");
  return (
    `<AnimatedActor>\n` +
    `  <Info Fps="30" />\n` +
    `  <Content><Spritesheets><Spritesheet Path="${atlasName}" Id="0" /></Spritesheets><Layers><Layer Name="Effect" Id="0" SpritesheetId="0" /></Layers></Content>\n` +
    `  <Animations DefaultAnimation="${names[0]}">\n${animations}\n  </Animations>\n` +
    `</AnimatedActor>\n`
  );
}

test("syncCustomPackages installs effect PNG and ANM2 beside each other under resources/gfx/effects/custom/{itemId}/", async (t) => {
  const target = await mkdtemp(path.join(os.tmpdir(), "mod-dst-effects-"));
  const pkgBase = await mkdtemp(path.join(os.tmpdir(), "mod-pkg-effects-"));
  t.after(async () => {
    await rm(target, { recursive: true, force: true });
    await rm(pkgBase, { recursive: true, force: true });
  });

  const pkgDir = path.join(pkgBase, "pulse_orb");
  const sampleIcon = await readFile(path.join(SAMPLE_PACKAGE_DIR, "icon.png"));
  const effectAtlas = await sharp({
    create: { width: 128, height: 32, channels: 4, background: { r: 80, g: 220, b: 190, alpha: 1 } },
  }).png().toBuffer();
  const effectAnm2 = Buffer.from(buildValidEffectAnm2("effect.png", { Play: [0, 1, 2, 3] }), "utf8");

  await writeItemPackage(pkgDir, {
    spec: {
      schemaVersion: 1,
      itemId: "pulse_orb",
      name: "Pulse Orb",
      description: "Emits a shockwave",
      quality: 2,
      itemType: "passive",
      tags: ["effect"],
      hasCustomTears: false,
      callbacksNeeded: ["MC_EVALUATE_CACHE"],
      requiredApis: ["Sprite:Load"],
      gameplaySummary: "Plays an effect burst.",
      testScenario: {
        setup: "Start Save File 2.",
        action: "Give Pulse Orb.",
        expected: "Pulse burst plays.",
      },
      effectAssets: [
        { id: "effect", atlas: "effects/effect.png", anm2: "effects/effect.anm2" },
      ],
    },
    xml: '<passive id="pulse_orb" name="Pulse Orb" description="Emits a shockwave" quality="2" gfx="custom/pulse_orb.png" />\n',
    lua: 'return { id = "pulse_orb", register = function() end }\n',
    iconBuffer: sampleIcon,
    extraFiles: {
      "effects/effect.png": effectAtlas,
      "effects/effect.anm2": effectAnm2,
    },
  });

  const luaOnly = await syncCustomPackages([pkgDir], target, { luaOnly: true });
  assert.deepEqual(luaOnly.copied, ["custom_items/pulse_orb/item.lua"]);
  await assert.rejects(readFile(path.join(target, "resources/gfx/effects/custom/pulse_orb/effect.png")), { code: "ENOENT" });

  const full = await syncCustomPackages([pkgDir], target);
  assert.deepEqual(full.copied, [
    "custom_items/pulse_orb/item.lua",
    "custom_items/pulse_orb/item.xml",
    "custom_items/pulse_orb/spec.json",
    "custom_items/pulse_orb/manifest.json",
    "resources/gfx/items/collectibles/custom/pulse_orb.png",
    "resources/gfx/effects/custom/pulse_orb/effect.anm2",
    "resources/gfx/effects/custom/pulse_orb/effect.png",
  ]);
  assert.deepEqual(await readFile(path.join(target, "resources/gfx/effects/custom/pulse_orb/effect.png")), effectAtlas);
  assert.deepEqual(await readFile(path.join(target, "resources/gfx/effects/custom/pulse_orb/effect.anm2")), effectAnm2);
});

