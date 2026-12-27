import { normalizeArtNeeds } from "./effect-art.mjs";
import { ItemAuthorError } from "./item-author.mjs";

const roles = {
  tear: ["RegularTear6", "Fire", "Flying tear", "On impact or despawn"],
  projectile: ["Idle", "Launch", "Flying projectile", "On impact or despawn"],
  placed_object: ["Idle", "Place", "Stationary device", "On activation or removal"],
  effect: ["Play", "Trigger", "Expanding flash", "Remove after 12 ticks"],
};
const subjects = {
  fuse: "Round bomb with a lit sparking fuse",
  blast: "Radial flash breaking into sparks and fading smoke",
  splash: "Liquid splash scattering into droplets",
  puddle: "Flat bubbling liquid pool on the floor, top view",
};
const allowed = {
  tear: ["default", "fuse"], projectile: ["default", "fuse"],
  placed_object: ["default", "fuse", "puddle"], effect: ["default", "blast", "splash"],
};

function requireStage(condition) {
  if (!condition) throw new ItemAuthorError("INVALID_ITEM_INTENT",
    "Invalid storyboard. Supply one compatible stage per declared non-icon asset in playback order.");
}

// Older intents have only class names. Keep an explicit device distinct from
// ground residue and never use the whole wish as an image prompt.
function fallback(intent, assets) {
  const text = [intent.gameplaySummary, ...intent.artNeeds].join(" ");
  const bomb = /\b(?:bombs?|fuse|grenade)\b/i.test(text);
  const pool = /\b(?:puddle|creep|pool|slick)\b/i.test(text);
  const stages = [];
  for (const asset of ["tear", "projectile", "placed_object", "effect"]) {
    if (!assets.has(asset)) continue;
    const [, event, description, end] = roles[asset];
    const detail = intent.artNeeds.find(n => n.startsWith(asset + ":"))?.split(":").slice(1).join(":").trim();
    let motion = "default";
    if (asset === "effect") {
      if (bomb || /explos|detonat|blast/i.test(text)) motion = "blast";
      else if (/potion|splash/i.test(text)) motion = "splash";
    } else if (asset === "placed_object" && pool) motion = "puddle";
    else if (bomb) motion = "fuse";
    stages.push({ asset, motion, description: detail || subjects[motion] || description,
      event: motion === "puddle" ? "After impact" : event,
      end: motion === "puddle" ? "When the ground effect expires" : end });
  }
  return stages.sort((a, b) => Number(a.motion === "puddle") - Number(b.motion === "puddle"));
}

export function planStoryboard(intent, input = intent.storyboard) {
  const assets = new Set(normalizeArtNeeds(intent).map(a => a.assetClass));
  if (intent.hasCustomTears) assets.add("tear");
  if (input != null) requireStage(Array.isArray(input) && input.length <= 5);
  const stages = input?.length ? input : fallback(intent, assets);
  const result = [];
  for (const stage of stages) {
    requireStage(stage && typeof stage === "object");
    const { asset, motion, event, description, end } = stage;
    if (stage.clip === "Arm" && result.at(-1)?.motion === "puddle" && asset === "placed_object") {
      requireStage(motion === "puddle" && stage.description === result.at(-1).description);
      continue;
    }
    requireStage(assets.delete(asset) && allowed[asset].includes(motion));
    for (const text of [event, description, end]) {
      requireStage(typeof text === "string" && text.trim() && !text.includes("\0") && Buffer.byteLength(text) <= 192);
    }
    result.push({ asset, clip: roles[asset][0], motion, event, description, end });
    if (motion === "puddle") result.push({ asset, clip: "Arm", motion,
      event: "Final 24 ticks", description: "Pool shrinks and dries up", end: "Remove with the ground effect" });
  }
  requireStage(!assets.size);
  const blast = result.findIndex(s => s.motion === "blast" || s.motion === "splash");
  if (blast >= 0) {
    requireStage(!result.slice(blast).some(s => s.motion === "fuse"));
    requireStage(!result.slice(0, blast).some(s => s.motion === "puddle"));
  }
  return result;
}

export function stagePrompt(intent, stage) {
  const colors = [intent.artDirection, stage.description, intent.gameplaySummary].join(" ")
    .match(/#[0-9a-f]{6}\b|\b(?:red|green|blue|gold|yellow|violet|purple|orange|cyan|pink|teal|black|white|silver|emerald|lime)\b/gi);
  const palette = [...new Set(colors ?? [])].slice(0, 4).join(", ");
  return [subjects[stage.motion] ?? stage.description, palette && "Palette " + palette,
    "Pixel art, bold dark contour, limited colors"].filter(Boolean).join(". ");
}
