import { assertValidItemId } from "./item-package.mjs";

const playback = {
  projectile: ['sprite:Play("Idle", true) -- Until the projectile despawns.'],
  placed_object: [
    'sprite:Play("Idle", true) -- On placement.',
    'sprite:Play("Arm", true) -- Only on the existing arm transition.',
  ],
  effect: [
    'sprite:Play("Play", true) -- Once. Remove the owned effect when sprite:IsFinished("Play").',
  ],
};

export function buildAssetNotes(itemId, assets = []) {
  if (!Array.isArray(assets)) throw new TypeError("Expected an asset array");
  if (!assets.length) return "";
  assertValidItemId(itemId);

  const lines = [
    "Integrate these visuals into the requested behavior. For each matching entity, get its sprite with entity:GetSprite().",
    "Load once at spawn and play only on state entry. Let the engine advance animation.",
    "Clean up owned visuals and references on despawn or room exit.",
  ];
  for (const asset of assets) {
    const id = asset?.assetClass ?? asset?.id;
    if (typeof id !== "string" || !Object.hasOwn(playback, id)) {
      throw new TypeError("Unsupported effect asset class");
    }
    lines.push(`sprite:Load("gfx/effects/custom/${itemId}/${id}.anm2", true)`, ...playback[id]);
  }
  return lines.join("\n");
}
