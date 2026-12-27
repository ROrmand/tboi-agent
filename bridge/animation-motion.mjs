import sharp from "sharp";

const tau = 2 * Math.PI;
const size = 128;

// Sample the original on every tick. Padding leaves room for the burst and
// squash/stretch, and a fixed canvas keeps the pivot stationary across frames.
export async function animateSprite(basePng, { assetClass, count, clip, motion, color }) {
  if (!["tear", "projectile", "placed_object", "effect"].includes(assetClass)
      || !Number.isInteger(count) || count < 2 || count > 24) {
    throw new Error("Unsupported animation class or frame count.");
  }
  const source = await sharp(basePng, { limitInputPixels: 4096 ** 2 })
    .toColourspace("srgb").ensureAlpha().png().toBuffer();
  const { data, info } = await sharp(source)
    .trim({ background: "#00000000", threshold: 1 })
    .resize(96, 96, { fit: "contain", background: "#00000000", kernel: "nearest" })
    .raw().toBuffer({ resolveWithObject: true });
  if (info.channels !== 4 || !data.some((v, i) => i % 4 === 3 && v)) {
    throw new Error("Animation source has no visible pixels.");
  }
  if (motion !== undefined && motion !== "default") {
    if (!["fuse", "blast", "puddle", "splash"].includes(motion)) {
      throw new Error("Unsupported animation motion.");
    }
    return drawMotion(data, count, clip, motion, color);
  }
  const burst = assetClass === "effect";
  const placed = assetClass === "placed_object";
  const armed = clip === "Arm";
  const frames = [];
  for (let frame = 0; frame < count; frame++) {
    const t = frame / (burst ? count - 1 : count);
    const phase = tau * t;
    const pulse = Math.sin(phase);
    const scale = burst ? 0.32 + 0.95 * (1 - (1 - t) ** 2) : 1;
    const stretch = placed ? 0.035 : 0.095;
    const sx = scale * (1 + stretch * pulse);
    const sy = scale * (1 - stretch * pulse);
    const alpha = burst ? 1 - 0.88 * t ** 2 : 1;
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++) {
      const dy = (y + 0.5 - size / 2) / sy;
      const ripple = placed ? 2.2 * Math.sin(phase + dy / 11) : 0;
      for (let x = 0; x < size; x++) {
        const dx = (x + 0.5 - size / 2) / sx + ripple;
        const u = Math.floor(48 + dx);
        const v = Math.floor(48 + dy);
        if (u < 0 || u >= 96 || v < 0 || v >= 96) continue;
        const src = (v * 96 + u) * 4;
        if (!data[src + 3]) continue;
        const dst = (y * size + x) * 4;
        // A moving reflection gives even a uniformly coloured drop a readable cycle.
        const light = placed
          ? Math.cos(phase - Math.hypot(dx, dy * 1.6) / 5)
          : Math.cos(phase - (dx + dy) / 14);
        const shine = Math.max(0, light) ** 4 * (armed ? 0.52 : 0.28);
        for (let c = 0; c < 3; c++) {
          const value = data[src + c];
          pixels[dst + c] = Math.round(value + (255 - value) * shine);
        }
        pixels[dst + 3] = Math.round(data[src + 3] * alpha);
      }
    }
    frames.push(await sharp(pixels, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer());
  }
  return frames;
}

// Take a midtone from visible pixels so outlines and glints don't dominate.
function motionPalette(data, color) {
  const colors = [];
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3]) colors.push([data[i], data[i + 1], data[i + 2]]);
  }
  const brightness = ([r, g, b]) => r + g + b;
  colors.sort((a, b) => brightness(a) - brightness(b));
  const body = /^#[0-9a-f]{6}$/i.test(color) ? [...Buffer.from(color.slice(1), "hex")] : colors[Math.floor(colors.length * 0.6)];
  const tint = (target, amount) => body.map(c => Math.round(c + (target - c) * amount));
  return { ink: tint(0, 0.82), shadow: tint(0, 0.46), body, light: tint(255, 0.62), hot: tint(255, 0.94) };
}

async function drawMotion(data, count, clip, motion, color) {
  const { ink, shadow, body, light, hot } = motionPalette(data, color);
  const drying = motion === "puddle" && clip === "Arm";
  const looping = motion === "fuse" || (motion === "puddle" && !drying);
  const frames = [];
  for (let frame = 0; frame < count; frame++) {
    const t = frame / (looping ? count : count - 1);
    const phase = tau * t;
    const alpha = looping ? 255 : Math.round(255 * (1 - 0.88 * t ** 3));
    const pixels = Buffer.alloc(32 * 32 * 4);
    // Coordinates relative to the centre of the guide, in game-sized pixels.
    function oval(cx, cy, rx, ry, color) {
      cx += 15.5;
      cy += 15.5;
      for (let y = Math.ceil(cy - ry); y <= cy + ry; y++) {
        for (let x = Math.ceil(cx - rx); x <= cx + rx; x++) {
          if (x < 0 || x >= 32 || y < 0 || y >= 32) continue;
          if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) {
            pixels.set([...color, alpha], (32 * y + x) * 4);
          }
        }
      }
    }
    function drop(x, y, r) {
      oval(x, y, r, r, ink);
      oval(x, y, r - 0.8, r - 0.8, body);
      oval(x - r * 0.25, y - r * 0.3, 0.8, 0.8, light);
    }

    if (motion === "fuse") {
      const dx = Math.sin(phase), dy = -Math.cos(phase);
      const bend = 2 + Math.sin(phase * 3);
      const x = 12 * dx - bend * dy, y = 12 * dy + bend * dx;
      for (let i = 0; i <= 5; i++) {
        oval((7 + i) * dx - bend * dy * i / 5, (7 + i) * dy + bend * dx * i / 5, 1.2, 1.2, ink);
      }
      oval(dx * 7, dy * 7, 3, 3, ink);
      oval(dx * 7, dy * 7, 2, 2, body);
      oval(-dx, -dy, 9, 9, ink);
      oval(-dx, -dy, 7.7, 7.7, shadow);
      oval(-dx - 1, -dy - 1, 6.2, 6.2, body);
      oval(-dx - 3, -dy - 4, 2.2, 1.3, light);
      const spark = frame % 2 ? 2 : 3;
      oval(x, y, spark, 0.85, [255, 149, 44]);
      oval(x, y, 0.85, spark, [255, 149, 44]);
      oval(x, y, 1.35, 1.35, hot);
    } else if (motion === "puddle") {
      const scale = drying ? 1 - 0.82 * t : 1;
      const wave = Math.sin(phase);
      for (const [inset, color] of [[0, ink], [1, shadow], [2, body]]) {
        oval(0, -inset * 0.35, (12 + wave - inset) * scale, (5.6 - inset) * scale, color);
        oval(-8 * scale, 2 * scale, (6 - inset) * scale, (3.4 - inset) * scale, color);
        oval(9 * scale, -scale, (5 - inset) * scale, (3.6 - inset) * scale, color);
      }
      oval(-4 * scale, 2 * scale, 3 * scale, 0.8 * scale, light);
      for (const [i, x] of [-7, 1, 6].entries()) {
        const age = (t + i / 3) % 1;
        const r = 2.6 * Math.sin(Math.PI * age) * scale;
        if (r > 1) drop(x * scale, (i - 2 - 3 * age) * scale, r);
      }
    } else if (motion === "blast") {
      const radius = 2 + 10 * (1 - (1 - t) ** 2);
      for (let i = 0; i < 10; i++) {
        const a = tau * i / 10 + t * 0.24;
        const x = radius * Math.cos(a), y = radius * Math.sin(a);
        if (i % 2) {
          drop(x, y, 2.5 - t);
        } else {
          const r = 2 + 2.5 * Math.sin(Math.PI * t);
          oval(x, y, r, r, shadow);
          oval(x, y - 0.5, r - 0.7, r - 0.7, t < 0.4 ? light : body);
        }
      }
      if (t < 0.5) {
        const flash = 3 + 10 * Math.sin(t * tau);
        oval(0, 0, flash, flash * 0.33, hot);
        oval(0, 0, flash * 0.33, flash, hot);
        oval(0, 0, flash * 0.6, flash * 0.6, hot);
      }
    } else {
      // A low impact ring and a fan of droplets on separate ballistic arcs.
      if (t < 0.75) {
        oval(0, 2, 4 + 13 * t, 3, shadow);
        oval(0, 1, 4 + 13 * t, 2, light);
        oval(0, 1, 2 + 13 * t, 1, body);
      }
      for (let i = -3; i <= 3; i++) {
        const height = 14 - 3 * Math.abs(i) - (i % 2);
        const age = t * (0.95 + 0.06 * Math.abs(i));
        drop(i * (1 + 3.4 * t), 1 - height * 4 * age * (1 - age) + 6 * age ** 2, 2.6 - t);
      }
    }
    frames.push(await sharp(pixels, { raw: { width: 32, height: 32, channels: 4 } })
      .resize(size, size, { kernel: "nearest" }).png().toBuffer());
  }
  return frames;
}

// Keep the guide silhouette and opacity. Denoising should only add surface detail.
export async function refineFrames(frames, generate, request) {
  const result = [];
  for (const frame of frames) {
    const { width, height } = await sharp(frame).metadata();
    const mask = await sharp(frame).extractChannel("alpha").raw().toBuffer();
    const guide = await sharp(frame).removeAlpha()
      .resize(512, 512, { kernel: "nearest" }).png().toBuffer();
    const rendered = await generate({ ...request, guide });
    const rgb = await sharp(rendered, { limitInputPixels: 4096 ** 2 })
      .toColourspace("srgb").removeAlpha().resize(width, height, { kernel: "nearest" })
      .raw().toBuffer();
    result.push(await sharp(rgb, { raw: { width, height, channels: 3 } })
      .joinChannel(mask, { raw: { width, height, channels: 1 } }).png().toBuffer());
  }
  return result;
}
