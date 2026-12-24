import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { LuaFactory } from "wasmoon";
import {
  assertValidItemId,
  assertValidItemSpec,
  buildPackageSyncEntries,
  computeBufferHash,
  computeFileHash,
  computePackageManifest,
  normalizeSafeRelativePath,
  readItemPackage,
  validateSyncEntry,
  writeItemPackage,
} from "./item-package.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SCHEMA_PATH = path.join(REPO_ROOT, "content-contract", "item-spec.schema.json");
const SAMPLE_PACKAGE_DIR = path.join(REPO_ROOT, "content-contract", "samples", "ember-charm");

async function makeTestIconBuffer(rgba = { r: 220, g: 90, b: 30, alpha: 1 }) {
  return sharp({
    create: {
      width: 32,
      height: 32,
      channels: 4,
      background: rgba,
    },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

function makeSampleSpec(overrides = {}) {
  return {
    schemaVersion: 1,
    itemId: "test_charm",
    name: "Test Charm",
    description: "Small spark of strength",
    quality: 2,
    itemType: "passive",
    tags: ["damage", "test"],
    hasCustomTears: false,
    callbacksNeeded: ["MC_EVALUATE_CACHE"],
    requiredApis: ["EntityPlayer:AddCacheFlags", "CacheFlag.CACHE_DAMAGE"],
    cacheFlags: ["damage"],
    gameplaySummary: "Adds +0.5 damage while held.",
    testScenario: {
      setup: "Start Save File 2 as Isaac.",
      action: "Give Test Charm via debug console.",
      expected: "Damage increases by +0.5.",
      continueCheck: "Continue keeps +0.5 damage.",
    },
    ...overrides,
  };
}

test("item-spec.schema.json declares Draft 2020-12 and all Section 5.3 fields", async () => {
  const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);

  const expectedRequired = [
    "schemaVersion",
    "itemId",
    "name",
    "description",
    "quality",
    "itemType",
    "tags",
    "hasCustomTears",
    "callbacksNeeded",
    "requiredApis",
    "gameplaySummary",
    "testScenario",
  ];
  for (const field of expectedRequired) {
    assert.ok(schema.required.includes(field), `missing required field: ${field}`);
    assert.ok(schema.properties[field], `missing property definition: ${field}`);
  }
  assert.equal(schema.properties.schemaVersion.const, 1);
  assert.equal(schema.properties.itemId.pattern, "^[a-z][a-z0-9_-]{1,47}$");
  assert.equal(schema.properties.quality.minimum, 0);
  assert.equal(schema.properties.quality.maximum, 4);
  assert.deepEqual(schema.properties.itemType.enum, ["passive", "active"]);
  assert.ok(schema.properties.maxCharges);
  assert.ok(schema.properties.cacheFlags);
  assert.ok(schema.properties.tearAssets);
  assert.ok(schema.properties.effectAssets);
  assert.equal(schema.properties.effectAssets.maxItems, 3);
});

test("sample ember-charm package reads cleanly, matches manifest hashes, has 32x32 PNG icon, and valid Lua module", async () => {
  const schema = JSON.parse(await readFile(SCHEMA_PATH, "utf8"));
  const pkg = await readItemPackage(SAMPLE_PACKAGE_DIR);

  assert.equal(pkg.manifestMatches, true);
  assert.deepEqual(pkg.mismatchedFiles, []);
  assert.equal(pkg.spec.itemId, "ember_charm");
  assert.equal(pkg.spec.name, "Ember Charm");
  assert.equal(pkg.spec.description, "Warmth beneath the ribs");
  assert.equal(pkg.spec.quality, 2);
  assert.equal(pkg.spec.itemType, "passive");
  assert.equal(pkg.spec.hasCustomTears, false);
  assert.deepEqual(pkg.spec.callbacksNeeded, ["MC_EVALUATE_CACHE"]);

  // Validate against JS contract and schema property set
  assertValidItemSpec(pkg.spec);
  for (const reqField of schema.required) {
    assert.notEqual(pkg.spec[reqField], undefined, `sample spec missing ${reqField}`);
  }
  for (const key of Object.keys(pkg.spec)) {
    assert.ok(Object.hasOwn(schema.properties, key), `unexpected property in sample spec: ${key}`);
  }

  // Verify XML snippet attributes match Isaac convention
  assert.match(pkg.xml, /<passive\b/);
  assert.match(pkg.xml, /id="ember_charm"/);
  assert.match(pkg.xml, /name="Ember Charm"/);
  assert.match(pkg.xml, /quality="2"/);
  assert.match(pkg.xml, /gfx="custom\/ember_charm\.png"/);

  // Verify icon.png is a real 32x32 RGBA PNG
  const meta = await sharp(pkg.iconPath).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 32);
  assert.equal(meta.height, 32);
  assert.equal(meta.channels, 4);

  // Verify manifest file hash matches computeFileHash directly
  const iconEntry = pkg.manifest.files.find((entry) => entry.path === "icon.png");
  assert.ok(iconEntry);
  assert.equal(iconEntry.sha256, await computeFileHash(pkg.iconPath));

  // Verify item.lua executes cleanly and registers +0.5 damage on MC_EVALUATE_CACHE
  const factory = new LuaFactory();
  const lua = await factory.createEngine();
  try {
    const result = await lua.doString(`
      ModCallbacks = { MC_EVALUATE_CACHE = 8 }
      CacheFlag = { CACHE_DAMAGE = 1, CACHE_SPEED = 16 }
      local item = (function()
        ${pkg.lua}
      end)()
      local registered = {}
      local fakeMod = {
        AddCallback = function(_, cbId, fn, param)
          registered[#registered + 1] = { cbId = cbId, fn = fn, param = param }
        end
      }
      item.register(fakeMod, 777)
      local player = {
        Damage = 3.5,
        HasCollectible = function(_, id) return id == 777 end
      }
      registered[1].fn(fakeMod, player, CacheFlag.CACHE_DAMAGE)
      registered[1].fn(fakeMod, player, CacheFlag.CACHE_SPEED)
      return { id = item.id, count = #registered, cbId = registered[1].cbId, damage = player.Damage }
    `);
    assert.equal(result.id, "ember_charm");
    assert.equal(result.count, 1);
    assert.equal(result.cbId, 8);
    assert.equal(result.damage, 4.0);
  } finally {
    lua.global.close();
  }
});

test("writeItemPackage and readItemPackage round-trip deterministically and detect tampering", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "item-pkg-"));
  try {
    const pkgDir = path.join(tmpDir, "test_charm");
    const iconBuffer = await makeTestIconBuffer();
    const tearBuffer = await makeTestIconBuffer({ r: 255, g: 180, b: 40, alpha: 1 });
    const spec = makeSampleSpec({
      hasCustomTears: true,
      callbacksNeeded: ["MC_EVALUATE_CACHE", "MC_POST_FIRE_TEAR"],
      tearAssets: {
        atlas: "tear.png",
        anm2: "tear.anm2",
      },
    });
    const xml = '<passive id="test_charm" name="Test Charm" description="Small spark of strength" quality="2" cache="damage" gfx="custom/test_charm.png" />\n';
    const lua = 'return { id = "test_charm", register = function() end }\n';
    const tearAnm2 = "<AnimatedActor />\n";

    const firstWrite = await writeItemPackage(pkgDir, {
      spec,
      xml,
      lua,
      iconBuffer,
      extraFiles: {
        "tear.png": tearBuffer,
        "tear.anm2": tearAnm2,
      },
    });

    const read1 = await readItemPackage(pkgDir);
    assert.equal(read1.manifestMatches, true);
    assert.deepEqual(read1.mismatchedFiles, []);
    assert.equal(read1.manifest.packageHash, firstWrite.manifest.packageHash);
    assert.deepEqual(
      read1.manifest.files.map((entry) => entry.path),
      ["icon.png", "item.lua", "item.xml", "spec.json", "tear.anm2", "tear.png"],
    );
    assert.equal(read1.tearAssets.length, 2);

    // Deterministic re-write produces identical manifest & packageHash
    const secondWrite = await writeItemPackage(pkgDir, {
      spec,
      xml,
      lua,
      iconBuffer,
      extraFiles: {
        "tear.anm2": tearAnm2,
        "tear.png": tearBuffer,
      },
    });
    assert.equal(secondWrite.manifest.packageHash, firstWrite.manifest.packageHash);
    assert.deepEqual(secondWrite.manifest, firstWrite.manifest);

    // Stray undeclared files in packageDir are ignored by manifest and sync entries
    await writeFile(path.join(pkgDir, "notes.txt"), "do not hash or sync", "utf8");
    const manifestWithStray = await computePackageManifest(pkgDir);
    assert.equal(manifestWithStray.packageHash, firstWrite.manifest.packageHash);

    const syncEntries = await buildPackageSyncEntries(pkgDir);
    assert.deepEqual(
      syncEntries.map((entry) => ({ targetRelative: entry.targetRelative, kind: entry.kind })),
      [
        { targetRelative: "custom_items/test_charm/item.lua", kind: "lua" },
        { targetRelative: "custom_items/test_charm/item.xml", kind: "xml" },
        { targetRelative: "custom_items/test_charm/spec.json", kind: "xml" },
        { targetRelative: "custom_items/test_charm/manifest.json", kind: "xml" },
        { targetRelative: "resources/gfx/items/collectibles/custom/test_charm.png", kind: "art" },
        { targetRelative: "resources/gfx/tears/custom/test_charm/tear.anm2", kind: "art" },
        { targetRelative: "resources/gfx/tears/custom/test_charm/tear.png", kind: "art" },
      ],
    );

    // Tampering with item.lua causes manifestMatches: false and identifies item.lua
    await writeFile(path.join(pkgDir, "item.lua"), `${lua}-- tampered\n`, "utf8");
    const tampered = await readItemPackage(pkgDir);
    assert.equal(tampered.manifestMatches, false);
    assert.deepEqual(tampered.mismatchedFiles, ["item.lua"]);
    assert.notEqual(tampered.computedManifest.packageHash, tampered.manifest.packageHash);

    // Missing manifest.json causes manifestMatches: false
    await unlink(path.join(pkgDir, "manifest.json"));
    const noManifest = await readItemPackage(pkgDir);
    assert.equal(noManifest.manifest, null);
    assert.equal(noManifest.manifestMatches, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("spec validation enforces UTF-8 byte limits and conditional callbacks", () => {
  // 22 three-byte UTF-8 chars = 22 JS chars (<= 64), but 66 UTF-8 bytes (> 64)
  const multibyteOverLimit = "🔥".repeat(17); // 17 * 4 = 68 UTF-8 bytes
  assert.throws(
    () => assertValidItemSpec(makeSampleSpec({ name: multibyteOverLimit })),
    /exceeds 64 UTF-8 bytes/,
  );
  assert.throws(
    () => assertValidItemSpec(makeSampleSpec({ description: multibyteOverLimit })),
    /exceeds 64 UTF-8 bytes/,
  );

  // Active item must declare MC_USE_ITEM
  assert.throws(
    () => assertValidItemSpec(makeSampleSpec({ itemType: "active", callbacksNeeded: ["MC_EVALUATE_CACHE"] })),
    /MC_USE_ITEM/,
  );
  assert.doesNotThrow(() =>
    assertValidItemSpec(makeSampleSpec({
      itemType: "active",
      maxCharges: 6,
      callbacksNeeded: ["MC_USE_ITEM"],
    })),
  );

  // Custom tears must declare MC_POST_FIRE_TEAR
  assert.throws(
    () => assertValidItemSpec(makeSampleSpec({ hasCustomTears: true, callbacksNeeded: ["MC_EVALUATE_CACHE"] })),
    /MC_POST_FIRE_TEAR/,
  );
});

test("path traversal and unsafe itemId / sync targets are strictly rejected", async () => {
  for (const badId of [
    "",
    "../escape",
    "a/b",
    "a\\b",
    "C:bad",
    "UpperCase",
    "1starts_digit",
    "a",
    "bad.dot",
    "bad space",
  ]) {
    assert.throws(() => assertValidItemId(badId), /Invalid itemId/);
  }

  for (const badPath of [
    "",
    "../secret.lua",
    "custom/../secret.lua",
    "/etc/passwd",
    "\\windows\\system32",
    "custom\\item.lua",
    "C:/evil.lua",
    "C:evil.lua",
    "foo/./bar.lua",
    "foo//bar.lua",
    "bad\0null.lua",
  ]) {
    assert.throws(() => normalizeSafeRelativePath(badPath), /INVALID_PATH|relative|backslash|null|segment|normalized/i);
    assert.throws(
      () => validateSyncEntry({ sourcePath: "C:/tmp/a.lua", targetRelative: badPath, kind: "lua" }),
      /INVALID_PATH|relative|backslash|null|segment|normalized/i,
    );
  }

  // Save files must never be sync targets
  assert.throws(
    () => validateSyncEntry({ sourcePath: "C:/tmp/a.dat", targetRelative: "save1.dat", kind: "xml" }),
    /save files/i,
  );

  // Package with tampered spec.json containing traversal itemId is rejected by buildPackageSyncEntries
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "item-traversal-"));
  try {
    await writeFile(
      path.join(tmpDir, "spec.json"),
      JSON.stringify({ ...makeSampleSpec(), itemId: "../../outside" }),
      "utf8",
    );
    await assert.rejects(() => buildPackageSyncEntries(tmpDir), /Invalid itemId/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // Tear asset traversal in spec.json is rejected
  const tmpTearDir = await mkdtemp(path.join(os.tmpdir(), "item-tear-traversal-"));
  try {
    await writeFile(
      path.join(tmpTearDir, "spec.json"),
      JSON.stringify({
        ...makeSampleSpec(),
        hasCustomTears: true,
        callbacksNeeded: ["MC_EVALUATE_CACHE", "MC_POST_FIRE_TEAR"],
        tearAssets: { atlas: "../outside.png" },
      }),
      "utf8",
    );
    await assert.rejects(() => buildPackageSyncEntries(tmpTearDir), /invalid path segment/i);
  } finally {
    await rm(tmpTearDir, { recursive: true, force: true });
  }

  // computeBufferHash sanity check
  assert.equal(computeBufferHash(Buffer.from("abc", "utf8")), computeBufferHash("abc"));
});

function buildValidEffectAnm2(atlasName, clips) {
  const names = Object.keys(clips);
  const animations = names.map((name) => {
    const frames = clips[name]
      .map((cell) => `          <Frame XPosition="0" YPosition="0" XPivot="16" YPivot="16" XCrop="${cell * 32}" YCrop="0" Width="32" Height="32" XScale="100" YScale="100" Delay="1" />`)
      .join("\n");
    return (
      `    <Animation Name="${name}" FrameNum="${clips[name].length}" Loop="true">\n` +
      `      <RootAnimation><Frame XPosition="0" YPosition="0" XScale="100" YScale="100" Delay="${clips[name].length}" /></RootAnimation>\n` +
      `      <LayerAnimations>\n` +
      `        <LayerAnimation LayerId="0" Visible="true">\n` +
      `${frames}\n` +
      `        </LayerAnimation>\n` +
      `      </LayerAnimations>\n` +
      `      <NullAnimations />\n` +
      `      <Triggers />\n` +
      `    </Animation>`
    );
  }).join("\n");
  return (
    `<AnimatedActor>\n` +
    `  <Info Fps="30" />\n` +
    `  <Content>\n` +
    `    <Spritesheets><Spritesheet Path="${atlasName}" Id="0" /></Spritesheets>\n` +
    `    <Layers><Layer Name="Effect" Id="0" SpritesheetId="0" /></Layers>\n` +
    `    <Nulls />\n` +
    `    <Events />\n` +
    `  </Content>\n` +
    `  <Animations DefaultAnimation="${names[0]}">\n` +
    `${animations}\n` +
    `  </Animations>\n` +
    `</AnimatedActor>\n`
  );
}

test("effectAssets round-trip with buffer extraFiles, coexist with tears, and map to effects gfx root", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "item-pkg-effect-"));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const pkgDir = path.join(tmpDir, "spark_trap");
  const iconBuffer = await makeTestIconBuffer();
  const tearBuffer = await makeTestIconBuffer({ r: 100, g: 200, b: 255, alpha: 1 });
  const tearAnm2 = "<AnimatedActor />\n";
  const placedAtlas = await sharp({
    create: { width: 64, height: 32, channels: 4, background: { r: 240, g: 140, b: 20, alpha: 1 } },
  }).png().toBuffer();
  const effectAtlas = await sharp({
    create: { width: 128, height: 32, channels: 4, background: { r: 255, g: 60, b: 80, alpha: 1 } },
  }).png().toBuffer();
  const placedAnm2 = Buffer.from(buildValidEffectAnm2("placed_object.png", { Idle: [0], Arm: [1] }), "utf8");
  const effectAnm2 = Buffer.from(buildValidEffectAnm2("effect.png", { Play: [0, 1, 2, 3] }), "utf8");

  const spec = makeSampleSpec({
    itemId: "spark_trap",
    name: "Spark Trap",
    hasCustomTears: true,
    callbacksNeeded: ["MC_EVALUATE_CACHE", "MC_POST_FIRE_TEAR"],
    tearAssets: { atlas: "tear.png", anm2: "tear.anm2" },
    effectAssets: [
      { id: "placed_object", atlas: "effects/placed_object.png", anm2: "effects/placed_object.anm2" },
      { id: "effect", atlas: "effects/effect.png", anm2: "effects/effect.anm2" },
    ],
  });

  await writeItemPackage(pkgDir, {
    spec,
    xml: '<passive id="spark_trap" name="Spark Trap" description="Small spark of strength" quality="2" cache="damage" gfx="custom/spark_trap.png" />\n',
    lua: 'return { id = "spark_trap", register = function() end }\n',
    iconBuffer,
    extraFiles: {
      "tear.png": tearBuffer,
      "tear.anm2": tearAnm2,
      "effects/placed_object.png": placedAtlas,
      "effects/placed_object.anm2": placedAnm2,
      "effects/effect.png": effectAtlas,
      "effects/effect.anm2": effectAnm2,
    },
  });

  const pkg = await readItemPackage(pkgDir);
  assert.equal(pkg.manifestMatches, true);
  assert.deepEqual(pkg.tearAssets.map((entry) => entry.path), ["tear.anm2", "tear.png"]);
  assert.deepEqual(
    pkg.effectAssets.map((entry) => entry.path),
    [
      "effects/effect.anm2",
      "effects/effect.png",
      "effects/placed_object.anm2",
      "effects/placed_object.png",
    ],
  );

  const syncEntries = await buildPackageSyncEntries(pkgDir);
  assert.deepEqual(
    syncEntries.map((entry) => ({ targetRelative: entry.targetRelative, kind: entry.kind })),
    [
      { targetRelative: "custom_items/spark_trap/item.lua", kind: "lua" },
      { targetRelative: "custom_items/spark_trap/item.xml", kind: "xml" },
      { targetRelative: "custom_items/spark_trap/spec.json", kind: "xml" },
      { targetRelative: "custom_items/spark_trap/manifest.json", kind: "xml" },
      { targetRelative: "resources/gfx/items/collectibles/custom/spark_trap.png", kind: "art" },
      { targetRelative: "resources/gfx/effects/custom/spark_trap/effect.anm2", kind: "art" },
      { targetRelative: "resources/gfx/effects/custom/spark_trap/effect.png", kind: "art" },
      { targetRelative: "resources/gfx/effects/custom/spark_trap/placed_object.anm2", kind: "art" },
      { targetRelative: "resources/gfx/effects/custom/spark_trap/placed_object.png", kind: "art" },
      { targetRelative: "resources/gfx/tears/custom/spark_trap/tear.anm2", kind: "art" },
      { targetRelative: "resources/gfx/tears/custom/spark_trap/tear.png", kind: "art" },
    ],
  );

  assert.throws(
    () => assertValidItemSpec(makeSampleSpec({
      effectAssets: [{ id: "unknown_class", atlas: "effects/unknown_class.png", anm2: "effects/unknown_class.anm2" }],
    })),
    /Invalid spec\.effectAssets entry/,
  );
  assert.throws(
    () => assertValidItemSpec(makeSampleSpec({
      effectAssets: [{ id: "effect", atlas: "effects/wrong.png", anm2: "effects/effect.anm2" }],
    })),
    /Invalid spec\.effectAssets entry/,
  );
  assert.throws(
    () => assertValidItemSpec(makeSampleSpec({
      effectAssets: [
        { id: "projectile", atlas: "effects/projectile.png", anm2: "effects/projectile.anm2" },
        { id: "projectile", atlas: "effects/projectile.png", anm2: "effects/projectile.anm2" },
      ],
    })),
    /Duplicate asset paths/,
  );
  await assert.rejects(
    () => writeItemPackage(path.join(tmpDir, "undeclared"), {
      spec: makeSampleSpec(),
      xml: '<passive id="test_charm" name="Test Charm" description="Small spark of strength" quality="2" gfx="custom/test_charm.png" />\n',
      lua: 'return { id = "test_charm", register = function() end }\n',
      iconBuffer,
      extraFiles: { "effects/effect.png": effectAtlas },
    }),
    /Undeclared extra file/,
  );
});
