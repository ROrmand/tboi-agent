import { readFile } from "node:fs/promises";

const contracts = new Map([
  ["projectile", { templateId: "projectile_v1", columns: 1, names: ["Idle"] }],
  ["placed_object", { templateId: "placed_object_v1", columns: 2, names: ["Idle", "Arm"] }],
  ["effect", { templateId: "effect_burst_v1", columns: 4, names: ["Play"] }],
]);

function check(condition, message) {
  if (!condition) {
    throw new Error(`Invalid asset template: ${message}.`);
  }
}

function contractFor(assetClass) {
  const contract = contracts.get(assetClass);
  check(contract, "unsupported assetClass");
  return contract;
}

export async function loadAssetTemplate(assetClass) {
  const { templateId } = contractFor(assetClass);
  const url = new URL(`../content-contract/${templateId}.json`, import.meta.url);
  const template = JSON.parse(await readFile(url, "utf8"));
  check(template?.assetClass === assetClass, "assetClass does not match request");
  return validateAssetTemplate(template);
}

export function validateAssetTemplate(template) {
  check(template && typeof template === "object" && !Array.isArray(template), "expected an object");
  const { templateId, columns, names } = contractFor(template.assetClass);
  const fixed = {
    templateId, columns, rows: 1, cellWidth: 32, cellHeight: 32, fps: 30,
    defaultAnimation: names[0],
  };
  for (const [key, expected] of Object.entries(fixed)) {
    check(template[key] === expected, `${key} must be ${expected}`);
  }
  for (const key of ["pivotX", "pivotY"]) {
    const value = template[key];
    check(Number.isInteger(value) && value >= 0 && value < 32, `${key} must be inside the cell`);
  }
  for (const key of ["fitWidth", "fitHeight"]) {
    const value = template[key];
    check(Number.isInteger(value) && value >= 1 && value <= 32, `${key} must be between 1 and 32`);
  }

  const { animations } = template;
  check(Array.isArray(animations) && animations.length === names.length,
    `animations must be ${names.join(", ")}`);
  let index = 0;
  for (const [i, name] of names.entries()) {
    const animation = animations[i];
    check(animation?.name === name, `animations[${i}].name must be ${name}`);
    check(typeof animation.loop === "boolean", `${name}.loop must be boolean`);
    check(name !== "Play" || !animation.loop, "Play must be a one-shot");
    const { frames } = animation;
    const count = names.length === 1 ? columns : 1;
    check(Array.isArray(frames) && frames.length === count, `${name} requires ${count} frames`);
    for (const frame of frames) {
      check(frame?.index === index, `${name} expected frame index ${index}`);
      check(Number.isSafeInteger(frame.delay) && frame.delay > 0,
        `frame ${index} delay must be a positive integer`);
      index++;
    }
  }
  return template;
}
