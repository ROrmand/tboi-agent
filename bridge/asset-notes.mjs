import { assertValidItemId } from "./item-package.mjs";

const playback = {
  projectile: ['sprite:Play("Idle", true) -- Loop for the projectile lifetime, even if it despawns mid-cycle.'],
  placed_object: [
    'sprite:Play("Idle", true) -- Loop from placement until armed or removed.',
    'sprite:Play("Arm", true) -- Only on the existing arm transition. Loop until removal.',
  ],
  effect: [
    'sprite:Play("Play", true) -- Once per burst. Remove the owned visual when sprite:IsFinished("Play") (12 ticks at 30 fps).',
  ],
};

export function buildAssetNotes(itemId, assets = []) {
  if (!Array.isArray(assets)) throw new TypeError("Expected an asset array");
  if (!assets.length) return "";
  assertValidItemId(itemId);

  const lines = [
    "Integrate these visuals into the requested behavior. For each matching entity, get its sprite with entity:GetSprite().",
    "Load once at spawn and play only on state entry. Let the engine advance animation.",
    "Never restart clips in update/render, manually advance frames, or stack duplicate visuals. Keep gameplay timers independent of clip length.",
    "Clean up owned visuals and references on despawn or room exit.",
  ];
  for (const asset of assets) {
    const id = asset?.assetClass ?? asset?.id;
    if (typeof id !== "string" || !Object.hasOwn(playback, id)) {
      throw new TypeError("Unsupported effect asset class");
    }
    lines.push(`sprite:Load("gfx/effects/custom/${itemId}/${id}.anm2", true)`);
    if (id === "placed_object" && asset.motion === "puddle") {
      lines.push('sprite:Play("Idle", true) -- On pool spawn. Expire the pool and damage together.',
        'sprite:Play("Arm", true) -- Switch once when 24 ticks remain. Remove at expiry before this drying clip repeats.');
    } else lines.push(...playback[id]);
  }
  return lines.join("\n");
}
