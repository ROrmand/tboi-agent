import { createHash } from "node:crypto";
import sharp from "sharp";
import { loadAssetTemplate, validateAssetTemplate } from "./asset-templates.mjs";
import {
  createStillGenerator,
  DETERMINISTIC_PNG_OPTIONS,
  generatePlaceholderBaseTearBuffer,
  removeKeyableBackground,
  WorkbenchArtError,
} from "./workbench-art.mjs";

const POSES = {
  projectile: ["in flight"],
  placed_object: ["idle, unlit", "armed, glowing"],
  effect: ["compact pulse core", "expanding burst", "wide pulse ring", "fading sparks"],
};

async function placeholderFrame({ prompt, seed }) {
  const sprite = await generatePlaceholderBaseTearBuffer({
    prompt,
    seed,
    keyableBackground: { r: 255, g: 255, b: 255 },
  });
  return sharp(sprite)
    .resize(512, 512, { kernel: "nearest" })
    .png(DETERMINISTIC_PNG_OPTIONS)
    .toBuffer();
}

export async function generateAssetFrames({
  assetClass, count, prompt, seed, backend = "placeholder", onProgress, options = {}, template, motion,
}) {
  if (typeof assetClass !== "string" || !Object.hasOwn(POSES, assetClass)) {
    throw new WorkbenchArtError("INVALID_ASSET_FRAMES", "Invalid asset class or frame count.");
  }
  template = template == null
    ? await loadAssetTemplate(assetClass, count === POSES[assetClass].length ? 1 : 2)
    : validateAssetTemplate(template);
  if (template.assetClass !== assetClass || count !== template.columns) {
    throw new WorkbenchArtError("INVALID_ASSET_FRAMES", "Invalid asset class or frame count.");
  }
  if (typeof prompt !== "string" || !prompt.trim() || typeof seed !== "string") {
    throw new WorkbenchArtError("INVALID_ASSET_FRAMES", "Expected an asset prompt and string seed.");
  }

  const sharedSeed = createHash("sha256").update(seed).digest().readUInt32BE() & 0x7fffffff;
  const generate = backend === "placeholder"
    ? placeholderFrame
    : await createStillGenerator(backend, options);
  const label = assetClass.replace("_", " ");
  const animated = template.templateId.endsWith("_v2");
  const frames = [];
  const poses = animated && motion && motion !== "default" ? [motion]
    : animated ? POSES[assetClass].slice(0, 1) : POSES[assetClass];
  for (const pose of poses) {
    onProgress?.(`Generating ${label} frame ${frames.length + 1} of ${count}`);
    const frame = await generate({
      prompt: (animated ? "Isolated on a huge blank white background, " : "") +
        `One centered isolated pixel art ${label}: ${prompt.trim()}. Pose: ${pose}. ` +
        "Bold dark outline, limited palette, solid white background, no spritesheet, no multiple frames, no grid, no text, no shadow.",
      negative: "spritesheet, sprite sheet, multiple frames, grid, text, multiple objects, scenery",
      label,
      seed: sharedSeed,
    });
    if (!(frame instanceof Uint8Array) || !frame.length) {
      throw new WorkbenchArtError("INVALID_IMAGE_BUFFER", "Expected a non-empty frame image.");
    }
    frames.push(Buffer.isBuffer(frame) ? frame : Buffer.from(frame));
  }
  if (!animated) return frames;

  const basePng = await removeKeyableBackground(frames[0]);
  const animateSprite = options.animateSprite ??
    (await import(new URL("./animation-motion.mjs", import.meta.url))).animateSprite;
  const sequence = [];
  for (const { name: clip, frames: timeline } of template.animations) {
    const images = await animateSprite(basePng, { assetClass, count: timeline.length, clip,
      ...(motion && { motion, color: prompt.match(/#[0-9a-f]{6}\b/i)?.[0] }) });
    if (!Array.isArray(images) || images.length !== timeline.length ||
        images.findIndex(image => !Buffer.isBuffer(image) || !image.length) !== -1) {
      throw new WorkbenchArtError("INVALID_ASSET_FRAMES", `Invalid ${clip} animation frames.`);
    }
    for (const image of images) {
      sequence.push(image);
      if (sequence.length > 1) onProgress?.(`Generating ${label} frame ${sequence.length} of ${count}`);
    }
  }
  if (generate.refine) {
    onProgress?.(`Refining ${label} frames`, "refine");
    try {
      return await generate.refine(sequence, { prompt, seed: sharedSeed });
    } catch {
      onProgress?.("ComfyUI refinement unavailable. Using the original motion frames.", "fallback");
    }
  }
  return sequence;
}
