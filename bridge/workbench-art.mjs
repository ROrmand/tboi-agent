import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import sharp from "sharp";
import { assertComfyUiReady, generateComfyImage } from "./comfyui.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

export const TEAR_TEMPLATE_PATH = path.join(
  REPO_ROOT,
  "content-contract",
  "tear-template.json",
);

export const ANIMATED_TEAR_TEMPLATE_PATH = path.join(
  REPO_ROOT,
  "content-contract",
  "regular_tear_v2.json",
);

export const SUPPORTED_ART_BACKENDS = Object.freeze([
  "placeholder",
  "comfyui",
  "nebius",
]);

export const DETERMINISTIC_PNG_OPTIONS = Object.freeze({
  compressionLevel: 9,
  palette: false,
  adaptiveFiltering: false,
});

const ICON_SIZE = 32;
const ICON_INNER_FIT = 28;
const DEFAULT_NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1/";
const DEFAULT_COMFYUI_URL = "http://127.0.0.1:8188";
const DEFAULT_KEYING_TOLERANCE = 36;
const DEFAULT_ALPHA_THRESHOLD = 24;
const VALID_PACK_KERNELS = new Set(["nearest", "lanczos3"]);

const ANM2_TINT_ATTRS =
  'Visible="true" RedTint="255" GreenTint="255" BlueTint="255" AlphaTint="255" RedOffset="0" GreenOffset="0" BlueOffset="0" Rotation="0" Interpolated="false"';

export class WorkbenchArtError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "WorkbenchArtError";
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertImageBuffer(value, label = "imageBuffer") {
  if (
    (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) ||
    value.byteLength === 0
  ) {
    throw new WorkbenchArtError(
      "INVALID_IMAGE_BUFFER",
      `${label} must be a non-empty Buffer or Uint8Array.`,
    );
  }
}

function sha256Hex(data) {
  if (typeof data === "string") {
    return createHash("sha256").update(data, "utf8").digest("hex");
  }
  return createHash("sha256").update(data).digest("hex");
}

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function sanitizeArtErrorMessage(message, secrets = []) {
  let clean = String(message || "Art generation failed.")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(NEBIUS_API_KEY\s*[:=]\s*)[^\s,;'"`]+/gi, "$1[REDACTED]");

  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 4) {
      clean = clean.split(secret).join("[REDACTED]");
    }
  }
  return clean.trim() || "Art generation failed.";
}

export function validateRegularTearTemplate(template) {
  if (!isPlainObject(template)) {
    throw new WorkbenchArtError(
      "INVALID_TEAR_TEMPLATE",
      "Tear template must be a JSON object.",
    );
  }

  const animated = template.templateId === "regular_tear_v2";
  const requiredScalars = [
    ["schemaVersion", animated ? 2 : 1],
    ["templateId", animated ? "regular_tear_v2" : "regular_tear_v1"],
    ["sourceAnm2", "002.000_tear.anm2"],
    ["sourceAtlas", "bulletatlas.png"],
    ["atlasWidth", 256],
    ["atlasHeight", animated ? 416 : 64],
    ["cellWidth", 32],
    ["cellHeight", 32],
    ["frameDuration", animated ? 2 : 15],
    ...(animated ? [["framesPerVariant", 8], ["columns", 8], ["rows", 13]] : []),
    ["defaultAnimation", "RegularTear6"],
  ];

  for (const [key, expected] of requiredScalars) {
    if (template[key] !== expected) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `Tear template ${key} must be ${JSON.stringify(expected)}, got ${JSON.stringify(template[key])}.`,
      );
    }
  }

  if (!Array.isArray(template.variants) || template.variants.length !== 13) {
    throw new WorkbenchArtError(
      "INVALID_TEAR_TEMPLATE",
      `Tear template must define exactly 13 variants (RegularTear1–RegularTear13).`,
    );
  }

  const colsPerRow = template.atlasWidth / template.cellWidth;
  let prevW = 0;
  let prevH = 0;

  for (let i = 0; i < template.variants.length; i++) {
    const v = template.variants[i];
    const expectedName = `RegularTear${i + 1}`;
    const expectedIndex = animated ? i * colsPerRow : i;
    const expectedRow = Math.floor(expectedIndex / colsPerRow);
    const expectedCol = expectedIndex % colsPerRow;
    const expectedXCrop = expectedCol * template.cellWidth;
    const expectedYCrop = expectedRow * template.cellHeight;

    if (!isPlainObject(v)) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `Tear template variant[${i}] must be an object.`,
      );
    }
    if (v.name !== expectedName) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `Variant[${i}] name must be ${expectedName}, got ${JSON.stringify(v.name)}.`,
      );
    }
    if (v.cellIndex !== expectedIndex) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `${expectedName} cellIndex must be ${expectedIndex}, got ${JSON.stringify(v.cellIndex)}.`,
      );
    }
    if (animated && (v.row !== expectedRow || v.col !== expectedCol ||
        v.width !== template.cellWidth || v.height !== template.cellHeight)) {
      throw new WorkbenchArtError("INVALID_TEAR_TEMPLATE", `${expectedName} has invalid cell geometry.`);
    }
    if (v.xCrop !== expectedXCrop || v.yCrop !== expectedYCrop) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `${expectedName} crop must be (${expectedXCrop}, ${expectedYCrop}), got (${v.xCrop}, ${v.yCrop}).`,
      );
    }
    if (v.pivotX !== 16 || v.pivotY !== 16) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `${expectedName} pivot must be (16, 16), got (${v.pivotX}, ${v.pivotY}).`,
      );
    }
    if (
      !Number.isInteger(v.fitWidth) ||
      v.fitWidth < 1 ||
      v.fitWidth > template.cellWidth ||
      !Number.isInteger(v.fitHeight) ||
      v.fitHeight < 1 ||
      v.fitHeight > template.cellHeight
    ) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `${expectedName} fitWidth/fitHeight must be integers in 1..32.`,
      );
    }
    if (v.fitWidth < prevW || v.fitHeight < prevH) {
      throw new WorkbenchArtError(
        "INVALID_TEAR_TEMPLATE",
        `${expectedName} bounds (${v.fitWidth}x${v.fitHeight}) must not shrink below previous variant (${prevW}x${prevH}).`,
      );
    }
    prevW = v.fitWidth;
    prevH = v.fitHeight;
  }

  const first = template.variants[0];
  const last = template.variants[template.variants.length - 1];
  if (first.fitWidth !== 6 || first.fitHeight !== 6) {
    throw new WorkbenchArtError(
      "INVALID_TEAR_TEMPLATE",
      `RegularTear1 fit bounds must be 6x6, got ${first.fitWidth}x${first.fitHeight}.`,
    );
  }
  if (last.fitWidth !== 26 || last.fitHeight !== 25) {
    throw new WorkbenchArtError(
      "INVALID_TEAR_TEMPLATE",
      `RegularTear13 fit bounds must be 26x25, got ${last.fitWidth}x${last.fitHeight}.`,
    );
  }

  return template;
}

export async function loadRegularTearTemplate(templatePath = TEAR_TEMPLATE_PATH) {
  let raw;
  try {
    raw = await readFile(templatePath, "utf8");
  } catch (error) {
    throw new WorkbenchArtError(
      "TEAR_TEMPLATE_READ_ERROR",
      `Could not read regular-tear template at ${templatePath}: ${error?.message || String(error)}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new WorkbenchArtError(
      "TEAR_TEMPLATE_INVALID_JSON",
      `Regular-tear template is invalid JSON: ${error?.message || String(error)}`,
    );
  }

  return validateRegularTearTemplate(parsed);
}

function colorDistanceMaxChannel(r1, g1, b1, r2, g2, b2) {
  return Math.max(Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2));
}

function detectCornerKeyColor(data, width, height, { tolerance, alphaThreshold }) {
  const cornerCoords = [
    [0, 0],
    [width - 1, 0],
    [0, height - 1],
    [width - 1, height - 1],
  ];

  const opaqueCorners = [];
  for (const [x, y] of cornerCoords) {
    const idx = (y * width + x) * 4;
    if (data[idx + 3] >= alphaThreshold) {
      opaqueCorners.push({
        r: data[idx],
        g: data[idx + 1],
        b: data[idx + 2],
      });
    }
  }

  // Already transparent corners -> preserve transparent sprite without chroma keying.
  if (opaqueCorners.length <= 1) {
    return null;
  }

  let bestCluster = [];
  for (let i = 0; i < opaqueCorners.length; i++) {
    const anchor = opaqueCorners[i];
    const cluster = opaqueCorners.filter(
      (c) => colorDistanceMaxChannel(c.r, c.g, c.b, anchor.r, anchor.g, anchor.b) <= tolerance,
    );
    if (cluster.length > bestCluster.length) {
      bestCluster = cluster;
    }
  }

  if (bestCluster.length < 2) {
    return null;
  }

  const sum = bestCluster.reduce(
    (acc, c) => ({ r: acc.r + c.r, g: acc.g + c.g, b: acc.b + c.b }),
    { r: 0, g: 0, b: 0 },
  );
  return {
    r: Math.round(sum.r / bestCluster.length),
    g: Math.round(sum.g / bestCluster.length),
    b: Math.round(sum.b / bestCluster.length),
  };
}

export async function removeKeyableBackgroundRaw(imageBuffer, options = {}) {
  assertImageBuffer(imageBuffer, "imageBuffer");

  const tolerance = Number.isFinite(options.tolerance)
    ? Math.max(0, Math.min(255, Math.round(options.tolerance)))
    : DEFAULT_KEYING_TOLERANCE;
  const alphaThreshold = Number.isFinite(options.alphaThreshold)
    ? Math.max(1, Math.min(255, Math.round(options.alphaThreshold)))
    : DEFAULT_ALPHA_THRESHOLD;

  const { data, info } = await sharp(imageBuffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixels = Buffer.from(data);
  const width = info.width;
  const height = info.height;

  let keyColor = null;
  if (options.keyColor && isPlainObject(options.keyColor)) {
    const { r, g, b } = options.keyColor;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      keyColor = {
        r: Math.max(0, Math.min(255, Math.round(r))),
        g: Math.max(0, Math.min(255, Math.round(g))),
        b: Math.max(0, Math.min(255, Math.round(b))),
      };
    }
  } else {
    keyColor = detectCornerKeyColor(pixels, width, height, {
      tolerance,
      alphaThreshold,
    });
  }

  if (keyColor) {
    const total = width * height;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);
    let head = 0;
    let tail = 0;

    const isKeyablePixel = (pixelIndex) => {
      const offset = pixelIndex * 4;
      const alpha = pixels[offset + 3];
      if (alpha < alphaThreshold) return true;
      return (
        colorDistanceMaxChannel(
          pixels[offset],
          pixels[offset + 1],
          pixels[offset + 2],
          keyColor.r,
          keyColor.g,
          keyColor.b,
        ) <= tolerance
      );
    };

    const tryEnqueue = (pixelIndex) => {
      if (pixelIndex < 0 || pixelIndex >= total || visited[pixelIndex]) return;
      if (!isKeyablePixel(pixelIndex)) return;
      visited[pixelIndex] = 1;
      queue[tail++] = pixelIndex;
    };

    for (let x = 0; x < width; x++) {
      tryEnqueue(x);
      tryEnqueue((height - 1) * width + x);
    }
    for (let y = 1; y < height - 1; y++) {
      tryEnqueue(y * width);
      tryEnqueue(y * width + (width - 1));
    }

    while (head < tail) {
      const idx = queue[head++];
      const offset = idx * 4;
      pixels[offset] = 0;
      pixels[offset + 1] = 0;
      pixels[offset + 2] = 0;
      pixels[offset + 3] = 0;

      const x = idx % width;
      const y = (idx - x) / width;
      if (x > 0) tryEnqueue(idx - 1);
      if (x < width - 1) tryEnqueue(idx + 1);
      if (y > 0) tryEnqueue(idx - width);
      if (y < height - 1) tryEnqueue(idx + width);
    }
  }

  // Deterministic alpha thresholding & zeroing RGB on transparent pixels.
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < alphaThreshold) {
      pixels[i] = 0;
      pixels[i + 1] = 0;
      pixels[i + 2] = 0;
      pixels[i + 3] = 0;
    }
  }

  return { data: pixels, width, height };
}

export async function removeKeyableBackground(imageBuffer, options = {}) {
  const { data, width, height } = await removeKeyableBackgroundRaw(
    imageBuffer,
    options,
  );
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png(DETERMINISTIC_PNG_OPTIONS)
    .toBuffer();
}

function findOpaqueBounds(rgbaData, width, height, alphaThreshold = 1) {
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  let opaquePixels = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = rgbaData[(y * width + x) * 4 + 3];
      if (alpha >= alphaThreshold) {
        opaquePixels++;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }

  if (right < left || bottom < top) {
    return null;
  }
  return {
    left,
    top,
    width: right - left + 1,
    height: bottom - top + 1,
    opaquePixels,
  };
}

function tearCells(template, variant) {
  if (template.templateId !== "regular_tear_v2") return [variant];
  return Array.from({ length: template.framesPerVariant }, (_, col) => ({
    ...variant,
    col,
    cellIndex: variant.cellIndex + col,
    xCrop: variant.xCrop + col * template.cellWidth,
  }));
}

export function buildRegularTearAnm2Xml(
  template,
  { spritesheetPath = "tear.png" } = {},
) {
  const safeSheetPath = escapeXmlAttr(spritesheetPath);
  const frameDuration = template.frameDuration;

  const animations = template.variants
    .map((variant) => {
      const cells = tearCells(template, variant);
      const duration = cells.length * frameDuration;
      const rootFrame = `<Frame XPosition="0" YPosition="0" XScale="100" YScale="100" Delay="${duration}" ${ANM2_TINT_ATTRS}/>`;
      const layerFrames = cells.map((cell) =>
        `\t\t\t\t\t<Frame XPosition="0" YPosition="0" XPivot="${variant.pivotX}" YPivot="${variant.pivotY}" ` +
        `XCrop="${cell.xCrop}" YCrop="${variant.yCrop}" Width="${template.cellWidth}" Height="${template.cellHeight}" ` +
        `XScale="100" YScale="100" Delay="${frameDuration}" ${ANM2_TINT_ATTRS}/>`,
      );
      return [
        `\t\t<Animation Name="${escapeXmlAttr(variant.name)}" FrameNum="${duration}" Loop="true">`,
        `\t\t\t<RootAnimation>`,
        `\t\t\t\t${rootFrame}`,
        `\t\t\t</RootAnimation>`,
        `\t\t\t<LayerAnimations>`,
        `\t\t\t\t<LayerAnimation LayerId="0" Visible="true">`,
        ...layerFrames,
        `\t\t\t\t</LayerAnimation>`,
        `\t\t\t</LayerAnimations>`,
        `\t\t\t<NullAnimations/>`,
        `\t\t\t<Triggers/>`,
        `\t\t</Animation>`,
      ].join("\n");
    })
    .join("\n");

  return [
    "<AnimatedActor>",
    `\t<Info CreatedBy="tboi-agent-workbench" Version="1" Fps="30"/>`,
    `\t<Content>`,
    `\t\t<Spritesheets>`,
    `\t\t\t<Spritesheet Path="${safeSheetPath}" Id="0"/>`,
    `\t\t</Spritesheets>`,
    `\t\t<Layers>`,
    `\t\t\t<Layer Name="RegularTear" Id="0" SpritesheetId="0"/>`,
    `\t\t</Layers>`,
    `\t\t<Nulls/>`,
    `\t\t<Events/>`,
    `\t</Content>`,
    `\t<Animations DefaultAnimation="${escapeXmlAttr(template.defaultAnimation)}">`,
    animations,
    `\t</Animations>`,
    "</AnimatedActor>",
    "",
  ].join("\n");
}

export async function packRegularTearAtlas(baseSpriteBuffer, options = {}) {
  assertImageBuffer(baseSpriteBuffer, "baseSpriteBuffer");

  const template = await loadRegularTearTemplate(options.templatePath);
  if (template.schemaVersion !== 1) {
    throw new WorkbenchArtError("INVALID_TEAR_TEMPLATE", "Static tear packing requires regular_tear_v1.");
  }
  let prepared;
  if (options.skipKeying === true) {
    const { data, info } = await sharp(baseSpriteBuffer)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixels = Buffer.from(data);
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] === 0) {
        pixels[i] = 0;
        pixels[i + 1] = 0;
        pixels[i + 2] = 0;
      }
    }
    prepared = { data: pixels, width: info.width, height: info.height };
  } else {
    prepared = await removeKeyableBackgroundRaw(
      baseSpriteBuffer,
      options.keying || {},
    );
  }

  return packTearFrames([prepared], template, options);
}

export async function packAnimatedTearAtlas(frames, options = {}) {
  const template = await loadRegularTearTemplate(options.templatePath ?? ANIMATED_TEAR_TEMPLATE_PATH);
  if (template.schemaVersion !== 2) {
    throw new WorkbenchArtError("INVALID_TEAR_TEMPLATE", "Animated tear packing requires regular_tear_v2.");
  }
  if (!Array.isArray(frames) || frames.length !== template.framesPerVariant) {
    throw new WorkbenchArtError("INVALID_TEAR_FRAMES", "Expected eight aligned tear frames.");
  }
  const prepared = [];
  for (const frame of frames) {
    assertImageBuffer(frame, "tear frame");
    const image = sharp(frame);
    const { format, width, height, hasAlpha } = await image.metadata();
    const first = prepared[0];
    if (format !== "png" || !hasAlpha || (first && (width !== first.width || height !== first.height))) {
      throw new WorkbenchArtError("INVALID_TEAR_FRAMES", "Expected equal-size PNG frames with alpha.");
    }
    const data = await image.toColourspace("srgb").ensureAlpha().raw().toBuffer();
    prepared.push({ data, width, height });
  }
  return packTearFrames(prepared, template, options);
}

async function packTearFrames(frames, template, options) {
  const kernel = options.kernel || "nearest";
  if (!VALID_PACK_KERNELS.has(kernel)) {
    throw new WorkbenchArtError(
      "INVALID_RESAMPLE_KERNEL",
      `Unsupported resampling kernel ${JSON.stringify(kernel)}. Use "nearest" or "lanczos3".`,
    );
  }

  // Fit the union once so translations and size changes survive resizing.
  const bounds = frames.map(({ data, width, height }) => findOpaqueBounds(data, width, height));
  if (bounds.includes(null)) {
    throw new WorkbenchArtError("EMPTY_BASE_SPRITE", "Base tear sprite is empty after background removal.");
  }
  const left = Math.min(...bounds.map((b) => b.left));
  const top = Math.min(...bounds.map((b) => b.top));
  const crop = {
    left,
    top,
    width: Math.max(...bounds.map((b) => b.left + b.width)) - left,
    height: Math.max(...bounds.map((b) => b.top + b.height)) - top,
  };
  const trimmed = await Promise.all(frames.map(({ data, width, height }) =>
    sharp(data, { raw: { width, height, channels: 4 } }).extract(crop).raw().toBuffer(),
  ));

  const atlasWidth = template.atlasWidth;
  const atlasHeight = template.atlasHeight;
  const atlasRaw = Buffer.alloc(atlasWidth * atlasHeight * 4, 0);
  const variantMetrics = [];

  for (const variant of template.variants.flatMap((v) => tearCells(template, v))) {
    const resized = await sharp(trimmed[frames.length === 1 ? 0 : variant.col], {
      raw: { width: crop.width, height: crop.height, channels: 4 },
    })
      .resize(variant.fitWidth, variant.fitHeight, {
        fit: "inside",
        kernel,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const rWidth = resized.info.width;
    const rHeight = resized.info.height;
    const rData = resized.data;

    const placedLeft = Math.floor((template.cellWidth - rWidth) / 2);
    const placedTop = Math.floor((template.cellHeight - rHeight) / 2);

    let cellMinX = template.cellWidth;
    let cellMinY = template.cellHeight;
    let cellMaxX = -1;
    let cellMaxY = -1;
    let opaquePixels = 0;

    for (let y = 0; y < rHeight; y++) {
      for (let x = 0; x < rWidth; x++) {
        const srcIdx = (y * rWidth + x) * 4;
        const alpha = rData[srcIdx + 3];
        if (alpha === 0 || (kernel !== "nearest" && alpha < 16)) {
          continue;
        }
        const cellX = placedLeft + x;
        const cellY = placedTop + y;
        const dstX = variant.xCrop + cellX;
        const dstY = variant.yCrop + cellY;
        const dstIdx = (dstY * atlasWidth + dstX) * 4;
        atlasRaw[dstIdx] = rData[srcIdx];
        atlasRaw[dstIdx + 1] = rData[srcIdx + 1];
        atlasRaw[dstIdx + 2] = rData[srcIdx + 2];
        atlasRaw[dstIdx + 3] = alpha;

        opaquePixels++;
        if (cellX < cellMinX) cellMinX = cellX;
        if (cellX > cellMaxX) cellMaxX = cellX;
        if (cellY < cellMinY) cellMinY = cellY;
        if (cellY > cellMaxY) cellMaxY = cellY;
      }
    }

    const measuredBounds =
      cellMaxX >= cellMinX && cellMaxY >= cellMinY
        ? {
            left: cellMinX,
            top: cellMinY,
            width: cellMaxX - cellMinX + 1,
            height: cellMaxY - cellMinY + 1,
          }
        : { left: 0, top: 0, width: 0, height: 0 };

    if (frames.length > 1 && !opaquePixels) {
      throw new WorkbenchArtError("EMPTY_TEAR_FRAME", `${variant.name} frame ${variant.col} vanished during resizing.`);
    }
    variantMetrics.push({
      name: variant.name,
      cellIndex: variant.cellIndex,
      row: variant.row,
      col: variant.col,
      xCrop: variant.xCrop,
      yCrop: variant.yCrop,
      fitWidth: variant.fitWidth,
      fitHeight: variant.fitHeight,
      placedLeft,
      placedTop,
      placedWidth: rWidth,
      placedHeight: rHeight,
      opaquePixels,
      measuredBounds,
    });
  }

  const pixelsSha256 = sha256Hex(atlasRaw);
  const atlasBuffer = await sharp(atlasRaw, {
    raw: { width: atlasWidth, height: atlasHeight, channels: 4 },
  })
    .png(DETERMINISTIC_PNG_OPTIONS)
    .toBuffer();
  const atlasSha256 = sha256Hex(atlasBuffer);

  const anm2Xml = buildRegularTearAnm2Xml(template, {
    spritesheetPath: options.spritesheetPath || "tear.png",
  });
  const anm2Sha256 = sha256Hex(anm2Xml);

  return {
    templateId: template.templateId,
    width: atlasWidth,
    height: atlasHeight,
    atlasBuffer,
    anm2Xml,
    pixelsSha256,
    atlasSha256,
    anm2Sha256,
    dataUrl: `data:image/png;base64,${atlasBuffer.toString("base64")}`,
    variants: variantMetrics,
  };
}

export async function normalizeIconBuffer(sourceBuffer, options = {}) {
  assertImageBuffer(sourceBuffer, "sourceBuffer");
  const kernel = options.kernel || "nearest";
  if (!VALID_PACK_KERNELS.has(kernel)) {
    throw new WorkbenchArtError(
      "INVALID_RESAMPLE_KERNEL",
      `Unsupported resampling kernel ${JSON.stringify(kernel)}.`,
    );
  }

  let prepared;
  if (options.skipKeying === true) {
    const { data, info } = await sharp(sourceBuffer)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixels = Buffer.from(data);
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i + 3] === 0) {
        pixels[i] = 0;
        pixels[i + 1] = 0;
        pixels[i + 2] = 0;
      }
    }
    prepared = { data: pixels, width: info.width, height: info.height };
  } else {
    prepared = await removeKeyableBackgroundRaw(
      sourceBuffer,
      options.keying || {},
    );
  }

  const bounds = findOpaqueBounds(
    prepared.data,
    prepared.width,
    prepared.height,
    1,
  );
  if (!bounds) {
    throw new WorkbenchArtError(
      "EMPTY_ICON_SPRITE",
      "Icon artwork is empty after background removal.",
    );
  }

  const resized = await sharp(prepared.data, {
    raw: { width: prepared.width, height: prepared.height, channels: 4 },
  })
    .extract({
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
    })
    .resize(ICON_INNER_FIT, ICON_INNER_FIT, {
      fit: "inside",
      kernel,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const canvas = Buffer.alloc(ICON_SIZE * ICON_SIZE * 4, 0);
  const offsetX = Math.floor((ICON_SIZE - resized.info.width) / 2);
  const offsetY = Math.floor((ICON_SIZE - resized.info.height) / 2);

  for (let y = 0; y < resized.info.height; y++) {
    for (let x = 0; x < resized.info.width; x++) {
      const srcIdx = (y * resized.info.width + x) * 4;
      const alpha = resized.data[srcIdx + 3];
      if (alpha === 0 || (kernel !== "nearest" && alpha < 16)) continue;
      const dstIdx = ((offsetY + y) * ICON_SIZE + (offsetX + x)) * 4;
      canvas[dstIdx] = resized.data[srcIdx];
      canvas[dstIdx + 1] = resized.data[srcIdx + 1];
      canvas[dstIdx + 2] = resized.data[srcIdx + 2];
      canvas[dstIdx + 3] = alpha;
    }
  }

  return sharp(canvas, {
    raw: { width: ICON_SIZE, height: ICON_SIZE, channels: 4 },
  })
    .png(DETERMINISTIC_PNG_OPTIONS)
    .toBuffer();
}

function hashSeedBytes(payload) {
  return createHash("sha256")
    .update(JSON.stringify(payload), "utf8")
    .digest();
}

function blendColor(base, accent, weight) {
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return {
    r: clamp(base.r * (1 - weight) + accent.r * weight),
    g: clamp(base.g * (1 - weight) + accent.g * weight),
    b: clamp(base.b * (1 - weight) + accent.b * weight),
  };
}

function shadeColor(color, factor) {
  const clamp = (n) => Math.max(0, Math.min(255, Math.round(n)));
  return {
    r: clamp(color.r * factor),
    g: clamp(color.g * factor),
    b: clamp(color.b * factor),
  };
}

function qualityPalette(quality) {
  switch (Number(quality)) {
    case 0:
      return { r: 150, g: 146, b: 138 };
    case 1:
      return { r: 196, g: 132, b: 78 };
    case 2:
      return { r: 84, g: 186, b: 136 };
    case 4:
      return { r: 236, g: 182, b: 64 };
    case 3:
    default:
      return { r: 102, g: 152, b: 238 };
  }
}

function setPixel(buf, width, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= width || y >= width) return;
  const idx = (y * width + x) * 4;
  buf[idx] = r;
  buf[idx + 1] = g;
  buf[idx + 2] = b;
  buf[idx + 3] = a;
}

export async function generatePlaceholderIconBuffer({
  name = "",
  prompt = "",
  itemType = "passive",
  quality = 3,
  seed = "",
} = {}) {
  const safeType = itemType === "active" ? "active" : "passive";
  const safeQuality =
    Number.isInteger(Number(quality)) && Number(quality) >= 0 && Number(quality) <= 4
      ? Number(quality)
      : 3;

  const digest = hashSeedBytes({
    kind: "icon",
    name: String(name || ""),
    prompt: String(prompt || ""),
    itemType: safeType,
    quality: safeQuality,
    seed: String(seed ?? ""),
  });

  const qColor = qualityPalette(safeQuality);
  const seedAccent = {
    r: 80 + (digest[0] % 160),
    g: 80 + (digest[1] % 160),
    b: 80 + (digest[2] % 160),
  };
  const primary = blendColor(qColor, seedAccent, 0.45);
  const light = blendColor(primary, { r: 255, g: 255, b: 255 }, 0.48);
  const dark = shadeColor(primary, 0.52);
  const outline = { r: 24, g: 20, b: 28 };
  const trim = blendColor(
    { r: 232, g: 214, b: 170 },
    { r: digest[3], g: digest[4], b: digest[5] },
    0.25,
  );

  const size = ICON_SIZE;
  const buf = Buffer.alloc(size * size * 4, 0);
  const mask = new Uint8Array(size * size);

  if (safeType === "active") {
    // Active relic/grimoire silhouette with top clasp & centered crest.
    for (let y = 6; y <= 26; y++) {
      for (let x = 7; x <= 24; x++) {
        const cornerCut =
          (x === 7 || x === 24) && (y === 6 || y === 26);
        if (!cornerCut) {
          mask[y * size + x] = 1;
        }
      }
    }
    for (let x = 13; x <= 18; x++) {
      mask[4 * size + x] = 1;
      mask[5 * size + x] = 1;
    }
  } else {
    // Passive charm / medallion silhouette with deterministic facet variation.
    const shapeVariant = digest[6] % 3;
    const cx = 15.5;
    const cy = 15.5;
    for (let y = 4; y <= 27; y++) {
      for (let x = 4; x <= 27; x++) {
        const dx = Math.abs(x - cx);
        const dy = Math.abs(y - cy);
        let inside = false;
        if (shapeVariant === 0) {
          // Gem diamond
          inside = dx / 10.5 + dy / 11.2 <= 1.0;
        } else if (shapeVariant === 1) {
          // Medallion orb
          inside = dx * dx + dy * dy <= 10.2 * 10.2;
        } else {
          // Crest / shield
          inside =
            (y <= 17 && dx <= 9.5 && dy <= 10.5) ||
            (y > 17 && dx / 9.5 + (y - 17) / 10.5 <= 1.05);
        }
        if (inside) {
          mask[y * size + x] = 1;
        }
      }
    }
  }

  // Paint interior shading & 1px dark outline.
  for (let y = 2; y < size - 2; y++) {
    for (let x = 2; x < size - 2; x++) {
      const idx = y * size + x;
      if (!mask[idx]) continue;

      const isEdge =
        !mask[(y - 1) * size + x] ||
        !mask[(y + 1) * size + x] ||
        !mask[y * size + (x - 1)] ||
        !mask[y * size + (x + 1)];

      if (isEdge) {
        setPixel(buf, size, x, y, outline.r, outline.g, outline.b, 255);
        continue;
      }

      const diag = x + y;
      let col = primary;
      if (diag < 25) col = light;
      else if (diag > 36) col = dark;

      // Deterministic symmetric glyph motif in the center.
      const mx = x < 16 ? x - 11 : 20 - x;
      const my = y - 11;
      if (mx >= 0 && mx <= 4 && my >= 0 && my <= 9) {
        const bitIdx = (my * 5 + mx) % 32;
        const byteVal = digest[8 + Math.floor(bitIdx / 8)];
        if ((byteVal >> (bitIdx % 8)) & 1) {
          col = trim;
        }
      }

      setPixel(buf, size, x, y, col.r, col.g, col.b, 255);
    }
  }

  // Crisp upper-left specular highlight.
  setPixel(buf, size, 12, 10, 255, 255, 255, 255);
  setPixel(buf, size, 13, 10, 255, 255, 255, 255);
  setPixel(buf, size, 12, 11, 255, 255, 255, 255);

  return sharp(buf, { raw: { width: size, height: size, channels: 4 } })
    .png(DETERMINISTIC_PNG_OPTIONS)
    .toBuffer();
}

export async function generatePlaceholderBaseTearBuffer({
  name = "",
  prompt = "",
  quality = 3,
  seed = "",
  keyableBackground = null,
} = {}) {
  const safeQuality =
    Number.isInteger(Number(quality)) && Number(quality) >= 0 && Number(quality) <= 4
      ? Number(quality)
      : 3;

  const digest = hashSeedBytes({
    kind: "base-tear",
    name: String(name || ""),
    prompt: String(prompt || ""),
    quality: safeQuality,
    seed: String(seed ?? ""),
  });

  const qColor = qualityPalette(safeQuality);
  const seedTint = {
    r: 70 + (digest[0] % 175),
    g: 95 + (digest[1] % 150),
    b: 120 + (digest[2] % 135),
  };
  const body = blendColor(qColor, seedTint, 0.55);
  const bright = blendColor(body, { r: 255, g: 255, b: 255 }, 0.5);
  const shadow = shadeColor(body, 0.55);
  const outline = { r: 22, g: 18, b: 30 };

  const size = ICON_SIZE;
  const buf = Buffer.alloc(size * size * 4, 0);

  if (keyableBackground && isPlainObject(keyableBackground)) {
    const bgR = Math.max(0, Math.min(255, Math.round(keyableBackground.r ?? 255)));
    const bgG = Math.max(0, Math.min(255, Math.round(keyableBackground.g ?? 255)));
    const bgB = Math.max(0, Math.min(255, Math.round(keyableBackground.b ?? 255)));
    for (let i = 0; i < buf.length; i += 4) {
      buf[i] = bgR;
      buf[i + 1] = bgG;
      buf[i + 2] = bgB;
      buf[i + 3] = 255;
    }
  }

  const cx = 15.5;
  const cy = 15.5;
  const outerRadius = 11.4;
  const innerRadius = 9.4;

  for (let y = 3; y <= 28; y++) {
    for (let x = 3; x <= 28; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      if (dist > outerRadius) continue;

      if (dist > innerRadius) {
        setPixel(buf, size, x, y, outline.r, outline.g, outline.b, 255);
        continue;
      }

      const highlightDist = Math.hypot(x - 11.5, y - 11.5);
      let col = body;
      if (highlightDist <= 2.3) {
        col = { r: 255, g: 255, b: 255 };
      } else if (highlightDist <= 5.0) {
        col = bright;
      } else if (dx + dy > 5.5) {
        col = shadow;
      }

      setPixel(buf, size, x, y, col.r, col.g, col.b, 255);
    }
  }

  return sharp(buf, { raw: { width: size, height: size, channels: 4 } })
    .png(DETERMINISTIC_PNG_OPTIONS)
    .toBuffer();
}

function buildIconPrompt({ name, prompt, itemType, quality }) {
  const titleText = String(name || "Custom Collectible").trim() || "Custom Collectible";
  const descText = String(prompt || "mysterious relic").trim() || "mysterious relic";
  return (
    `One small pixel art Binding of Isaac ${itemType} collectible icon: ${titleText}. ` +
    `${descText}. Quality ${quality}. Single centered isolated object, bold dark outline, ` +
    `limited palette, pure solid white background, no shadow, no text, no frame, no pedestal, no character.`
  );
}

function buildBaseTearPrompt({ name, prompt, quality }) {
  const titleText = String(name || "Custom Tear").trim() || "Custom Tear";
  const descText = String(prompt || "glowing tear orb").trim() || "glowing tear orb";
  return (
    `Isolated on a huge blank white background, one tiny centered pixel art tear projectile orb for ${titleText}: ` +
    `${descText}. Quality ${quality}. Single isolated teardrop orb, bold dark outline, ` +
    `limited palette, pure solid white background, no spritesheet, no multiple frames, no grid, no text, no shadow.`
  );
}

const ICON_NEGATIVE_PROMPT =
  "text, letters, words, UI, border, frame, character, scenery, room, multiple objects, photorealistic";

const BASE_TEAR_NEGATIVE_PROMPT =
  "spritesheet, sprite sheet, multiple frames, animation sheet, grid, tiles, multiple tears, multiple objects, text, letters, words, UI, border, frame, character, scenery, photorealistic";

async function readLocalEnvOptional(envFilePath) {
  const values = {};
  try {
    const raw = await readFile(envFilePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.trimStart().startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq > 0) {
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim();
        if (key) values[key] = val;
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
  return values;
}

export async function configuredArtBackend(options = {}) {
  const env = await resolveRuntimeEnv(options);
  return String(env.IMAGE_BACKEND || "placeholder").trim().toLowerCase();
}

async function resolveRuntimeEnv(options) {
  if (options.env && isPlainObject(options.env)) {
    return options.env;
  }
  const fileEnv = await readLocalEnvOptional(
    options.envPath || path.join(REPO_ROOT, ".env"),
  );
  return { ...fileEnv, ...process.env };
}

async function requestNebiusImage({
  prompt,
  label,
  seed,
  width = 512,
  height = 512,
  options,
}) {
  if (options.nebiusClient && typeof options.nebiusClient.generateImage === "function") {
    return options.nebiusClient.generateImage({ prompt, width, height, label, seed });
  }

  const env = await resolveRuntimeEnv(options);
  const apiKey = typeof env.NEBIUS_API_KEY === "string" ? env.NEBIUS_API_KEY.trim() : "";
  const model =
    typeof (options.nebiusModel || env.NEBIUS_IMAGE_MODEL) === "string"
      ? String(options.nebiusModel || env.NEBIUS_IMAGE_MODEL).trim()
      : "";

  if (!apiKey) {
    throw new WorkbenchArtError(
      "NEBIUS_API_KEY_MISSING",
      "Nebius image backend requires NEBIUS_API_KEY in your local .env file. Edit .env privately or switch to the placeholder backend.",
    );
  }
  if (!model) {
    throw new WorkbenchArtError(
      "NEBIUS_MODEL_MISSING",
      "Nebius image backend requires NEBIUS_IMAGE_MODEL in your local .env file. Edit .env privately or switch to the placeholder backend.",
    );
  }

  const baseUrl = String(
    options.nebiusBaseUrl || env.NEBIUS_BASE_URL || DEFAULT_NEBIUS_BASE_URL,
  ).replace(/\/$/, "");
  const fetchFn = options.fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new WorkbenchArtError(
      "FETCH_UNAVAILABLE",
      "HTTP fetch implementation is unavailable for the Nebius image backend.",
    );
  }

  let response;
  try {
    response = await fetchFn(`${baseUrl}/images/generations`, {
      signal: AbortSignal.timeout(options.timeoutMs || 120_000),
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        prompt,
        seed,
        response_format: "b64_json",
        response_extension: "png",
        width,
        height,
        num_inference_steps: 4,
      }),
    });
  } catch (error) {
    throw new WorkbenchArtError(
      "NEBIUS_NETWORK_ERROR",
      sanitizeArtErrorMessage(
        `Nebius ${label} request failed: ${error?.message || String(error)}`,
        [apiKey],
      ),
    );
  }

  if (!response.ok) {
    let bodyText = "";
    try {
      bodyText = await response.text();
    } catch {
      bodyText = "";
    }
    const detail = bodyText ? `: ${bodyText.slice(0, 200)}` : "";
    throw new WorkbenchArtError(
      "NEBIUS_HTTP_ERROR",
      sanitizeArtErrorMessage(
        `Nebius ${label} request failed (HTTP ${response.status})${detail}`,
        [apiKey],
      ),
    );
  }

  const payload = await response.json();
  const b64 = payload?.data?.[0]?.b64_json;
  if (typeof b64 !== "string" || b64.length === 0) {
    throw new WorkbenchArtError(
      "NEBIUS_EMPTY_IMAGE",
      `Nebius returned no ${label} image data.`,
    );
  }
  return Buffer.from(b64, "base64");
}

export async function createStillGenerator(backend, options) {
  if (backend === "nebius") {
    return (request) => requestNebiusImage({ ...request, options });
  }
  if (backend !== "comfyui") {
    throw new WorkbenchArtError("UNSUPPORTED_ART_BACKEND", "Unknown still image backend.");
  }
  const client = options.comfyuiClient || null;
  const env = client && options.comfyUrl && options.comfyCheckpoint
    ? {}
    : await resolveRuntimeEnv(options);

  const baseUrl = String(
    options.comfyUrl || env.COMFYUI_URL || DEFAULT_COMFYUI_URL,
  ).replace(/\/$/, "");
  const checkpoint = String(
    options.comfyCheckpoint || env.COMFYUI_CHECKPOINT || "",
  ).trim();

  if (!checkpoint && !client) {
    throw new WorkbenchArtError(
      "COMFYUI_CHECKPOINT_MISSING",
      "ComfyUI backend requires COMFYUI_CHECKPOINT in your local .env file. Configure ComfyUI or switch to the placeholder backend.",
    );
  }

  const assertReady =
    client && typeof client.assertReady === "function"
      ? client.assertReady
      : assertComfyUiReady;
  const generateImage =
    client && typeof client.generateImage === "function"
      ? client.generateImage
      : generateComfyImage;

  try {
    await assertReady(baseUrl);
  } catch (error) {
    throw new WorkbenchArtError(
      "COMFYUI_UNAVAILABLE",
      sanitizeArtErrorMessage(error?.message || `ComfyUI is not running at ${baseUrl}.`),
    );
  }

  const generate = async ({ prompt, negative, seed, guide, editorStill, denoise }) => {
    try {
      return await generateImage({ baseUrl, checkpoint, prompt, negative, seed, guide, width: 512, height: 512,
        ...(editorStill && { editorStill, denoise }) });
    } catch (error) {
      if (error instanceof WorkbenchArtError) throw error;
      throw new WorkbenchArtError(
        "COMFYUI_GENERATION_FAILED",
        sanitizeArtErrorMessage(error?.message || "ComfyUI image generation failed."),
      );
    }
  };
  if (options.refineAnimation ?? env.COMFYUI_ANIMATION_REFINE === "1") {
    generate.refine = async (frames, request) => {
      const { refineFrames } = await import("./animation-motion.mjs");
      return refineFrames(frames, generate, request);
    };
  }
  return generate;
}

export async function generateWorkbenchArt({
  name = "",
  prompt = "",
  itemType = "passive",
  quality = 3,
  hasCustomTears = false,
  backend = "placeholder",
  seed = "",
  onProgress,
  ...options
} = {}) {
  const backendRequested = String(backend || "placeholder").toLowerCase().trim();
  if (!SUPPORTED_ART_BACKENDS.includes(backendRequested)) {
    throw new WorkbenchArtError(
      "UNSUPPORTED_ART_BACKEND",
      `Unsupported art backend ${JSON.stringify(backend)}. Choose one of: ${SUPPORTED_ART_BACKENDS.join(", ")}.`,
    );
  }

  const safeItemType = itemType === "active" ? "active" : "passive";
  const safeQuality =
    Number.isInteger(Number(quality)) && Number(quality) >= 0 && Number(quality) <= 4
      ? Number(quality)
      : 3;
  const customTears = Boolean(hasCustomTears);

  const iconPrompt = buildIconPrompt({
    name,
    prompt,
    itemType: safeItemType,
    quality: safeQuality,
  });
  const tearPrompt = options.tearPrompt
    ? `One isolated centered ${options.tearPrompt}. Solid white background, no shadows or text.`
    : buildBaseTearPrompt({
      name,
      prompt,
      quality: safeQuality,
    });

  let backendUsed = backendRequested;
  let fallbackReason = null;
  let iconBuffer;
  let baseTearBuffer = null;
  let refine;

  const runPlaceholder = async () => {
    onProgress?.("Generating item icon");
    const icon = await generatePlaceholderIconBuffer({
      name,
      prompt,
      itemType: safeItemType,
      quality: safeQuality,
      seed,
    });
    if (customTears) onProgress?.("Generating tear sprite");
    const tear = customTears
      ? await generatePlaceholderBaseTearBuffer({
          name,
          prompt,
          quality: safeQuality,
          seed,
        })
      : null;
    return { icon, tear };
  };

  if (backendRequested === "placeholder") {
    const generated = await runPlaceholder();
    iconBuffer = generated.icon;
    baseTearBuffer = generated.tear;
  } else {
    try {
      const generate = await createStillGenerator(backendRequested, options);
      onProgress?.("Generating item icon");
      const rawIcon = await generate({
        prompt: iconPrompt,
        negative: ICON_NEGATIVE_PROMPT,
        label: "icon",
      });
      iconBuffer = await normalizeIconBuffer(rawIcon, {
        kernel: options.kernel,
        keying: options.keying,
      });
      if (customTears) {
        onProgress?.("Generating tear sprite");
        const rawTear = await generate({
          prompt: tearPrompt,
          negative: BASE_TEAR_NEGATIVE_PROMPT,
          label: "base tear",
        });
        baseTearBuffer = await removeKeyableBackground(rawTear, options.keying || {});
        refine = generate.refine;
      }
    } catch (error) {
      if (options.fallbackToPlaceholder === true) {
        backendUsed = "placeholder";
        fallbackReason = sanitizeArtErrorMessage(error?.message || String(error));
        const generated = await runPlaceholder();
        iconBuffer = generated.icon;
        baseTearBuffer = generated.tear;
      } else {
        throw error;
      }
    }
  }

  const iconSha256 = sha256Hex(iconBuffer);
  const iconResult = {
    buffer: iconBuffer,
    width: ICON_SIZE,
    height: ICON_SIZE,
    sha256: iconSha256,
    dataUrl: `data:image/png;base64,${iconBuffer.toString("base64")}`,
  };

  let tearResult = null;
  if (customTears && baseTearBuffer) {
    const { animateSprite } = await import("./animation-motion.mjs");
    let frames = await animateSprite(baseTearBuffer, { assetClass: "tear", count: 8,
      motion: options.tearMotion, color: tearPrompt.match(/#[0-9a-f]{6}\b/i)?.[0] });
    if (refine) {
      onProgress?.("Refining tear frames");
      try {
        frames = await refine(frames, {
          prompt: tearPrompt, negative: BASE_TEAR_NEGATIVE_PROMPT,
          seed: Number.parseInt(sha256Hex(baseTearBuffer).slice(0, 7), 16),
        });
      } catch {
        onProgress?.("ComfyUI refinement unavailable. Using the original motion frames.");
      }
    }
    const packed = await packAnimatedTearAtlas(frames, {
      templatePath: options.templatePath,
      spritesheetPath: options.spritesheetPath,
      kernel: options.kernel,
    });
    tearResult = {
      baseBuffer: baseTearBuffer,
      atlasBuffer: packed.atlasBuffer,
      anm2Xml: packed.anm2Xml,
      width: packed.width,
      height: packed.height,
      pixelsSha256: packed.pixelsSha256,
      atlasSha256: packed.atlasSha256,
      anm2Sha256: packed.anm2Sha256,
      dataUrl: packed.dataUrl,
      variants: packed.variants,
    };
  }

  return {
    backendRequested,
    backendUsed,
    ...(fallbackReason ? { fallbackReason } : {}),
    icon: iconResult,
    tear: tearResult,
  };
}
