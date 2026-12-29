import { modelContent } from "./item-author.mjs";
import { assertItemPlan } from "./item-plan.mjs";
import { pendingArtHash, splitArtDirection } from "./plan-revision.mjs";

// Only descriptions cross this boundary. Even a model returning new item
// behavior cannot change the plan's triggers, payouts, locks or layout here.
export async function reviseArt({ project, targets, message, pictures, modelClient, maxOutputTokens }) {
  const { plan, hashes, files } = project;
  const { style, icon } = splitArtDirection(plan.style.description);
  const parts = new Map(plan.parts.map(part => [part.id, part]));
  const locked = targets.filter(id => id === "icon"
    ? files["sources/icon.png"] && !hashes.icon : parts.get(id).locked);
  const ids = targets.filter(id => !locked.includes(id));
  const labels = list => list.map(id => id.replaceAll("_", " ")).join(", ");
  const kept = locked.length ? " Locked art kept for " + labels(locked) + "." : "";
  if (!ids.length) return { content: "Unlock the selected art in Assets before editing it." + kept };

  if (typeof modelClient !== "function" && typeof modelClient?.complete !== "function") {
    throw new Error("Connect a model to revise artwork.");
  }
  const input = {
    message, style, palette: plan.style.palette,
    assets: ids.map(id => id === "icon"
      ? { id, size: [32, 32], description: icon || plan.item.name }
      : { id, size: parts.get(id).size, description: parts.get(id).description }),
  };
  const request = {
    kind: "visual", input, maxOutputTokens,
    ...(pictures.length && { images: pictures.map(picture => picture.url) }),
    prompt: [
      "Revise each requested asset's visual description. Keep its identity and orientation.",
      "Describe just one isolated object, silhouette, materials and details at its target size. No gameplay, lettering or scenery.",
      "Return one JSON object mapping every supplied asset ID to its revised description, at most 400 characters each.",
      JSON.stringify({ ...input, references: pictures.map(p => p.sketch) }),
    ].join("\n"),
  };
  const raw = modelContent(await (typeof modelClient === "function" ? modelClient(request) : modelClient.complete(request)));
  let response = raw;
  if (typeof raw === "string") {
    try { response = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "")); }
    catch { response = null; }
  }
  const next = structuredClone(project);
  for (const id of ids) {
    const value = response?.[id];
    if (typeof value !== "string" || !value.trim() || value.length > 400 || /\0/.test(value)) {
      throw new Error("Missing or invalid artwork description for " + id + ". No art was changed.");
    }
    const description = value.trim().replace(/\s+/g, " ");
    if (id === "icon") next.plan.style.description = style + " Icon only: " + description;
    else next.plan.parts.find(part => part.id === id).description = description;
    next.hashes[id] = pendingArtHash;
  }
  assertItemPlan(next.plan);
  return { next, content: "Updated the art direction for " + labels(ids) + "." + kept +
    " Gameplay is unchanged. Choose Generate assets to redraw. Existing images stay visible until then." };
}
