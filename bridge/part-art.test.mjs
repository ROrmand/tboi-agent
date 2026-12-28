import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { generatePartArt, partArtHash } from "./part-art.mjs";

const wheel = {
  id: "wheel", role: "overlay", size: [64, 64], description: "A brass roulette wheel",
  slots: { red: 0, black: 180, green: 300 },
};
const ball = { id: "ball", role: "attached", size: [16, 16], description: "Ivory ball" };
const flash = { id: "payout_flash", role: "burst", size: [48, 48], description: "Gold starburst" };
const plan = {
  item: { name: "Casino Wheel", type: "active", description: "Take a chance" },
  style: { palette: ["#251b22", "#c33537", "#26935c", "#eab651", "#fff4d7"], description: "Warm brass rims" },
  parts: [wheel, ball, flash],
};

async function readSprite(buffer, [width, height]) {
  assert.ok(Buffer.isBuffer(buffer));
  const image = sharp(buffer);
  const meta = await image.metadata();
  assert.deepEqual([meta.format, meta.width, meta.height, meta.channels], ["png", width, height, 4]);
  const pixels = await image.raw().toBuffer();
  return (x, y) => {
    const i = (y * width + x) * 4;
    return [...pixels.subarray(i, i + 4)];
  };
}

test("casino placeholders and generic parts are crisp, deterministic and reroll independently", async () => {
  const charm = { id: "charm", role: "world", size: [29, 17], description: "Gem" };
  for (const part of [...plan.parts, null, charm]) {
    const input = { plan, part, artBackend: "placeholder" };
    const buffer = await generatePartArt(input);
    const size = part?.size ?? [32, 32];
    const at = await readSprite(buffer, size);
    assert.equal(at(0, 0)[3], 0);
    const [r, g, b, alpha] = at(Math.floor(size[0] / 2), Math.floor(size[1] / 2));
    assert.equal(alpha, 255);
    if (part === ball || part === flash) assert.ok(Math.min(r, g, b) > 200);
    assert.deepEqual(await generatePartArt(input), buffer);
    const reroll = { ...input, seed: "reroll-1" };
    const variant = await generatePartArt(reroll);
    assert.notDeepEqual(variant, buffer);
    assert.deepEqual(await generatePartArt(reroll), variant);
    assert.equal(partArtHash(input), partArtHash(reroll));
  }
  const generic = { ...plan, parts: [ball] };
  await readSprite(await generatePartArt({ plan: generic, part: null }), [32, 32]);
});

test("named roulette pockets sit on the ball orbit clockwise from twelve", async () => {
  for (const slots of [wheel.slots, { red: 90, black: 270, green: 30 }]) {
    const at = await readSprite(await generatePartArt({ plan, part: { ...wheel, slots } }), wheel.size);
    for (const [name, degrees] of Object.entries(slots)) {
      const angle = degrees * Math.PI / 180;
      const [r, g, b, a] = at(Math.floor(32 + 24 * Math.sin(angle)), Math.floor(32 - 24 * Math.cos(angle)));
      assert.equal(a, 255);
      if (name === "red") assert.ok(r > g * 2 && r > b * 2);
      if (name === "black") assert.ok(Math.max(r, g, b) < 80);
      if (name === "green") assert.ok(g > r * 2 && g > b);
    }
  }
});

test("only the selected source's visual inputs invalidate its hash", () => {
  const edited = {
    ...plan, effects: [{ kind: "heal", params: { amount: 2 } }], layout: { wheel: [5, 6] },
    sequences: [{ duration: 30 }], parts: [wheel, { ...ball, description: "Marble" }, flash],
  };
  const hash = partArtHash({ plan, part: wheel });
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(hash, partArtHash({ plan: edited, part: {
    ...wheel, locked: true, source: "generated", clips: [], pivot: [20, 20],
    slots: { green: 300, red: 0, black: 180 },
  } }));
  assert.equal(partArtHash({ plan, part: null }), partArtHash({ plan: edited, part: null }));
  for (const patch of [{ description: "Silver" }, { size: [32, 32] }, { slots: { red: 45 } }]) {
    assert.notEqual(hash, partArtHash({ plan, part: { ...wheel, ...patch } }));
  }
  assert.notEqual(hash, partArtHash({ plan, part: wheel, artBackend: "nebius" }));
  const restyled = { ...plan, style: { ...plan.style, palette: ["#000000"] } };
  assert.notEqual(hash, partArtHash({ plan: restyled, part: wheel }));
});

test("ComfyUI and Nebius each request a single still, key the background and fit without stretching", async () => {
  const still = await sharp({ create: { width: 64, height: 64, channels: 4, background: "white" } })
    .composite([{ input: { create: { width: 8, height: 8, channels: 4, background: "red" } } }])
    .png().toBuffer();
  for (const artBackend of ["comfyui", "nebius"]) {
    const requests = [], progress = [];
    const client = {
      async assertReady() {},
      async generateImage(request) {
        requests.push(request);
        return still;
      },
    };
    const options = { env: {}, [artBackend + "Client"]: client };
    const input = { plan, artBackend, options, onProgress: message => progress.push(message) };
    const part = { ...wheel, size: [40, 20] };
    const at = await readSprite(await generatePartArt({ ...input, part }), part.size);
    assert.equal(at(9, 10)[3], 0);
    assert.deepEqual(at(10, 10), [255, 0, 0, 255]);
    assert.equal(at(30, 10)[3], 0);
    assert.equal(requests.length, 1);
    assert.match(requests[0].prompt, /brass roulette wheel.*green 300.*Warm brass rims.*#c33537/);
    assert.doesNotMatch(requests[0].prompt, /Ivory ball/);
    await generatePartArt({ ...input, part, seed: 123 });
    assert.ok(Number.isSafeInteger(requests[0].seed));
    assert.notEqual(requests[1].seed, requests[0].seed);
    const icon = await readSprite(await generatePartArt({ ...input, part: null }), [32, 32]);
    assert.equal(icon(1, 16)[3], 0);
    assert.equal(icon(2, 16)[3], 255);
    assert.match(requests[2].prompt, /collectible icon for Casino Wheel/);
    assert.deepEqual(progress, ["Generating wheel sprite", "Generating wheel sprite", "Generating item icon"]);
  }
});

test("invalid requests and unusable images fail without a retry or silent fallback", async () => {
  const input = { plan, part: ball };
  await assert.rejects(generatePartArt({ ...input, artBackend: "other" }), { code: "UNSUPPORTED_ART_BACKEND" });
  for (const size of [[7, 16], [16, 129], [8.5, 8], [8]]) {
    await assert.rejects(generatePartArt({ plan, part: { ...ball, size } }), { code: "INVALID_PART_SIZE" });
  }
  const empty = await sharp({ create: { width: 16, height: 16, channels: 4, background: "white" } })
    .png().toBuffer();
  let calls = 0;
  const options = { nebiusClient: { async generateImage() { calls++; return empty; } } };
  await assert.rejects(generatePartArt({ ...input, artBackend: "nebius", options }), { code: "EMPTY_PART_SPRITE" });
  assert.equal(calls, 1);
});
