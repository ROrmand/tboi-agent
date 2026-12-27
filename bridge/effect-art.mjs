import { ItemAuthorError } from "./item-author.mjs";
import { SUPPORTED_ART_BACKENDS } from "./workbench-art.mjs";

const ASSET_CLASSES = new Set(["projectile", "placed_object", "effect"]);

const ART_NEED_CLASSES = new Map([
  ["projectile", "projectile"],
  ["placed object", "placed_object"],
  ["planted device", "placed_object"],
  ["effect", "effect"],
  ["effect animation", "effect"],
]);

function unsupported() {
  throw new ItemAuthorError("UNSUPPORTED_ART", "Unsupported item art request.");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyBytes(value) {
  return (Buffer.isBuffer(value) || value instanceof Uint8Array) && value.byteLength > 0;
}

async function importSibling(filename) {
  // Resolve via import.meta.url so release link checks tolerate unmerged parallel modules.
  return import(new URL(`./${filename}`, import.meta.url).href);
}

export function normalizeArtNeeds(intent) {
  if (!isPlainObject(intent)) unsupported();
  const needs = intent.artNeeds;
  if (!Array.isArray(needs) || !needs.length || needs.length > 12) unsupported();

  const assets = new Map();
  for (const need of needs) {
    if (
      typeof need !== "string" ||
      !need.trim() ||
      need.includes("\0") ||
      Buffer.byteLength(need) > 256
    ) {
      unsupported();
    }
    const trimmed = need.trim();
    const label = trimmed.split(":", 1)[0].trim().toLowerCase().replace(/[-_\s]+/g, " ");
    if (/^(?:(?:item|collectible|pedestal) )?icon$|^(?:pedestal|collectible)$/.test(label)) {
      continue;
    }
    if (/^(?:custom )?tears?(?: sprites?)?$/.test(label) && intent.hasCustomTears === true) {
      continue;
    }
    const assetClass = ART_NEED_CLASSES.get(label);
    if (!assetClass) unsupported();
    const prompt = [intent.artDirection, intent.name, trimmed]
      .filter((part) => typeof part === "string" && part.trim())
      .map((part) => part.trim())
      .join(". ");
    if (!assets.has(assetClass)) {
      assets.set(assetClass, { assetClass, prompt });
    }
  }
  return [...assets.values()];
}

export async function buildEffectArt(options = {}) {
  if (!isPlainObject(options)) unsupported();
  const {
    assets,
    backend = "placeholder",
    seed,
    onProgress,
    loadAssetTemplate,
    generateAssetFrames,
    packAssetFrames,
  } = options;

  if (!Array.isArray(assets) || !SUPPORTED_ART_BACKENDS.includes(backend)) unsupported();
  if (onProgress != null && typeof onProgress !== "function") unsupported();

  const seen = new Set();
  for (const asset of assets) {
    if (
      !isPlainObject(asset) ||
      !ASSET_CLASSES.has(asset.assetClass) ||
      seen.has(asset.assetClass) ||
      typeof asset.prompt !== "string" ||
      !asset.prompt.trim() ||
      asset.prompt.includes("\0")
    ) {
      unsupported();
    }
    seen.add(asset.assetClass);
  }

  const effectAssets = [];
  const extraFiles = {};
  if (!assets.length) return { effectAssets, extraFiles };

  const resolveTemplate =
    loadAssetTemplate ?? (await importSibling("asset-templates.mjs")).loadAssetTemplate;
  const resolveFrames =
    generateAssetFrames ?? (await importSibling("asset-frames.mjs")).generateAssetFrames;
  const resolvePacker =
    packAssetFrames ?? (await importSibling("asset-packer.mjs")).packAssetFrames;

  if (
    typeof resolveTemplate !== "function" ||
    typeof resolveFrames !== "function" ||
    typeof resolvePacker !== "function"
  ) {
    throw new ItemAuthorError(
      "INVALID_EFFECT_ART_DEPENDENCY",
      "Effect art pipeline modules are unavailable.",
    );
  }

  for (const asset of assets) {
    const id = asset.assetClass;
    const prompt = asset.prompt.trim();
    const template = await resolveTemplate(id, 2);
    if (
      !isPlainObject(template) ||
      template.assetClass !== id ||
      !Number.isInteger(template.columns) ||
      template.columns <= 0 ||
      !Number.isInteger(template.rows) ||
      template.rows <= 0
    ) {
      throw new ItemAuthorError(
        "INVALID_ASSET_TEMPLATE",
        `Invalid asset template for "${id}".`,
      );
    }

    const count = template.columns * template.rows;
    if (!Number.isSafeInteger(count) || count <= 0) {
      throw new ItemAuthorError(
        "INVALID_ASSET_TEMPLATE",
        `Invalid template dimensions for "${id}".`,
      );
    }

    let frameIndex = 0;
    const frames = await resolveFrames({
      assetClass: id,
      template,
      count,
      motion: asset.motion,
      prompt,
      seed,
      backend,
      onProgress: (_, stage) => {
        if (stage === "refine") return onProgress?.(`Refining ${id} frames`);
        if (stage === "fallback") return onProgress?.(`Using original ${id} motion frames`);
        return onProgress?.(`Generating ${id} frame ${++frameIndex} of ${count}`);
      },
    });
    if (!Array.isArray(frames) || frames.length !== count || !frames.every(isNonEmptyBytes)) {
      throw new ItemAuthorError(
        "INVALID_ASSET_FRAMES",
        `Generated frames for "${id}" must be ${count} non-empty image buffers.`,
      );
    }

    await onProgress?.(`Packing ${id} frames`);
    const packed = await resolvePacker({ template, frames, id });
    if (
      !isPlainObject(packed) ||
      !isNonEmptyBytes(packed.atlasBuffer) ||
      typeof packed.anm2Xml !== "string" ||
      !packed.anm2Xml.trim() ||
      packed.anm2Xml.includes("\0")
    ) {
      throw new ItemAuthorError(
        "INVALID_PACKED_ASSET",
        `Packed asset output for "${id}" is invalid.`,
      );
    }

    const atlas = `effects/${id}.png`;
    const anm2 = `effects/${id}.anm2`;
    effectAssets.push({ id, atlas, anm2 });
    extraFiles[atlas] = Buffer.isBuffer(packed.atlasBuffer)
      ? packed.atlasBuffer
      : Buffer.from(packed.atlasBuffer);
    extraFiles[anm2] = Buffer.from(packed.anm2Xml, "utf8");
  }

  return { effectAssets, extraFiles };
}
