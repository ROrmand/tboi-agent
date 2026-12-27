import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { assertValidItemSpec, PACKAGE_FILES } from "./item-package.mjs";
import { parseXmlDocument } from "./item-validate.mjs";

const child = (parent, tag) => parent?.children.find(node => node.tag === tag);

// Use the packed layer track, never the root transform or paths embedded in XML.
export async function renderAssetPreview(atlasBuffer, anm2Xml, animationName) {
  const image = sharp(atlasBuffer, { limitInputPixels: 256 * 416 });
  const { format, width, height } = await image.metadata();
  if (format !== "png") throw new Error("Expected a PNG atlas");
  if ((height === 64 && width === 256) || (height === 32 && [32, 64, 128].includes(width))) {
    return atlasBuffer; // v1 sheets stay static.
  }
  if (!(height === 416 && width === 256 || height === 32 && [256, 384, 768].includes(width))) {
    throw new Error("Unexpected preview atlas dimensions");
  }
  const { root } = parseXmlDocument(anm2Xml);
  const animations = child(root, "Animations");
  const name = animationName ?? animations?.attrs.DefaultAnimation;
  const clip = animations?.children.find(node => node.tag === "Animation" && node.attrs.Name === name);
  const track = child(child(clip, "LayerAnimations"), "LayerAnimation");
  if (root?.tag !== "AnimatedActor" || child(root, "Info")?.attrs.Fps !== "30" ||
      track?.attrs.LayerId !== "0" || ![8, 12].includes(track.children.length) ||
      !["true", "false"].includes(clip.attrs.Loop)) {
    throw new Error("Invalid preview animation");
  }

  const pixels = await image.ensureAlpha().raw().toBuffer();
  const raw = { width: 32, height: 32 * track.children.length, pageHeight: 32, channels: 4 };
  const pages = Buffer.alloc(raw.height * 32 * 4);
  let ticks = 0;
  const delay = track.children.map(({ tag, attrs }, index) => {
    const x = Number(attrs.XCrop), y = Number(attrs.YCrop), duration = Number(attrs.Delay);
    if (tag !== "Frame" || attrs.Width !== "32" || attrs.Height !== "32" ||
        !(x >= 0 && x < width && x % 32 === 0 && y >= 0 && y < height && y % 32 === 0) ||
        ![1, 2].includes(duration)) throw new Error("Invalid preview frame");
    for (let row = 0; row < 32; row++) {
      const offset = ((y + row) * width + x) * 4;
      pixels.copy(pages, (index * 32 + row) * 128, offset, offset + 128);
    }
    // Round cumulative deadlines to keep 30 fps without per-frame drift.
    const start = Math.round(ticks * 1000 / 30);
    ticks += duration;
    return Math.round(ticks * 1000 / 30) - start;
  });
  return sharp(pages, { raw }).webp({ lossless: true, delay, loop: clip.attrs.Loop === "true" ? 0 : 1 }).toBuffer();
}

export async function assetPreviewDataUrl(atlas, xml, name) {
  const buffer = await renderAssetPreview(atlas, xml, name);
  return `data:image/${buffer === atlas ? "png" : "webp"};base64,${buffer.toString("base64")}`;
}

export async function readAssetPreviews(directory, spec) {
  assertValidItemSpec(spec);
  async function previews(id, atlas, anm2) {
    const png = await readFile(path.join(directory, atlas));
    const xml = await readFile(path.join(directory, anm2), "utf8");
    const dataUrl = await assetPreviewDataUrl(png, xml);
    if (id === "placed_object" && dataUrl.startsWith("data:image/webp;")) {
      return [{ id: "placed_object_idle", dataUrl },
        { id: "placed_object_arm", dataUrl: await assetPreviewDataUrl(png, xml, "Arm") }];
    }
    return [{ id, dataUrl }];
  }
  const result = {};
  if (spec.hasCustomTears) {
    const [tear] = await previews("tear", spec.tearAssets?.atlas ?? PACKAGE_FILES.TEAR_ATLAS,
      spec.tearAssets?.anm2 ?? PACKAGE_FILES.TEAR_ANM2);
    result.tearDataUrl = tear.dataUrl;
  }
  if (spec.effectAssets?.length) {
    result.effectPreviews = (await Promise.all(spec.effectAssets.map(
      ({ id, atlas, anm2 }) => previews(id, atlas, anm2)))).flat();
  }
  return result;
}
