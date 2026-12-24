import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { createHttpModelComplete } from "./item-author.mjs";
import { inferItemIntent } from "./item-intent.mjs";
import { prepareReferences } from "./item-references.mjs";

async function picture(format) {
  const bytes = await sharp({ create: { width: 1200, height: 600, channels: 3, background: "#bb2244" } })
    .withMetadata().toFormat(format).toBuffer();
  return "data:image/" + format + ";base64," + bytes.toString("base64");
}

test("pictures are bounded, stripped of metadata and converted to previews and sketches", async () => {
  const inputs = await Promise.all(["jpeg", "webp", "png"].map(picture));
  const pictures = await prepareReferences(inputs);
  assert.equal(pictures.length, 3);
  for (const { url, thumbnail, sketch } of pictures) {
    const inspect = value => sharp(Buffer.from(value.split(",")[1], "base64")).metadata();
    const meta = await inspect(url);
    assert.equal(meta.width, 1024);
    assert.equal(meta.exif, undefined);
    assert.equal((await inspect(thumbnail)).width, 192);
    assert.equal(sketch.rows.length, 8);
    assert.equal(sketch.rows[0].length, 16);
    assert.match(sketch.palette[0], /^#[0-9a-f]{6}$/);
  }
});

test("rejects invalid, remote, mislabeled and oversized attachments", async () => {
  const png = await picture("png");
  for (const input of [null, "file", Array(5).fill(png), ["https://example.org/1.png"],
    [png.replace("image/png", "image/jpeg")], ["data:image/png;base64,AAAA"],
    ["data:image/png;base64," + "A".repeat(7000000)]]) {
    await assert.rejects(prepareReferences(input), /picture/);
  }
});

test("vision sends resized pictures only for intent, text models receive sketches", async () => {
  const pictures = await prepareReferences([await picture("png")]);
  for (const vision of [true, false]) {
    const requests = [];
    const modelClient = createHttpModelComplete({
      env: vision ? { WORKBENCH_VISION_MODEL: "test-vision" } : {},
      model: "text-only", apiKey: "offline-test",
      fetchImpl: async (_, { body }) => {
        requests.push(JSON.parse(body));
        const draft = await inferItemIntent({ message: "Damage up" });
        if (requests.length === 1) draft.artDirection = "Crimson gem";
        return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(draft) } }] }) };
      },
    });
    const previous = await inferItemIntent({ message: "Damage up", modelClient, pictures, maxOutputTokens: 32768 });
    assert.equal(requests[0].max_tokens, 32768);
    const next = await inferItemIntent({ message: "Make it stronger", previous, modelClient });
    assert.equal(next.artDirection, "Crimson gem");
    const content = requests[0].messages[1].content;
    assert.equal(requests[0].model, vision ? "test-vision" : "text-only");
    if (vision) assert.equal(content[1].image_url.url, pictures[0].url);
    assert.ok((vision ? content[0].text : content).includes(pictures[0].sketch.palette[0]));
    assert.equal(requests[1].model, "text-only");
    assert.ok(!JSON.stringify(requests[1]).includes("base64"));
  }
});
