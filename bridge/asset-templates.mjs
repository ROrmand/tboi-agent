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

function contractFor(assetClass, version) {
  const contract = contracts.get(assetClass);
  check(contract, "unsupported assetClass");
  if (version === 1) return contract;
  check(version === 2, "unsupported version");
  return {
    ...contract,
    templateId: contract.templateId.replace(/_v1$/, "_v2"),
    columns: (assetClass === "projectile" ? 8 : 12) * contract.names.length,
  };
}

export async function loadAssetTemplate(assetClass, version = 1) {
  const { templateId } = contractFor(assetClass, version);
  const url = new URL(`../content-contract/${templateId}.json`, import.meta.url);
  const template = JSON.parse(await readFile(url, "utf8"));
  check(template?.assetClass === assetClass, "assetClass does not match request");
  check(template.templateId === templateId, "templateId does not match request");
  return validateAssetTemplate(template);
}

export function validateAssetTemplate(template) {
  check(template && typeof template === "object" && !Array.isArray(template), "expected an object");
  const animated = typeof template.templateId === "string" && template.templateId.endsWith("_v2");
  const { templateId, columns, names } = contractFor(template.assetClass, animated ? 2 : 1);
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
    if (animated) check(animation.loop === (name !== "Play"), `${name} has incorrect loop setting`);
    const count = columns / names.length;
    check(Array.isArray(frames) && frames.length === count, `${name} requires ${count} frames`);
    for (const frame of frames) {
      check(frame?.index === index, `${name} expected frame index ${index}`);
      check(Number.isSafeInteger(frame.delay) && frame.delay > 0,
        `frame ${index} delay must be a positive integer`);
      if (animated) check(frame.delay === (name === "Play" ? 1 : 2), `incorrect delay at frame ${index}`);
      index++;
    }
  }
  return template;
}
