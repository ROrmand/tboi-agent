import { createHash } from "node:crypto";
import sharp from "sharp";
import { validateAssetTemplate } from "./asset-templates.mjs";
import {
  DETERMINISTIC_PNG_OPTIONS,
  removeKeyableBackground,
} from "./workbench-art.mjs";

const FRAME_ATTRS =
  'Visible="true" RedTint="255" GreenTint="255" BlueTint="255" AlphaTint="255" RedOffset="0" GreenOffset="0" BlueOffset="0" Rotation="0" Interpolated="false"';

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function escapeXmlAttr(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function frameBounds(image, index) {
  // Use alpha alone so opaque corner pixels and one-pixel sprites survive cropping.
  const { data, info: { width, height } } = await sharp(image)
    .extractChannel("alpha").raw().toBuffer({ resolveWithObject: true });
  let left = width, top = height, right = -1, bottom = -1;
  for (let i = 0; i < data.length; i++) {
    if (!data[i]) continue;
    const x = i % width;
    const y = Math.floor(i / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = y;
  }
  if (right < 0) throw new Error(`Frame ${index} is empty after background removal.`);
  return { left, right, top, bottom, width, height };
}

async function sequenceBounds(frames) {
  const bounds = await frameBounds(frames[0], 0);
  for (let i = 1; i < frames.length; i++) {
    const next = await frameBounds(frames[i], i);
    if (bounds.width !== next.width || bounds.height !== next.height) {
      throw new Error(`Frame ${i} must match the aligned sequence dimensions.`);
    }
    bounds.left = Math.min(bounds.left, next.left);
    bounds.top = Math.min(bounds.top, next.top);
    bounds.right = Math.max(bounds.right, next.right);
    bounds.bottom = Math.max(bounds.bottom, next.bottom);
  }
  return bounds;
}

async function fitFrame(buffer, template, index, sharedBounds) {
  const keyed = sharedBounds ? buffer : await removeKeyableBackground(buffer);
  const { left, right, top, bottom } = sharedBounds ?? await frameBounds(keyed, index);
  const fitted = await sharp(keyed)
    .extract({ left, top, width: right - left + 1, height: bottom - top + 1 })
    .resize(template.fitWidth, template.fitHeight, {
      fit: "inside",
      kernel: "nearest",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (!fitted.data.some((value, i) => i % 4 === 3 && value)) {
    throw new Error(`Frame ${index} is empty after resizing.`);
  }
  return fitted;
}

export function buildAnm2(template, id, cells) {
  const { cellWidth, cellHeight, pivotX, pivotY } = template;
  const animations = template.animations.map(({ name, loop, frames }) => {
    const duration = frames.reduce((total, frame) => total + frame.delay, 0);
    const layers = frames.map(({ index, delay }) => {
      if (!Number.isInteger(index) || !cells[index]) {
        throw new Error(`Animation ${name} references an invalid cell.`);
      }
      const { x, y } = cells[index];
      return `          <Frame XPosition="0" YPosition="0" XPivot="${pivotX}" YPivot="${pivotY}" ` +
        `XCrop="${x}" YCrop="${y}" Width="${cellWidth}" Height="${cellHeight}" ` +
        `XScale="100" YScale="100" Delay="${delay}" ${FRAME_ATTRS}/>`;
    });
    return `    <Animation Name="${escapeXmlAttr(name)}" FrameNum="${duration}" Loop="${loop}">
      <RootAnimation>
        <Frame XPosition="0" YPosition="0" XScale="100" YScale="100" Delay="${duration}" ${FRAME_ATTRS}/>
      </RootAnimation>
      <LayerAnimations>
        <LayerAnimation LayerId="0" Visible="true">
${layers.join("\n")}
        </LayerAnimation>
      </LayerAnimations>
      <NullAnimations/>
      <Triggers/>
    </Animation>`;
  });
  return `<AnimatedActor>
  <Info CreatedBy="tboi-agent-workbench" Version="1" Fps="${template.fps}"/>
  <Content>
    <Spritesheets>
      <Spritesheet Path="${id}.png" Id="0"/>
    </Spritesheets>
    <Layers>
      <Layer Name="${id}" Id="0" SpritesheetId="0"/>
    </Layers>
    <Nulls/>
    <Events/>
  </Content>
  <Animations DefaultAnimation="${escapeXmlAttr(template.defaultAnimation)}">
${animations.join("\n")}
  </Animations>
</AnimatedActor>
`;
}

export async function packAssetFrames({ template, frames, id } = {}) {
  if (!template || typeof template !== "object") {
    throw new Error("Template is required.");
  }
  if (id !== template.assetClass || !["projectile", "placed_object", "effect"].includes(id)) {
    throw new Error("Asset id must match the template class.");
  }
  const animated = template.templateId?.endsWith("_v2");
  if (animated) validateAssetTemplate(template);
  const { columns, rows, cellWidth, cellHeight } = template;
  const count = columns * rows;
  if (!Array.isArray(frames) || frames.length !== count) {
    throw new Error(`Expected ${count} frames for ${id}.`);
  }
  const cells = Array.from({ length: count }, (_, i) => ({
    x: (i % columns) * cellWidth,
    y: Math.floor(i / columns) * cellHeight,
  }));
  const anm2Xml = buildAnm2(template, id, cells);
  const width = columns * cellWidth;
  const height = rows * cellHeight;
  const pixels = Buffer.alloc(width * height * 4);
  // Motion frames are already transparent and share a canvas across clips.
  const sharedBounds = animated ? await sequenceBounds(frames) : null;
  for (const [index, cell] of cells.entries()) {
    const { data, info } = await fitFrame(frames[index], template, index, sharedBounds);
    const x = cell.x + Math.floor((cellWidth - info.width) / 2);
    const y = cell.y + Math.floor((cellHeight - info.height) / 2);
    const stride = info.width * 4;
    for (let row = 0; row < info.height; row++) {
      data.copy(pixels, ((y + row) * width + x) * 4, row * stride, (row + 1) * stride);
    }
  }
  const atlasBuffer = await sharp(pixels, { raw: { width, height, channels: 4 } })
    .png(DETERMINISTIC_PNG_OPTIONS).toBuffer();
  return {
    atlasBuffer,
    anm2Xml,
    hashes: { pixels: sha256(pixels), atlas: sha256(atlasBuffer), anm2: sha256(anm2Xml) },
  };
}
