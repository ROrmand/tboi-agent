import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { writeItemPackage } from "./item-package.mjs";
import {
  checkForbiddenLuaPatterns,
  formatTruncatedErrors,
  LUA_VALIDATOR_VERSION,
  validateItemPackage,
  validateItemXml,
  validateLuaSyntax,
  validatePackageImages,
} from "./item-validate.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SAMPLE_PACKAGE_DIR = path.join(REPO_ROOT, "content-contract", "samples", "ember-charm");

async function makePngBuffer(width, height, rgba = { r: 220, g: 100, b: 40, alpha: 1 }) {
  return sharp({
    create: { width, height, channels: 4, background: rgba },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
}

function makeValidTearAnm2({
  defaultAnimation = "RegularTear6",
  count = 13,
} = {}) {
  const animations = Array.from(
    { length: count },
    (_, i) => `    <Animation Name="RegularTear${i + 1}" FrameNum="15" Loop="true" />`,
  ).join("\n");
  return (
    `<AnimatedActor>\n` +
    `  <Info Fps="30" />\n` +
    `  <Content><Spritesheets><Spritesheet Path="tear.png" Id="0" /></Spritesheets></Content>\n` +
    `  <Animations DefaultAnimation="${defaultAnimation}">\n` +
    `${animations}\n` +
    `  </Animations>\n` +
    `</AnimatedActor>\n`
  );
}

function makeValidSpec(overrides = {}) {
  return {
    schemaVersion: 1,
    itemId: "solar_ring",
    name: "Solar Ring",
    description: "Radiates warm light",
    quality: 3,
    itemType: "passive",
    tags: ["damage", "light"],
    hasCustomTears: false,
    callbacksNeeded: ["MC_EVALUATE_CACHE"],
    requiredApis: ["CacheFlag.CACHE_DAMAGE"],
    gameplaySummary: "Grants a mild damage boost in combat.",
    testScenario: {
      setup: "Start Save File 2 as Isaac.",
      action: "Give Solar Ring via debug console.",
      expected: "Damage increases cleanly.",
    },
    ...overrides,
  };
}

test("valid sample package ember-charm passes all offline checks with zero errors", async () => {
  const report = await validateItemPackage(SAMPLE_PACKAGE_DIR);

  assert.equal(report.valid, true);
  assert.equal(report.itemId, "ember_charm");
  assert.equal(report.luaValidator.luaVersion, LUA_VALIDATOR_VERSION);
  assert.equal(report.luaValidator.luaVersion, "Lua 5.4 (wasmoon)");
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.warnings, []);
  assert.equal(report.truncatedSummary, "No validation errors.");
  assert.ok(Date.parse(report.validatedAt) > 0);

  const checkIds = report.checks.map((c) => c.id);
  for (const requiredCheck of [
    "required-files",
    "spec",
    "manifest",
    "xml",
    "lua-syntax",
    "lua-safety",
    "images",
  ]) {
    assert.ok(checkIds.includes(requiredCheck), `missing check ${requiredCheck}`);
    const check = report.checks.find((c) => c.id === requiredCheck);
    assert.equal(check.status, "pass", `expected check ${requiredCheck} to pass: ${check.message}`);
  }
});

test("validateLuaSyntax compiles without executing untrusted Lua and reports line numbers on syntax errors", async () => {
  // Compile-only verification: top-level infinite loop & error() must NOT run!
  const nonExecutedLoop = await validateLuaSyntax("while true do end\nerror('must never execute')\n");
  assert.equal(nonExecutedLoop.valid, true);
  assert.equal(nonExecutedLoop.luaVersion, "Lua 5.4 (wasmoon)");
  assert.deepEqual(nonExecutedLoop.errors, []);

  // Syntax error on line 3
  const broken = await validateLuaSyntax([
    "local x = 1",
    "local function broken(a, b)",
    "  if a == then",
    "    return b",
    "  end",
    "end",
  ].join("\n"));

  assert.equal(broken.valid, false);
  assert.equal(broken.luaVersion, "Lua 5.4 (wasmoon)");
  assert.equal(broken.errors.length, 1);
  assert.equal(broken.errors[0].code, "LUA_SYNTAX_ERROR");
  assert.equal(broken.errors[0].line, 3);
  assert.match(broken.errors[0].message, /then|unexpected/i);

  // Empty source rejected
  const empty = await validateLuaSyntax("   \n\t ");
  assert.equal(empty.valid, false);
  assert.equal(empty.errors[0].code, "LUA_EMPTY");
});

test("checkForbiddenLuaPatterns catches all unsafe APIs with exact rule IDs and line numbers while ignoring comments", () => {
  const source = [
    "-- Safe comment mentioning os.execute and io.popen should be ignored",
    "--[[ Block comment with dofile('x') and package.loadlib('y') ]]",
    'local a = os.execute("echo hi")',
    'local b = os.remove("file")',
    'local c = os.rename("a", "b")',
    'local d = io.popen("dir")',
    'local e = io.open("secret.txt")',
    'dofile("evil.lua")',
    'loadfile("evil.lua")',
    'package.loadlib("evil.dll", "init")',
    'local f = ffi.cdef("int x;")',
    "debug.sethook(function() end, 'l')",
    "debug.setmetatable({}, {})",
    "local r = debug.getregistry()",
  ].join("\n");

  const issues = checkForbiddenLuaPatterns(source);
  const expected = [
    ["forbidden-os-execute", 3],
    ["forbidden-os-remove", 4],
    ["forbidden-os-rename", 5],
    ["forbidden-io-popen", 6],
    ["forbidden-io-open", 7],
    ["forbidden-dofile", 8],
    ["forbidden-loadfile", 9],
    ["forbidden-package-loadlib", 10],
    ["forbidden-ffi", 11],
    ["forbidden-debug-sethook", 12],
    ["forbidden-debug-setmetatable", 13],
    ["forbidden-debug-getregistry", 14],
  ];

  assert.equal(issues.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    const [ruleId, line] = expected[i];
    assert.equal(issues[i].ruleId, ruleId);
    assert.equal(issues[i].code, ruleId);
    assert.equal(issues[i].line, line);
  }
});

test("validateItemXml enforces well-formedness, identity matching, 64-byte limits, and active maxcharges", () => {
  const passiveSpec = makeValidSpec();

  // Valid passive XML
  const ok = validateItemXml(
    '<passive id="solar_ring" name="Solar Ring" description="Radiates warm light" quality="3" gfx="custom/solar_ring.png" />',
    passiveSpec,
  );
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.errors, []);

  // Wrong tag (<active> for passive), mismatched name, quality, gfx, and >64 UTF-8 byte description
  const longDesc = "🔥".repeat(17); // 68 UTF-8 bytes
  const mismatched = validateItemXml(
    `<active id="wrong_id" name="Other Name" description="${longDesc}" quality="1" gfx="wrong.png" />`,
    passiveSpec,
  );
  assert.equal(mismatched.valid, false);
  const codes = new Set(mismatched.errors.map((e) => e.code));
  assert.ok(codes.has("XML_ITEM_TYPE_MISMATCH"));
  assert.ok(codes.has("XML_ID_MISMATCH"));
  assert.ok(codes.has("XML_NAME_MISMATCH"));
  assert.ok(codes.has("XML_DESCRIPTION_MISMATCH"));
  assert.ok(codes.has("XML_TEXT_TOO_LONG"));
  assert.ok(codes.has("XML_QUALITY_MISMATCH"));
  assert.ok(codes.has("XML_GFX_MISMATCH"));

  // Active item missing maxcharges
  const activeSpec = makeValidSpec({
    itemId: "wall_breaker",
    name: "Wall Breaker",
    description: "Cracks a stone wall",
    itemType: "active",
    maxCharges: 6,
    callbacksNeeded: ["MC_USE_ITEM"],
  });
  const missingCharges = validateItemXml(
    '<active id="wall_breaker" name="Wall Breaker" description="Cracks a stone wall" quality="3" gfx="custom/wall_breaker.png" />',
    activeSpec,
  );
  assert.equal(missingCharges.valid, false);
  assert.ok(missingCharges.errors.some((e) => e.code === "XML_INVALID_MAXCHARGES"));

  // Active item with valid maxcharges passes
  const validActive = validateItemXml(
    '<active id="wall_breaker" name="Wall Breaker" description="Cracks a stone wall" quality="3" maxcharges="6" gfx="custom/wall_breaker.png" />',
    activeSpec,
  );
  assert.equal(validActive.valid, true);

  // Malformed XML cases
  for (const badXml of [
    '<passive name="Unclosed" quality="2"',
    '<passive name="Mismatch" quality="2"></active>',
    '<passive name="Dup" name="Dup2" description="x" quality="2" gfx="custom/solar_ring.png" />',
    '<passive name=unquoted description="x" quality="2" gfx="custom/solar_ring.png" />',
  ]) {
    const res = validateItemXml(badXml, passiveSpec);
    assert.equal(res.valid, false, `expected malformed XML to fail: ${badXml}`);
    assert.ok(res.errors.some((e) => e.code === "XML_MALFORMED"));
  }
});

test("validateItemPackage catches missing files, tampered manifest, corrupt PNG, wrong icon size, and tear asset issues", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "item-validate-"));
  try {
    // 1. Missing required files
    const emptyDir = path.join(tmpRoot, "empty");
    await writeFile(path.join(tmpRoot, "placeholder.txt"), "x");
    const missingReport = await validateItemPackage(emptyDir);
    assert.equal(missingReport.valid, false);
    assert.equal(
      missingReport.errors.filter((e) => e.code === "MISSING_REQUIRED_FILE").length,
      4,
    );

    // 2. Wrong icon dimensions (16x16 instead of 32x32)
    const badIconDir = path.join(tmpRoot, "bad-icon");
    const smallIcon = await makePngBuffer(16, 16);
    await writeItemPackage(badIconDir, {
      spec: makeValidSpec(),
      xml: '<passive id="solar_ring" name="Solar Ring" description="Radiates warm light" quality="3" gfx="custom/solar_ring.png" />\n',
      lua: 'return { id = "solar_ring", register = function() end }\n',
      iconBuffer: smallIcon,
    });
    const smallIconReport = await validateItemPackage(badIconDir);
    assert.equal(smallIconReport.valid, false);
    assert.ok(smallIconReport.errors.some((e) => e.code === "ICON_INVALID_DIMENSIONS"));

    // 3. Corrupt PNG icon + tampered manifest detection
    await writeFile(path.join(badIconDir, "icon.png"), Buffer.from("not-a-valid-png-stream"));
    const corruptReport = await validateItemPackage(badIconDir);
    assert.equal(corruptReport.valid, false);
    assert.ok(corruptReport.errors.some((e) => e.code === "ICON_CORRUPT"));
    assert.ok(corruptReport.errors.some((e) => e.code === "MANIFEST_HASH_MISMATCH"));

    // 4. hasCustomTears=true with missing tear assets fails
    const missingTearsDir = path.join(tmpRoot, "missing-tears");
    const okIcon = await makePngBuffer(32, 32);
    const tearSpec = makeValidSpec({
      itemId: "frost_tear",
      name: "Frost Tear",
      description: "Chilling shots",
      hasCustomTears: true,
      callbacksNeeded: ["MC_POST_FIRE_TEAR"],
    });
    await writeItemPackage(missingTearsDir, {
      spec: tearSpec,
      xml: '<passive id="frost_tear" name="Frost Tear" description="Chilling shots" quality="3" gfx="custom/frost_tear.png" />\n',
      lua: 'return { id = "frost_tear", register = function() end }\n',
      iconBuffer: okIcon,
    });
    const missingTearsReport = await validateItemPackage(missingTearsDir);
    assert.equal(missingTearsReport.valid, false);
    assert.ok(missingTearsReport.errors.some((e) => e.code === "TEAR_ATLAS_MISSING"));
    assert.ok(missingTearsReport.errors.some((e) => e.code === "TEAR_ANM2_MISSING"));

    // 5. Invalid tear.png dimensions (128x32) and incomplete tear.anm2 (only 5 animations, wrong default)
    const badTearsDir = path.join(tmpRoot, "bad-tears");
    await writeItemPackage(badTearsDir, {
      spec: {
        ...tearSpec,
        tearAssets: { atlas: "tear.png", anm2: "tear.anm2" },
      },
      xml: '<passive id="frost_tear" name="Frost Tear" description="Chilling shots" quality="3" gfx="custom/frost_tear.png" />\n',
      lua: 'return { id = "frost_tear", register = function() end }\n',
      iconBuffer: okIcon,
      extraFiles: {
        "tear.png": await makePngBuffer(128, 32),
        "tear.anm2": makeValidTearAnm2({ defaultAnimation: "RegularTear1", count: 5 }),
      },
    });
    const badTearsImages = await validatePackageImages(badTearsDir, {
      ...tearSpec,
      tearAssets: { atlas: "tear.png", anm2: "tear.anm2" },
    });
    assert.equal(badTearsImages.valid, false);
    assert.ok(badTearsImages.errors.some((e) => e.code === "TEAR_ATLAS_INVALID_DIMENSIONS"));
    assert.ok(badTearsImages.errors.some((e) => e.code === "TEAR_ANM2_DEFAULT_ANIMATION"));
    assert.ok(badTearsImages.errors.some((e) => e.code === "TEAR_ANM2_MISSING_ANIMATIONS"));

    // 6. Valid custom-tear package (32x32 icon, 256x64 tear.png, full RegularTear1-13 + DefaultAnimation RegularTear6) passes!
    const validTearsDir = path.join(tmpRoot, "valid-tears");
    await writeItemPackage(validTearsDir, {
      spec: {
        ...tearSpec,
        tearAssets: { atlas: "tear.png", anm2: "tear.anm2" },
      },
      xml: '<passive id="frost_tear" name="Frost Tear" description="Chilling shots" quality="3" gfx="custom/frost_tear.png" />\n',
      lua: 'return { id = "frost_tear", register = function() end }\n',
      iconBuffer: okIcon,
      extraFiles: {
        "tear.png": await makePngBuffer(256, 64),
        "tear.anm2": makeValidTearAnm2(),
      },
    });
    const validTearsReport = await validateItemPackage(validTearsDir);
    assert.equal(validTearsReport.valid, true);
    assert.deepEqual(validTearsReport.errors, []);

    // Removing manifest.json produces a warning rather than an error
    await unlink(path.join(validTearsDir, "manifest.json"));
    const noManifestReport = await validateItemPackage(validTearsDir);
    assert.equal(noManifestReport.valid, true);
    assert.ok(noManifestReport.warnings.some((w) => w.code === "MANIFEST_MISSING"));
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("formatTruncatedErrors enforces maxIssues and maxChars deterministically with explicit truncation marker", () => {
  const manyErrors = Array.from({ length: 20 }, (_, i) => ({
    check: "lua-safety",
    code: `RULE_${i + 1}`,
    message: `Long diagnostic message number ${i + 1} describing an invalid package condition in detail.`,
    line: i + 1,
  }));
  const report = { valid: false, errors: manyErrors };

  // Issue-count truncation
  const byIssues = formatTruncatedErrors(report, { maxChars: 5000, maxIssues: 3 });
  assert.match(byIssues, /Validation failed \(20 errors\):/);
  assert.match(byIssues, /RULE_1/);
  assert.match(byIssues, /RULE_3/);
  assert.doesNotMatch(byIssues, /RULE_4/);
  assert.match(byIssues, /\.\.\. \[truncated: 17 more issues omitted\]/);

  // Character-budget truncation
  const byChars = formatTruncatedErrors(report, { maxChars: 140, maxIssues: 20 });
  assert.ok(byChars.length <= 140, `expected <= 140 chars, got ${byChars.length}`);
  assert.match(byChars, /\.\.\. \[truncated\]$/);

  // Deterministic across repeated calls
  assert.equal(
    formatTruncatedErrors(report, { maxChars: 140, maxIssues: 20 }),
    byChars,
  );

  // Valid report
  assert.equal(formatTruncatedErrors({ valid: true, errors: [] }), "No validation errors.");
});

function makeValidEffectAnm2(atlasName, clips, { columns = Infinity, delay = 1, loop = true, defaultName } = {}) {
  const names = Object.keys(clips);
  const animations = names.map((name) => {
    const duration = clips[name].length * delay;
    const frames = clips[name]
      .map((cell) => `          <Frame XPosition="0" YPosition="0" XPivot="16" YPivot="16" XCrop="${cell % columns * 32}" YCrop="${Math.floor(cell / columns) * 32}" Width="32" Height="32" XScale="100" YScale="100" Delay="${delay}" />`)
      .join("\n");
    return (
      `    <Animation Name="${name}" FrameNum="${duration}" Loop="${loop}">\n` +
      `      <RootAnimation><Frame XPosition="0" YPosition="0" XScale="100" YScale="100" Delay="${duration}" /></RootAnimation>\n` +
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
    `  <Animations DefaultAnimation="${defaultName ?? names[0]}">\n` +
    `${animations}\n` +
    `  </Animations>\n` +
    `</AnimatedActor>\n`
  );
}

test("validateItemPackage validates effectAssets classes, clips, bounds, and tear coexistence", async (t) => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "item-validate-effects-"));
  t.after(() => rm(tmpRoot, { recursive: true, force: true }));

  const iconBuffer = await makePngBuffer(32, 32);
  const validDir = path.join(tmpRoot, "valid-effects-and-tears");
  const validSpec = makeValidSpec({
    itemId: "arc_mine",
    name: "Arc Mine",
    hasCustomTears: true,
    callbacksNeeded: ["MC_EVALUATE_CACHE", "MC_POST_FIRE_TEAR"],
    tearAssets: { atlas: "tear.png", anm2: "tear.anm2" },
    effectAssets: [
      { id: "projectile", atlas: "effects/projectile.png", anm2: "effects/projectile.anm2" },
      { id: "placed_object", atlas: "effects/placed_object.png", anm2: "effects/placed_object.anm2" },
      { id: "effect", atlas: "effects/effect.png", anm2: "effects/effect.anm2" },
    ],
  });
  await writeItemPackage(validDir, {
    spec: validSpec,
    xml: '<passive id="arc_mine" name="Arc Mine" description="Radiates warm light" quality="3" gfx="custom/arc_mine.png" />\n',
    lua: 'return { id = "arc_mine", register = function() end }\n',
    iconBuffer,
    extraFiles: {
      "tear.png": await makePngBuffer(256, 64),
      "tear.anm2": makeValidTearAnm2(),
      "effects/projectile.png": await makePngBuffer(32, 32),
      "effects/projectile.anm2": Buffer.from(makeValidEffectAnm2("projectile.png", { Idle: [0] }), "utf8"),
      "effects/placed_object.png": await makePngBuffer(64, 32),
      "effects/placed_object.anm2": Buffer.from(makeValidEffectAnm2("placed_object.png", { Idle: [0], Arm: [1] }), "utf8"),
      "effects/effect.png": await makePngBuffer(128, 32),
      "effects/effect.anm2": Buffer.from(makeValidEffectAnm2("effect.png", { Play: [0, 1, 2, 3] }), "utf8"),
    },
  });

  const validReport = await validateItemPackage(validDir);
  assert.equal(validReport.valid, true, validReport.truncatedSummary);
  assert.deepEqual(validReport.errors, []);

  // Wrong atlas dimensions (64x32 for 4-frame effect)
  const badAtlasDir = path.join(tmpRoot, "bad-atlas");
  await writeItemPackage(badAtlasDir, {
    spec: makeValidSpec({
      itemId: "bad_atlas",
      name: "Bad Atlas",
      effectAssets: [{ id: "effect", atlas: "effects/effect.png", anm2: "effects/effect.anm2" }],
    }),
    xml: '<passive id="bad_atlas" name="Bad Atlas" description="Radiates warm light" quality="3" gfx="custom/bad_atlas.png" />\n',
    lua: 'return { id = "bad_atlas", register = function() end }\n',
    iconBuffer,
    extraFiles: {
      "effects/effect.png": await makePngBuffer(64, 32),
      "effects/effect.anm2": makeValidEffectAnm2("effect.png", { Play: [0, 1, 2, 3] }),
    },
  });
  const badAtlasReport = await validateItemPackage(badAtlasDir);
  assert.equal(badAtlasReport.valid, false);
  assert.ok(badAtlasReport.errors.some((e) => e.code === "EFFECT_ATLAS_INVALID_DIMENSIONS"));

  // Out-of-bounds crop in ANM2
  const badCropDir = path.join(tmpRoot, "bad-crop");
  await writeItemPackage(badCropDir, {
    spec: makeValidSpec({
      itemId: "bad_crop",
      name: "Bad Crop",
      effectAssets: [{ id: "placed_object", atlas: "effects/placed_object.png", anm2: "effects/placed_object.anm2" }],
    }),
    xml: '<passive id="bad_crop" name="Bad Crop" description="Radiates warm light" quality="3" gfx="custom/bad_crop.png" />\n',
    lua: 'return { id = "bad_crop", register = function() end }\n',
    iconBuffer,
    extraFiles: {
      "effects/placed_object.png": await makePngBuffer(64, 32),
      "effects/placed_object.anm2": makeValidEffectAnm2("placed_object.png", { Idle: [0], Arm: [2] }),
    },
  });
  const badCropReport = await validateItemPackage(badCropDir);
  assert.equal(badCropReport.valid, false);
  assert.ok(badCropReport.errors.some((e) => e.code === "EFFECT_ANM2_INVALID_CROP"));

  // Wrong spritesheet path (effects/projectile.png instead of adjacent projectile.png) and wrong clip name
  const badSheetDir = path.join(tmpRoot, "bad-sheet");
  await writeItemPackage(badSheetDir, {
    spec: makeValidSpec({
      itemId: "bad_sheet",
      name: "Bad Sheet",
      effectAssets: [{ id: "projectile", atlas: "effects/projectile.png", anm2: "effects/projectile.anm2" }],
    }),
    xml: '<passive id="bad_sheet" name="Bad Sheet" description="Radiates warm light" quality="3" gfx="custom/bad_sheet.png" />\n',
    lua: 'return { id = "bad_sheet", register = function() end }\n',
    iconBuffer,
    extraFiles: {
      "effects/projectile.png": await makePngBuffer(32, 32),
      "effects/projectile.anm2": makeValidEffectAnm2("effects/projectile.png", { Idle: [0] }),
    },
  });
  const badSheetReport = await validateItemPackage(badSheetDir);
  assert.equal(badSheetReport.valid, false);
  assert.ok(badSheetReport.errors.some((e) => e.code === "EFFECT_ANM2_INVALID_SHEET"));

  const badClipDir = path.join(tmpRoot, "bad-clip");
  await writeItemPackage(badClipDir, {
    spec: makeValidSpec({
      itemId: "bad_clip",
      name: "Bad Clip",
      effectAssets: [{ id: "projectile", atlas: "effects/projectile.png", anm2: "effects/projectile.anm2" }],
    }),
    xml: '<passive id="bad_clip" name="Bad Clip" description="Radiates warm light" quality="3" gfx="custom/bad_clip.png" />\n',
    lua: 'return { id = "bad_clip", register = function() end }\n',
    iconBuffer,
    extraFiles: {
      "effects/projectile.png": await makePngBuffer(32, 32),
      "effects/projectile.anm2": makeValidEffectAnm2("projectile.png", { RegularTear6: [0] }),
    },
  });
  const badClipReport = await validateItemPackage(badClipDir);
  assert.equal(badClipReport.valid, false);
  assert.ok(badClipReport.errors.some((e) => e.code === "EFFECT_ANM2_INVALID_ANIMATIONS"));
});

test("animated packages validate every row, state, delay and loop against the atlas", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "animated-package-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cells = (n, offset = 0) => Array.from({ length: n }, (_, i) => i + offset);
  const tears = Object.fromEntries(cells(13).map(row => [`RegularTear${row + 1}`, cells(8, row * 8)]));
  const extraFiles = {
    "tear.png": await makePngBuffer(256, 416),
    "tear.anm2": makeValidEffectAnm2("tear.png", tears, { columns: 8, delay: 2, defaultName: "RegularTear6" }),
    "effects/projectile.png": await makePngBuffer(256, 32),
    "effects/projectile.anm2": makeValidEffectAnm2("projectile.png", { Idle: cells(8) }, { delay: 2 }),
    "effects/placed_object.png": await makePngBuffer(768, 32),
    "effects/placed_object.anm2": makeValidEffectAnm2("placed_object.png", { Idle: cells(12), Arm: cells(12, 12) }, { delay: 2 }),
    "effects/effect.png": await makePngBuffer(384, 32),
    "effects/effect.anm2": makeValidEffectAnm2("effect.png", { Play: cells(12) }, { loop: false }),
  };
  const spec = makeValidSpec({
    hasCustomTears: true,
    callbacksNeeded: ["MC_EVALUATE_CACHE", "MC_POST_FIRE_TEAR"],
    tearAssets: { atlas: "tear.png", anm2: "tear.anm2" },
    effectAssets: ["projectile", "placed_object", "effect"].map(id => ({
      id, atlas: `effects/${id}.png`, anm2: `effects/${id}.anm2`,
    })),
  });
  await writeItemPackage(dir, {
    spec, extraFiles, iconBuffer: await makePngBuffer(32, 32),
    xml: '<passive id="solar_ring" name="Solar Ring" description="Radiates warm light" quality="3" gfx="custom/solar_ring.png" />',
    lua: 'return { id = "solar_ring", register = function() end }',
  });
  assert.deepEqual((await validateItemPackage(dir)).errors, []);
  for (const [file, before, after, code] of [
    ["tear.anm2", 'YCrop="384"', 'YCrop="0"', "TEAR_ANM2_INVALID_CROP"],
    ["tear.anm2", 'Delay="2"', 'Delay="1"', "TEAR_ANM2_INVALID_TIMING"],
    ["tear.anm2", 'Fps="30"', 'Fps="60"', "TEAR_ANM2_INVALID_TIMING"],
    ["effects/projectile.anm2", 'FrameNum="16"', 'FrameNum="8"', "EFFECT_ANM2_INVALID_TIMING"],
    ["effects/placed_object.anm2", 'XCrop="384"', 'XCrop="0"', "EFFECT_ANM2_INVALID_CROP"],
    ["effects/placed_object.anm2", 'Delay="24"', 'Delay="12"', "EFFECT_ANM2_INVALID_TIMING"],
    ["effects/effect.anm2", 'Loop="false"', 'Loop="true"', "EFFECT_ANM2_INVALID_TIMING"],
  ]) {
    await writeFile(path.join(dir, file), extraFiles[file].replace(before, after));
    assert.deepEqual((await validatePackageImages(dir, spec)).errors.map(e => e.code), [code], before);
    await writeFile(path.join(dir, file), extraFiles[file]);
  }
  await writeFile(path.join(dir, "tear.png"), await makePngBuffer(256, 64));
  assert.equal((await validatePackageImages(dir, spec)).errors[0].code, "TEAR_ANM2_INVALID_CROP");
  await writeFile(path.join(dir, "tear.anm2"), makeValidTearAnm2());
  assert.deepEqual((await validatePackageImages(dir, spec)).errors, []);
});
