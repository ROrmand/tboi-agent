import assert from "node:assert/strict";
import test from "node:test";
import { answerQuestion, artTargets, classifyTurn, recentMemory } from "./item-dialogue.mjs";
import { inferItemIntent } from "./item-intent.mjs";

test("only a standalone install request authorizes installation", () => {
  for (const message of ["Install package", "Please install it.", "Yes, install the current item", "Can you install it?"]) {
    assert.equal(classifyTurn(message), "install");
  }
  for (const message of ["Do not install", "Install?", "How do I install it?", "Is it installed?", "Yes", "Install it if it works", "I said 'install it'"]) {
    assert.equal(classifyTurn(message), "chat");
  }
});

test("route review actions separately from generation and discussion", () => {
  for (const [message, kind] of [
    ["Show artwork", "artwork"], ["Can I see the artwork?", "artwork"],
    ["Show animations", "animations"], ["Play the generated animations", "animations"],
    ["Explain design", "design"], ["Why did it fail?", "chat"], ["Could you finalize this item draft?", "generate"], ["How does it work?", "design"],
    ["What if it shoots sparks?", "chat"], ["Could we discuss the balance?", "chat"],
    ["Give me some ideas for alternate effects", "chat"], ["I want to discuss the design", "chat"],
    ["Can you make it blue?", "generate"], ["Try again", "generate"], ["Damage up", "generate"],
  ]) assert.equal(classifyTurn(message), kind, message);
});

test("art requests target existing visuals without taking over questions or gameplay edits", () => {
  const parts = ["wheel", "ball", "payout_flash"].map(id => ({ id }));
  for (const [message, ids] of [
    ["Can we polish the wheel so it looks more detailed?", ["wheel"]],
    ["Make the wheel circular", ["wheel"]],
    ["Simplify the payout flash and ball", ["ball", "payout_flash"]],
    ["Redesign all of the asset files to be more simple.", ["icon", "wheel", "ball", "payout_flash"]],
    ["Redraw the wheel icon", ["icon"]],
  ]) {
    assert.equal(classifyTurn(message, parts), "generate");
    assert.deepEqual(artTargets(message, parts), ids);
  }
  for (const message of ["How can we polish the wheel?", "Can we discuss the wheel?", "Show artwork",
    "Make the wheel spin faster", "Make the red wheel give three coins", "Make the red payout give more damage", "Do not redraw the wheel"]) {
    assert.deepEqual(artTargets(message, parts), []);
  }
});

test("memory excludes thumbnails, bounds UTF-8 text and keeps recent turns in order", () => {
  const messages = Array.from({ length: 10 }, (_, i) => ({ role: "user", content: String(i), references: ["picture"] }));
  const { turns, omitted } = recentMemory(messages);
  assert.ok(omitted);
  assert.deepEqual(turns, messages.slice(2).map(({ role, content }) => ({ role, content })));
  const long = recentMemory([{ role: "user", content: "🌱".repeat(2000) }, ...messages.slice(-1)]);
  assert.ok(long.omitted);
  assert.equal(long.turns[0].content, "🌱".repeat(1499));
  assert.equal(messages.length, 10);
});

test("discussion makes one short call and the next design sees the previous exchange", async () => {
  let calls = 0;
  const message = "What could a frost item do?";
  const reply = await answerQuestion({ message, turns: [], maxOutputTokens: 8192, modelClient(request) {
    calls++;
    assert.equal(request.kind, "chat");
    assert.equal(request.maxOutputTokens, 768);
    assert.equal(JSON.parse(request.prompt).message, message);
    return { choices: [{ message: { content: "Freeze enemies on use." } }] };
  } });
  assert.equal(calls, 1);
  const turns = [{ role: "user", content: message }, { role: "assistant", content: reply }];
  const previous = await inferItemIntent({ message: "Freeze time on use" });
  await inferItemIntent({ message: "Build that", previous, turns, modelClient({ input, prompt }) {
    assert.deepEqual(input.turns, turns);
    assert.deepEqual(input.previous, previous);
    assert.ok(prompt.includes(JSON.stringify(turns)));
    return previous;
  } });
});
