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
  const gameplay = { ...plan, item: { ...plan.item, description: "Gain coins", quality: 4, type: "passive" } };
  for (const part of [null, wheel]) {
    assert.equal(partArtHash({ plan, part }), partArtHash({ plan: gameplay, part }));
  }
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

function scene(shapes) {
  return sharp(Buffer.from(`<svg width="64" height="64" xmlns="http://www.w3.org/2000/svg">
    <rect width="64" height="64" fill="white"/>${shapes}</svg>`)).png().toBuffer();
}
const disc = '<circle cx="32" cy="32" r="24" fill="red"/>';

test("ComfyUI and Nebius share an item seed, isolate briefs and fit round subjects", async () => {
  const still = await scene(disc);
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
    assert.equal(at(10, 10)[3], 0);
    assert.deepEqual(at(11, 10), [37, 27, 34, 255]);
    assert.deepEqual(at(12, 10), [195, 53, 55, 255]);
    assert.equal(at(29, 10)[3], 0);
    assert.equal(at(11, 1)[3], 0);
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
    assert.doesNotMatch(requests[2].prompt, /Take a chance|active|Ivory ball|Gold starburst/);
    assert.deepEqual(progress, ["Generating wheel sprite", "Generating wheel sprite", "Generating item icon"]);
    await generatePartArt({ ...input, part: ball });
    await generatePartArt({ ...input, part: flash });
    assert.match(requests[3].prompt, /Ivory ball/);
    assert.doesNotMatch(requests[3].prompt, /wheel|slots/i);
    for (const request of requests.slice(2)) assert.equal(request.seed, requests[0].seed);
    const directed = { ...plan, style: { ...plan.style, description: plan.style.description + " Icon only: Enamel rim" } };
    for (const part of [null, wheel]) await generatePartArt({ ...input, plan: directed, part });
    assert.match(requests[5].prompt, /Enamel rim/);
    assert.equal(requests[6].prompt, requests[0].prompt.replace("40x20", "64x64"));
    assert.equal(requests[6].seed, requests[0].seed);
    for (const i of [0, 2, 3, 4]) {
      if (artBackend === "comfyui") {
        const meta = await sharp(requests[i].guide).metadata();
        assert.deepEqual([meta.width, meta.height], [512, 512]);
        assert.equal(requests[i].editorStill, true);
        assert.equal(requests[i].denoise, 0.42);
      } else assert.equal(requests[i].guide, undefined);
    }
  }
});

test("invalid requests fail immediately and empty images fail after a single retry", async () => {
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
  assert.equal(calls, 2);
});

test("quality retries once with progress, a fresh seed and no network retries", async () => {
  const seeds = [], progress = [];
  const square = await scene('<rect x="8" y="8" width="48" height="48"/>');
  const client = { async generateImage({ seed }) {
    seeds.push(seed);
    return seeds.length === 1 ? square : scene(disc);
  } };
  const input = { plan, part: ball, artBackend: "nebius", options: { nebiusClient: client },
    onProgress: message => progress.push(message) };
  await readSprite(await generatePartArt(input), ball.size);
  assert.equal(seeds.length, 2);
  assert.notEqual(seeds[0], seeds[1]);
  assert.match(progress[1], /Retrying ball.*circle/);
  for (const [shape, reason] of [
    ['<rect x="0" y="20" width="20" height="20"/>', /touches the frame/],
    ['<rect x="10" y="20" width="2" height="2"/>', /too little/],
    ['<rect x="10" y="20" width="40" height="12"/>', /round subject/],
  ]) {
    client.generateImage = () => scene(shape);
    await assert.rejects(generatePartArt(input), error => {
      assert.match(error.message, reason);
      assert.match(error.message, /ball.*two attempts.*regenerate/);
      return true;
    });
  }
  let calls = 0;
  client.generateImage = async () => { calls++; throw new Error("offline"); };
  await assert.rejects(generatePartArt(input), /offline/);
  assert.equal(calls, 1);
});

test("a fragmented texture gets one guided ComfyUI retry for a single object", async () => {
  const requests = [];
  const part = { ...flash, role: "world", id: "gem", description: "A green emerald" };
  const options = { env: {}, comfyuiClient: {
    async assertReady() {},
    generateImage(request) {
      requests.push(request);
      return requests.length === 1
        ? scene([5, 23, 41].map(x => `<rect x="${x}" y="10" width="12" height="16"/>`).join(""))
        : scene(disc);
    },
  } };
  await generatePartArt({ plan, part, artBackend: "comfyui", options });
  assert.equal(requests.length, 2);
  assert.match(requests[0].prompt, /single isolated object.*green emerald/);
  assert.ok(Buffer.isBuffer(requests[0].guide));
  assert.ok(Buffer.isBuffer(requests[1].guide));
  assert.equal(requests[1].denoise, 0.91);
});

test("isolated specks are removed, burst sparks survive and output uses only opaque palette colors", async () => {
  const still = await scene('<rect x="20" y="20" width="24" height="24" fill="orange"/>' +
    '<rect x="5" y="5" width="5" height="5" fill="blue"/><rect x="62" y="2" width="1" height="1"/>');
  const options = { nebiusClient: { generateImage: () => still } };
  for (const part of [flash, { ...flash, role: "world" }]) {
    const at = await readSprite(await generatePartArt({ plan, part, artBackend: "nebius", options }), part.size);
    assert.equal(at(2, 2)[3], 255);
    assert.equal(at(12, 12)[3], part === flash ? 0 : 255);
    assert.equal(at(45, 45)[3], 255);
    for (let y = 0; y < 48; y++) {
      for (let x = 0; x < 48; x++) {
        const pixel = at(x, y);
        const alpha = pixel.pop();
        if (alpha === 0) assert.deepEqual(pixel, [0, 0, 0]);
        else {
          assert.equal(alpha, 255);
          assert.ok(plan.style.palette.includes("#" + Buffer.from(pixel).toString("hex")));
        }
      }
    }
  }
});
