import { DEFAULT_GENERATION_TOKENS } from "./generation-budget.mjs";
import { randomInt } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import {
  authorItemPackage,
  buildItemXmlFromSpec,
  createAuthorProvider,
  ItemAuthorError,
} from "./item-author.mjs";
import { assertValidItemId, PACKAGE_FILES } from "./item-package.mjs";
import { SUPPORTED_ART_BACKENDS } from "./workbench-art.mjs";
import { buildEffectArt, normalizeArtNeeds } from "./effect-art.mjs";
import { buildAssetNotes } from "./asset-notes.mjs";
import { engineBrief } from "./engine-surface.mjs";
import { assertItemEffect } from "./item-effect.mjs";

const EFFECTS = new Set(["custom", "arched_shot", "wall_spark", "planted_pulse", "stat_up", "damage_pulse"]);

function hasText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function checkIntent(intent) {
  if (!EFFECTS.has(intent?.effect) || intent.fidelity === "blocked") {
    throw new ItemAuthorError("UNSUPPORTED_EFFECT", "This item mechanic is not supported yet.");
  }
  if (intent.effect === "custom") {
    const { fidelity, wish, delivered, gap, composition } = intent;
    if (!["exact", "lookalike"].includes(fidelity) || !hasText(wish) || !hasText(delivered) ||
        (fidelity === "lookalike" && !hasText(gap)) ||
        ["triggers", "callbacks", "apis", "actions", "assets"].some(
          key => !Array.isArray(composition?.[key]) || !composition[key].every(hasText),
        )) {
      throw new ItemAuthorError("INVALID_INPUT", "Incomplete or invalid custom item composition.");
    }
  }
  if (typeof intent.hasCustomTears !== "boolean" ||
      !["active", "passive"].includes(intent.itemType) ||
      !Number.isInteger(intent.quality) || intent.quality < 0 || intent.quality > 4 ||
      [intent.name, intent.description, intent.gameplaySummary].some(
        (value) => typeof value !== "string" || !value.trim(),
      ) ||
      (intent.itemType === "active" &&
        (!Number.isInteger(intent.charges) || intent.charges < 0 || intent.charges > 12))) {
    throw new ItemAuthorError("INVALID_INPUT", "Incomplete or invalid inferred item details.");
  }
}

// Keep model-owned callback, API and test declarations, including on repairs.
function chatProvider(itemId, intent, modelClient) {
  const model = createAuthorProvider({
    mode: "model", modelClient, maxInputChars: 16000, includeRepairInput: true,
    preserveNotes: intent.effect === "custom",
  });
  const generate = async (method, request) => {
    const { spec, lua } = await model[method](request);
    spec.itemId = itemId;
    // File declarations come exclusively from the packer, including on repairs.
    delete spec.effectAssets;
    spec.name = intent.name;
    spec.description = intent.description;
    spec.gameplaySummary = intent.gameplaySummary;
    spec.hasCustomTears = intent.hasCustomTears;
    if (intent.itemType === "active") spec.maxCharges = intent.charges;
    if (intent.hasCustomTears) {
      spec.tearAssets = { atlas: PACKAGE_FILES.TEAR_ATLAS, anm2: PACKAGE_FILES.TEAR_ANM2 };
    } else {
      delete spec.tearAssets;
    }
    return { spec, xml: buildItemXmlFromSpec(spec), lua };
  };
  return {
    mode: model.mode,
    draft: (request) => generate("draft", request),
    repair: (request) => generate("repair", request),
  };
}

export async function buildChatPackage({
  packageDir, itemId, intent, message, modelClient, artBackend = "placeholder", onProgress,
  engineNotes = "", checkComposition = assertItemEffect, maxOutputTokens = DEFAULT_GENERATION_TOKENS,
} = {}) {
  assertValidItemId(itemId);
  checkIntent(intent);
  const custom = intent.effect === "custom";
  if (typeof engineNotes !== "string" ||
      (checkComposition !== undefined && typeof checkComposition !== "function")) {
    throw new ItemAuthorError("INVALID_INPUT", "Invalid engine notes or composition checker.");
  }
  const assets = normalizeArtNeeds(intent);
  if (custom) {
    const composition = intent.composition;
    engineNotes = [engineBrief({ ...composition, assets: composition.assets.length ? composition.assets : ["icon"] }), engineNotes].join("\n");
  }
  if (!SUPPORTED_ART_BACKENDS.includes(artBackend)) {
    throw new ItemAuthorError("UNSUPPORTED_ART", "Unsupported image backend.");
  }
  if (typeof packageDir !== "string" || !packageDir.trim() ||
      typeof message !== "string" || !message.trim()) {
    throw new ItemAuthorError("INVALID_INPUT", "A staging directory and item request are required.");
  }
  const target = path.resolve(packageDir.trim());
  await mkdir(target, { recursive: true });
  if ((await readdir(target)).length) {
    throw new ItemAuthorError("STAGE_NOT_EMPTY", "The staging directory must be empty.");
  }

  const draftId = itemId;
  const revisionId = `rev-${randomInt(10 ** 13, 10 ** 14)}`;
  const { name, quality, itemType, hasCustomTears } = intent;
  // The latest composition already summarizes earlier turns. Keep the full wish in the library.
  const refinement = JSON.stringify({ ...intent, itemId, ...(custom && { wish: undefined }) });
  if (refinement.length > 4000 || message.length > 4000) {
    throw new ItemAuthorError("INVALID_INPUT", "Please shorten the item details to fit the authoring prompt.");
  }
  await onProgress?.("author");
  const result = await authorItemPackage({
    packageDir: target,
    draftId,
    revisionId,
    input: {
      title: name, quality, itemType, hasCustomTears,
      prompt: message,
      refinement,
      notes: [
        custom
          ? "Inventively implement the delivered mechanic in Lua using the composition and engine notes. Respect the stated gap. Never substitute another effect. Bound entity counts and timers, and clean up owned entities and state on expiry and room changes. Use all requested assets with only the supplied paths."
          : "Implement the complete inferred effect and player specifics in Lua. Never substitute generic bonuses.",
        buildAssetNotes(itemId, assets),
        `Define local Item with id="${itemId}". Define function Item.register(mod, collectibleId) with inline mod:AddCallback(ModCallbacks.MC_..., function(...) ... end) handlers. End with return Item.`,
        custom
          ? (itemType === "active" ? "Guard MC_USE_ITEM with usedId == collectibleId." : "Guard passive effects with player:HasCollectible(collectibleId).")
          : itemType === "active"
          ? "Check usedId against collectibleId in MC_USE_ITEM. For pulses, assign Isaac.FindInRadius(origin, radius, EntityPartition.ENEMY) to a local, iterate with ipairs and call TakeDamage on vulnerable enemies. Use positive numeric literals for radius and damage."
          : "Check player:HasCollectible(collectibleId) inside each effect callback. Apply stat bonuses directly in MC_EVALUATE_CACHE under the corresponding CacheFlag check using numeric literals.",
        "Include spec.tags, callbacksNeeded, requiredApis as string arrays and testScenario with setup, action, expected strings.",
        "Use spec.cacheFlags for passive cache changes, e.g. [\"flying\"] for CACHE_FLYING. Only use standard package spec fields.",
        hasCustomTears ? `Load gfx/tears/custom/${itemId}/tear.anm2 in MC_POST_FIRE_TEAR and call sprite:Play("RegularTear6", true) on that same sprite.` : "",
        custom ? engineNotes : "",
      ].join(" "),
    },
    provider: chatProvider(itemId, intent, modelClient),
    maxOutputTokens,
    checkPackage: custom && checkComposition
      ? packageDir => checkComposition({ packageDir, intent })
      : undefined,
    generateEffects: assets.length ? () => buildEffectArt({
      assets, backend: artBackend, seed: `${draftId}:${revisionId}`, onProgress,
    }) : undefined,
    artOptions: { prompt: [intent.artDirection, `${intent.artNeeds.join(", ")}. ${intent.gameplaySummary} ${message}`].filter(Boolean).join(" ") },
    artBackend,
    onProgress,
  });
  if (!result.ok) {
    const issue = result.validationReport.errors.find(error => error.check === "composition");
    throw new ItemAuthorError("VALIDATION_FAILED", issue
      ? "I couldn't verify the generated behavior. " + issue.message
      : "The generated item failed validation.", result.validationReport);
  }
  return { ...result, draftId, revisionId };
}
