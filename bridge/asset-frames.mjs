import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  createStillGenerator,
  DETERMINISTIC_PNG_OPTIONS,
  generatePlaceholderBaseTearBuffer,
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
  assetClass, count, prompt, seed, backend = "placeholder", onProgress, options = {},
}) {
  if (typeof assetClass !== "string" || !Object.hasOwn(POSES, assetClass) ||
      count !== POSES[assetClass].length) {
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
  const frames = [];
  for (const pose of POSES[assetClass]) {
    onProgress?.(`Generating ${label} frame ${frames.length + 1} of ${count}`);
    const frame = await generate({
      prompt: `One centered isolated pixel art ${label}: ${prompt.trim()}. Pose: ${pose}. ` +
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
  return frames;
}
