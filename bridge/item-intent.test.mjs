import assert from "node:assert/strict";
import test from "node:test";
import { inferItemIntent } from "./item-intent.mjs";

const spike = "Place it in the middle like the Spike in Valorant. A big pulse from where I planted it can instantly kill you.";

test("sparse titles imply specific tear behavior and asset needs", async () => {
  for (const [message, effect, mechanic] of [
    ["Arched Shot", "arched_shot", /in an arc/i],
    ["Wall Spark", "wall_spark", /wall impact/i],
  ]) {
    const intent = await inferItemIntent({ message });
    assert.equal(intent.effect, effect);
    assert.equal(intent.itemType, "passive");
    assert.equal(intent.charges, 0);
    assert.equal(intent.hasCustomTears, true);
    assert.match(intent.gameplaySummary, mechanic);
    assert.ok(intent.artNeeds.includes("tear"));
  }
});

test("lethal planted pulse keeps origin, risk, animation and active charges through revisions", async () => {
  const previous = await inferItemIntent({ message: spike });
  assert.equal(previous.effect, "planted_pulse");
  assert.equal(previous.itemType, "active");
  assert.equal(previous.quality, 4);
  assert.equal(previous.charges, 6);
  assert.ok(previous.artNeeds.includes("effect animation"));
  const next = await inferItemIntent({ previous, message: "Make it 8 charges" });
  assert.equal(next.charges, 8);
  assert.equal(previous.charges, 6);
  assert.equal(next.quality, 4);
  assert.ok(next.gameplaySummary.includes(spike));
});

test("catalog weights set quality floors for stats and radial bursts", async () => {
  for (const [message, quality] of [["+0.1 speed", 0], ["+0.5 speed", 4], ["Damage pulse, 6 damage radius 120", 2]]) {
    assert.equal((await inferItemIntent({ message })).quality, quality);
  }
});

test("complete receives the prior intent and returns chat completion JSON", async () => {
  const previous = await inferItemIntent({ message: "Wall Spark" });
  const message = "Make it blue and last two seconds";
  const modelClient = {
    async complete(request) {
      assert.equal(this, modelClient);
      assert.equal(request.kind, "intent");
      assert.deepEqual(request.input, { message, previous });
      assert.ok(request.maxOutputTokens > 0);
      assert.ok(request.prompt.includes(message));
      assert.ok(request.prompt.includes(previous.name));
      const content = JSON.stringify({ ...previous, gameplaySummary: "Blue sparks last two seconds.", lua: "ignored" });
      return { choices: [{ message: { content } }] };
    },
  };
  const result = await inferItemIntent({ message, previous, modelClient });
  assert.match(result.gameplaySummary, /wall impact/i);
  assert.match(result.gameplaySummary, /two seconds/);
  assert.equal("lua" in result, false);
});

test("function clients can return fenced JSON and cannot silently substitute a generic effect", async () => {
  const pulse = await inferItemIntent({ message: spike });
  const modelClient = async () => "```json\n" + JSON.stringify({ ...pulse, quality: 1 }) + "\n```";
  assert.equal((await inferItemIntent({ message: spike, modelClient })).quality, 4);
  const burst = await inferItemIntent({ message: "Damage pulse" });
  await assert.rejects(inferItemIntent({ message: spike, modelClient: () => burst }), /effect/);
});

test("unknown requests survive unsupported classification verbatim", async () => {
  const message = "Rewind the room exactly seven seconds when a key drops.";
  const unknown = await inferItemIntent({ message });
  assert.equal(unknown.effect, "unsupported");
  const result = await inferItemIntent({ message, modelClient: () => ({ ...unknown, gameplaySummary: "Rewind time" }) });
  assert.ok(result.gameplaySummary.includes(message));
  const stat = await inferItemIntent({ message: "Damage up" });
  await assert.rejects(inferItemIntent({ message, modelClient: () => stat }), /effect/);
});

test("rejects invalid input and invalid client responses without falling back", async () => {
  const message = "Arched Shot";
  const good = await inferItemIntent({ message });
  for (const patch of [
    { name: "é".repeat(33) }, { description: "" }, { gameplaySummary: null },
    { quality: -1 }, { quality: 5 }, { quality: 2.5 }, { itemType: "active" },
    { hasCustomTears: 1 }, { charges: 13 }, { charges: 1 }, { effect: "constructor" },
    { artNeeds: [] }, { artNeeds: [{}] },
  ]) {
    await assert.rejects(inferItemIntent({ message, modelClient: () => ({ ...good, ...patch }) }),
      { code: "INVALID_ITEM_INTENT" });
  }
  await assert.rejects(inferItemIntent({ message, previous: {} }), /itemType/);
  await assert.rejects(inferItemIntent({ message: "  " }), /message/);
  await assert.rejects(inferItemIntent({ message, modelClient: () => "invalid" }), { code: "MODEL_INVALID_JSON" });
});
