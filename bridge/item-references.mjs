import sharp from "sharp";

const maxBytes = 5 * 1024 * 1024;
const maxPixels = 25_000_000;

function animatedPng(buffer) {
  for (let offset = 8; offset + 12 <= buffer.length; offset += 12 + buffer.readUInt32BE(offset)) {
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
  }
  return false;
}

// A small palette-indexed sketch keeps shape and color available to text-only models.
async function sketch(image) {
  const { data, info } = await image.clone().resize(16, 16, { fit: "inside" })
    .toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const palette = [];
  const rows = [];
  for (let y = 0; y < info.height; y++) {
    let row = "";
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * 4;
      if (data[i + 3] < 64) {
        row += ".";
        continue;
      }
      const rgb = data.subarray(i, i + 3);
      let nearest = 0;
      let distance = Infinity;
      palette.forEach((color, index) => {
        const delta = rgb.reduce((sum, value, channel) => sum + (value - color[channel]) ** 2, 0);
        if (delta < distance) {
          nearest = index;
          distance = delta;
        }
      });
      if (distance > 3600 && palette.length < 10) nearest = palette.push(rgb) - 1;
      row += nearest;
    }
    rows.push(row);
  }
  if (!palette.length) throw new Error("Empty picture");
  return { palette: palette.map(rgb => "#" + rgb.toString("hex")), rows };
}

export async function prepareReferences(values = []) {
  if (!Array.isArray(values) || values.length > 4) throw new Error("Attach up to four pictures.");
  const pictures = [];
  for (const value of values) {
    try {
      if (typeof value !== "string" || value.length > 4 * Math.ceil(maxBytes / 3) + 24) throw new Error();
      const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
      if (!match) throw new Error();
      const buffer = Buffer.from(match[2], "base64");
      if (buffer.length > maxBytes || buffer.toString("base64") !== match[2]) throw new Error();
      const image = sharp(buffer, { limitInputPixels: maxPixels, failOn: "warning" });
      const meta = await image.metadata();
      if (meta.format !== match[1] || meta.pages > 1 || (meta.format === "png" && animatedPng(buffer))) {
        throw new Error();
      }
      // Re-encode before sending or storing anything. This strips EXIF and other metadata.
      const resized = await image.rotate().resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 90 }).toBuffer();
      const clean = sharp(resized);
      const thumb = await clean.clone().resize(192, 192, { fit: "inside", withoutEnlargement: true }).webp().toBuffer();
      pictures.push({
        url: "data:image/webp;base64," + resized.toString("base64"),
        thumbnail: "data:image/webp;base64," + thumb.toString("base64"),
        sketch: await sketch(clean),
      });
    } catch {
      throw new Error("Use a valid, still PNG, JPEG or WebP picture up to 5 MiB and 25 megapixels.");
    }
  }
  return pictures;
}
