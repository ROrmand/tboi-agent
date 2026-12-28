import assert from "node:assert/strict";
import test from "node:test";
import schema from "../content-contract/item-plan.schema.json" with { type: "json" };
import sample from "../content-contract/plans/casino-wheel.json" with { type: "json" };
import { DEFAULT_GENERATION_TOKENS } from "./generation-budget.mjs";
import { draftPlan } from "./plan-draft.mjs";

const message = "Spin a wheel for a random prize.";

test("a description makes one plan request with the current contract and no fabricated art state", async () => {
  const reply = structuredClone(sample);
  Object.assign(reply.parts[0], { source: "imported", locked: true });
  const requests = [];
  const plan = await draftPlan({ message, modelClient(request) {
    requests.push(request);
    return { choices: [{ message: { content: JSON.stringify(reply) } }] };
  } });
  assert.deepEqual(plan, sample);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.kind, "plan");
  assert.equal(request.maxOutputTokens, DEFAULT_GENERATION_TOKENS);
  assert.deepEqual(request.input, { message, previous: null, sketch: null });
  assert.ok(request.prompt.includes(JSON.stringify(schema)));
  assert.ok(request.prompt.includes(JSON.stringify(sample)));
  assert.ok(request.prompt.includes(message));
  assert.equal(request.images, undefined);
});

test("typed sketch connections and prepared pictures reach vision and text clients", async () => {
  const shapes = [
    { id: "use", kind: "trigger", label: "Use it", x: 45, y: 45 },
    { id: "prize", kind: "effect", label: "Random prize", x: 100, y: 45 },
  ];
  const connections = [{ from: "use", to: "prize" }];
  const sketch = { shapes: [...shapes, { id: "line", kind: "pen", points: [[123, 321]] }], connections };
  const picture = { url: "data:image/webp;base64,AQ==", thumbnail: "preview",
    sketch: { palette: ["#015689"], rows: ["0."] } };
  const modelClient = {
    async complete(request) {
      assert.equal(this, modelClient);
      assert.equal(request.maxOutputTokens, 16384);
      assert.deepEqual(request.input.sketch, { shapes, connections });
      assert.ok(request.prompt.includes(JSON.stringify(request.input.sketch)));
      assert.ok(request.prompt.includes(JSON.stringify(picture.sketch)));
      assert.deepEqual(request.images, [picture.url]);
      assert.doesNotMatch(request.prompt, /base64|preview|\[123,321\]/);
      return "```json\n" + JSON.stringify(sample) + "\n```";
    },
  };
  const plan = await draftPlan({ message, sketch, pictures: [picture], modelClient, maxOutputTokens: 16384 });
  assert.deepEqual(plan, sample);
  assert.equal(sketch.shapes.length, 3);
});

test("a follow-up changes the payout while retaining locked parts, asset sources and map edits by ID", async () => {
  const previous = structuredClone(sample);
  Object.assign(previous.parts[0], { source: "imported", locked: true, description: "My hand-painted wheel" });
  previous.parts[1].source = "generated";
  previous.parts[2].locked = true;
  previous.layout = { wheel: [25, 35], payout: [50, 100], coins: [120, 250] };
  const before = structuredClone(previous);
  const plan = await draftPlan({ message: "Pay six coins", previous, modelClient({ input, prompt }) {
    assert.deepEqual(input.previous, before);
    assert.ok(prompt.includes(JSON.stringify(before)));
    const reply = input.previous;
    reply.parts = [sample.parts[1], sample.parts[0]];
    reply.sequences[0].bindings = reply.sequences[0].bindings.filter(binding => binding.effect);
    reply.effects.find(effect => effect.id === "coins").params.amount = 6;
    reply.layout = { wheel: [0, 0] };
    return reply;
  } });
  assert.deepEqual(previous, before);
  for (const part of previous.parts) assert.deepEqual(plan.parts.find(p => p.id === part.id), part);
  assert.deepEqual(plan.layout, previous.layout);
  assert.equal(plan.effects.find(effect => effect.id === "coins").params.amount, 6);
  plan.parts.find(part => part.id === "wheel").clips[0].frames[0].delay = 6;
  plan.layout.wheel[0] = 50;
  assert.deepEqual(previous, before);
});

test("resizing unlocked art drops stale provenance and removed nodes lose their layout", async () => {
  const previous = structuredClone(sample);
  previous.parts[0].source = "generated";
  previous.layout = { ball: [45, 20] };
  const plan = await draftPlan({ message: "Enlarge the wheel and remove the ball", previous, modelClient() {
    const reply = structuredClone(sample);
    Object.assign(reply.parts[0], { size: [96, 96], source: "generated", locked: true });
    reply.parts.splice(1, 1);
    reply.sequences[0].tracks.splice(1, 1);
    return reply;
  } });
  assert.equal(plan.parts[0].source, "placeholder");
  assert.equal(plan.parts[0].locked, false);
  assert.deepEqual(plan.layout, {});
});

test("restoring a locked clip cannot leave an invalid track in a revision", async () => {
  const previous = structuredClone(sample);
  previous.parts[0].locked = true;
  const reply = structuredClone(sample);
  reply.parts[0].clips[1].id = "roll";
  reply.sequences[0].tracks[0].clip = "roll";
  await assert.rejects(draftPlan({ message, previous, modelClient: () => reply }), /clip/i);
});

test("invalid inputs fail before calling the model", async () => {
  let calls = 0;
  for (const input of [{ message: " " }, { message: "x".repeat(4001) }, { maxOutputTokens: 1 },
    { previous: { ...sample, schemaVersion: 2 } }]) {
    await assert.rejects(draftPlan({ message, ...input, modelClient() { calls++; return sample; } }));
  }
  assert.equal(calls, 0);
  await assert.rejects(draftPlan({ message }), /model/i);
});

test("invalid, truncated and non-plan replies fail without returning a partial draft", async () => {
  for (const [reply, code] of [
    ["{", "MODEL_INVALID_JSON"],
    [{ choices: [{ finish_reason: "length" }] }, "MODEL_TOKEN_LIMIT"],
    [{ choices: [{ message: { content: " " } }] }, "MODEL_EMPTY_RESPONSE"],
  ]) {
    await assert.rejects(draftPlan({ message, modelClient: () => reply }), { code });
  }
  for (const reply of [[sample], { ...sample, lua: "unexpected" }, { ...sample, effects: [] }]) {
    await assert.rejects(draftPlan({ message, modelClient: () => reply }));
  }
});
