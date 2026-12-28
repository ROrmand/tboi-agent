import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  createStillGenerator,
  DETERMINISTIC_PNG_OPTIONS,
  generatePlaceholderIconBuffer,
  normalizeIconBuffer,
  removeKeyableBackground,
  SUPPORTED_ART_BACKENDS,
  WorkbenchArtError,
} from "./workbench-art.mjs";

// A source is one still. Clips, transforms, locks and gameplay never enter its brief.
function artBrief({ plan, part, artBackend = "placeholder" }) {
  if (!SUPPORTED_ART_BACKENDS.includes(artBackend)) {
    throw new WorkbenchArtError("UNSUPPORTED_ART_BACKEND", "Unknown part art backend.");
  }
  const { description: style, palette } = plan.style;
  const shared = { artBackend, style, palette };
  if (part === null) {
    const { name, description, type } = plan.item;
    const roulette = plan.parts.some(p => p.id === "wheel" && p.slots);
    return { ...shared, id: "icon", size: [32, 32], name, description, type, roulette };
  }
  const { id, role, size, description, slots = {} } = part;
  if (!Array.isArray(size) || size.length !== 2 ||
      !size.every(n => Number.isInteger(n) && n >= 8 && n <= 128)) {
    throw new WorkbenchArtError("INVALID_PART_SIZE", "Expected a part size of 8 to 128 pixels per side.");
  }
  return { ...shared, id, role, size, description, slots: Object.entries(slots).sort() };
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function partArtHash(input) {
  return digest(artBrief(input));
}

const ink = [34, 18, 34], bronze = [143, 65, 36], gold = [255, 184, 57];
const cream = [255, 240, 154], white = [255, 255, 255];
const pocket = { red: [230, 43, 60], black: [40, 35, 56], green: [24, 190, 111] };
const standardSlots = [["red", 0], ["black", 180], ["green", 300]];

function mix(a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

function pearl(x, y, accent) {
  const r = Math.hypot(x, y);
  if (r > 6.6) return;
  if (r > 5) return ink;
  if (Math.hypot(x + 1.8, y + 2) < 1.8) return white;
  if (Math.hypot(x + 1, y + 1.4) < 4.5) return [255, 248, 214];
  return mix([159, 154, 191], accent, 0.25);
}

function rouletteWheel(slots, accent, icon) {
  // Keep the named pockets on the ball's orbit, clockwise from twelve.
  const step = icon ? 36 : 20;
  const centers = Array.from({ length: 360 / step }, (_, i) => [i % 2 ? "black" : "red", i * step]);
  for (const [name, degrees] of slots) {
    centers[Math.round(degrees / step) % centers.length] = [name, degrees];
  }
  const gem = mix(accent, pocket.red, 0.55);
  return (x, y) => {
    if (icon) {
      const ball = pearl((x - 16) / 1.3, (y + 16) / 1.3, accent);
      if (ball) return ball;
    }
    const r = Math.hypot(x, y);
    if (r > 31) return;
    const light = x + y < 0;
    if (r > 29.4) return ink;
    if (r > 26.5) return light ? (r > 28 ? cream : gold) : (r > 28 ? bronze : gold);
    if (r > 25.5) return ink;
    if (r > (icon ? 15 : 17.5)) {
      const angle = Math.atan2(x, -y) * 180 / Math.PI;
      let nearest = Infinity, next = Infinity, color;
      for (const [name, degrees] of centers) {
        const d = Math.abs((angle - degrees + 540) % 360 - 180);
        if (d < nearest) {
          next = nearest;
          nearest = d;
          color = Object.hasOwn(pocket, name) ? pocket[name] : accent;
        } else next = Math.min(next, d);
      }
      if (next - nearest < (icon ? 9 : 5)) return gold;
      return r < 20 ? mix(color, ink, 0.45) : color;
    }
    if (icon) {
      if (r > 12 || r < 7) return light ? cream : gold;
      return r < 9 ? bronze : ink;
    }
    if (r > 16.5) return ink;
    if (r > 14.5) return light ? cream : gold;
    if (r > 13) return bronze;
    // Four brass arms and a raised, jewel-tipped spindle.
    const arm = Math.abs(Math.abs(x) - Math.abs(y));
    const knob = Math.hypot(Math.abs(x) - 7, Math.abs(y) - 7);
    if (r < 3) return light ? cream : gem;
    if (r < 4.6) return gold;
    if (r < 5.5) return ink;
    if (knob < 1.8) return cream;
    if (knob < 2.8 || arm < 2.2) return gold;
    if (knob < 3.8 || arm < 3.2) return ink;
    return light ? [103, 40, 44] : [71, 27, 43];
  };
}

function flash(x, y, accent, slot) {
  const a = Math.max(Math.abs(x), Math.abs(y)), b = Math.min(Math.abs(x), Math.abs(y));
  const ray = Math.min(a + 4 * b, a + b + 3 * (a - b) + 11);
  const sparkle = Math.abs(a - 24) + Math.abs(b - 13);
  if (ray < 18 || sparkle < 2) return white;
  if (ray < 24 || sparkle < 4) return slot ?? cream;
  if (ray < 29) return gold;
  if (ray < 32) return slot ?? mix(accent, [236, 79, 31], 0.6);
}

async function placeholder(brief, seed, slot) {
  const { id, role, size: [width, height], palette, roulette } = brief;
  const tint = Buffer.from(seed, "hex");
  const base = palette[tint[0] % palette.length] ?? "#ffb839";
  const accent = mix([...Buffer.from(base.slice(1), "hex")], tint, 0.25);
  let paint;
  if (roulette || id === "wheel") {
    paint = rouletteWheel(brief.slots?.length ? brief.slots : standardSlots, accent, roulette);
  } else if (id === "icon") {
    return generatePlaceholderIconBuffer({ name: brief.name, itemType: brief.type, seed });
  } else if (id === "ball" || role === "projectile") {
    paint = (x, y) => pearl(x / 4, y / 4, accent);
  } else if (role === "burst") {
    paint = (x, y) => flash(x, y, accent, slot);
  } else {
    // Faceted charm for arbitrary named parts.
    paint = (x, y) => {
      const edge = Math.max(Math.abs(x), Math.abs(y), (Math.abs(x) + Math.abs(y)) * 0.75);
      if (edge > 27) return;
      if (edge > 23) return ink;
      if (Math.abs(x + 9) + Math.abs(y + 10) < 5) return white;
      if (edge < 13) return accent;
      if (Math.abs(x) > Math.abs(y)) return mix(accent, x < 0 ? white : ink, 0.32);
      return y < 0 ? mix(accent, white, 0.7) : mix(accent, ink, 0.6);
    };
  }
  const pixels = Buffer.alloc(width * height * 4);
  const scale = 64 / Math.min(width, height) * (roulette ? 1.1 : 1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const rgb = paint((x + 0.5 - width / 2) * scale, (y + 0.5 - height / 2) * scale);
      if (rgb) pixels.set([...rgb, 255], (y * width + x) * 4);
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 4 } }).png(DETERMINISTIC_PNG_OPTIONS).toBuffer();
}

// Give the casino's placeholder flash distinct clips without extra image requests.
export async function placeholderFrames(part) {
  const frames = {};
  if (part.role !== "burst") return frames;
  for (const clip of part.clips) {
    if (!Object.hasOwn(pocket, clip.id)) continue;
    const image = await placeholder({ ...part, palette: [] }, digest(clip.id), pocket[clip.id]);
    for (const { ref } of clip.frames) {
      frames[`frames/${part.id}/${clip.id}/${ref}.png`] = "data:image/png;base64," + image.toString("base64");
    }
  }
  return frames;
}

async function fitPart(source, [width, height]) {
  const keyed = await removeKeyableBackground(source);
  const background = { r: 0, g: 0, b: 0, alpha: 0 };
  const pixels = await sharp(keyed)
    .trim({ background, threshold: 1, lineArt: true })
    .resize(width, height, { fit: "contain", kernel: "nearest", background })
    .ensureAlpha().raw().toBuffer();
  if (!pixels.some((v, i) => i % 4 === 3 && v)) {
    throw new WorkbenchArtError("EMPTY_PART_SPRITE", "Part is empty after background removal and fitting.");
  }
  return sharp(pixels, { raw: { width, height, channels: 4 } }).png(DETERMINISTIC_PNG_OPTIONS).toBuffer();
}

export async function generatePartArt({ plan, part, artBackend, onProgress, seed = "", options = {} }) {
  const brief = artBrief({ plan, part, artBackend });
  // A manual reroll changes the rendering, not the saved brief's freshness.
  const variation = digest([brief, seed]);
  const icon = part === null;
  await onProgress?.(icon ? "Generating item icon" : `Generating ${brief.id} sprite`);
  if (brief.artBackend === "placeholder") return placeholder(brief, variation);

  const generate = await createStillGenerator(brief.artBackend, options);
  const subject = icon
    ? `${brief.type} collectible icon for ${brief.name}${brief.roulette ? ", roulette wheel" : ""}`
    : `${brief.role} sprite of ${brief.id.replaceAll("_", " ")}`;
  const slots = brief.slots?.length
    ? `Slots clockwise from twelve in degrees: ${brief.slots.map(pair => pair.join(" ")).join(", ")}. ` : "";
  const source = await generate({
    prompt: `One isolated, centered pixel art ${subject}: ${brief.description}. ${slots}` +
      `${brief.style}. Palette: ${brief.palette.join(", ")}. Readable at ${brief.size.join("x")} pixels. ` +
      "Bold dark outline, solid white background, no spritesheet, no text, no shadow.",
    negative: "spritesheet, grid, multiple frames, multiple objects, text, scenery, character, shadow",
    label: brief.id,
    seed: Number.parseInt(variation.slice(0, 8), 16) & 0x7fffffff,
  });
  if (!(source instanceof Uint8Array) || !source.length) {
    throw new WorkbenchArtError("INVALID_IMAGE_BUFFER", "Expected a non-empty sprite image.");
  }
  await sharp(source, { limitInputPixels: 4096 ** 2 }).metadata();
  return icon ? normalizeIconBuffer(source) : fitPart(source, brief.size);
}
