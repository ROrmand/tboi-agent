import { randomBytes } from "node:crypto";
import sample from "../content-contract/plans/casino-wheel.json" with { type: "json" };
import { DEFAULT_GENERATION_TOKENS, validGenerationBudget } from "../bridge/generation-budget.mjs";
import { sanitizeAuthorErrorMessage } from "../bridge/item-author.mjs";
import { assertProject } from "../bridge/item-project.mjs";
import { prepareReferences } from "../bridge/item-references.mjs";
import { generatePartArt, matchesLegacyArt, partArtHash, placeholderFrames } from "../bridge/part-art.mjs";
import { importPng } from "../bridge/part-import.mjs";
import { publishPlan } from "../bridge/plan-build.mjs";
import { draftPlan } from "../bridge/plan-draft.mjs";
import { generateHandler, handlerHash } from "../bridge/plan-handlers.mjs";
import { pendingArtHash, reviseProject } from "../bridge/plan-revision.mjs";

function checkId(id) {
  if (typeof id !== "string" || !/^editor_[a-f0-9]{24}$/.test(id)) throw new Error("Invalid project ID.");
  return id;
}

function reason(error) {
  return sanitizeAuthorErrorMessage(error?.message || "Editor operation failed.").slice(0, 500);
}

function tasksFor(plan, artBackend) {
  const art = [null, ...plan.parts].map(part => ({
    id: part?.id ?? "icon", part, key: `sources/${part?.id ?? "icon"}.png`,
    hash: partArtHash({ plan, part, artBackend }),
  }));
  const handlers = plan.effects.filter(effect => effect.kind === "custom_lua").map(effect => ({
    id: effect.id, effect, key: `handlers/${effect.id}.lua`, hash: handlerHash({ plan, effect }),
  }));
  return [...art, ...handlers];
}

export function createItemEditor({
  rootDir, projects, library, chat, modelClient, getBackend, ensureArt,
  render = generatePartArt, writeHandler = generateHandler, publish = publishPlan,
}) {
  async function generate(input, onProgress, maxOutputTokens) {
    const project = structuredClone(input.project);
    const { plan, files, hashes } = project;
    const only = input.only;
    if (only !== undefined && only !== "icon" && !plan.parts.some(p => p.id === only) &&
        !plan.effects.some(e => e.kind === "custom_lua" && e.id === only)) throw new Error("Unknown generation target.");
    // Even a failed or partial regeneration can leave the same inputs on disk.
    // Only successful publication below makes the project installable again.
    await projects.clearBuild(project.itemId);
    const artBackend = await getBackend();
    const tasks = tasksFor(plan, artBackend);
    const statuses = {};
    const progress = (id, status, message = "") => {
      statuses[id] = { status, message };
      onProgress({ id, status, message });
    };
    const redrawSeed = randomBytes(4).readUInt32LE();
    let ready = false;
    for (const { id, part, effect, hash, key } of tasks) {
      if (only && id !== only) continue;
      const locked = part?.locked || (id === "icon" && files[key] && !hashes[id]);
      if (locked) {
        if (part && !files[key] && part.clips.some(clip => clip.frames.some(({ ref }) =>
          !files[`frames/${id}/${clip.id}/${ref}.png`]))) {
          progress(id, "failed", "Import missing frames or unlock this part.");
        } else {
          if (part) hashes[id] ??= hash;
          progress(id, !part || hashes[id] === hash ? "locked" : "outdated");
        }
        continue;
      }
      if (!only && files[key] && (hashes[id] === hash ||
          (!effect && matchesLegacyArt({ plan, part, artBackend }, hashes[id])))) {
        progress(id, "unchanged");
        continue;
      }
      try {
        progress(id, "generating");
        if (effect) {
          files[key] = await writeHandler({ plan, effect, modelClient, maxOutputTokens });
        } else {
          const report = message => progress(id, "generating", message);
          if (!ready && artBackend === "comfyui") {
            await ensureArt(report);
            ready = true;
          }
          const png = await render({ plan, part, artBackend, onProgress: report,
            ...((only || hashes[id] === pendingArtHash) && { seed: redrawSeed }) });
          files[key] = "data:image/png;base64," + png.toString("base64");
          if (part) {
            part.source = artBackend === "placeholder" ? "placeholder" : "generated";
            for (const path of Object.keys(files)) if (path.startsWith(`frames/${id}/`)) delete files[path];
            if (artBackend === "placeholder") Object.assign(files, await placeholderFrames(part));
          }
        }
        hashes[id] = hash;
        progress(id, "ready");
      } catch (error) {
        progress(id, "failed", reason(error));
      }
    }
    // Persist successful nodes even after another node fails, so retries do not
    // repeat paid requests. Only a complete, validated build replaces the package.
    await projects.put(project);
    const result = { project, statuses, built: false };
    if (only || Object.values(statuses).some(s => s.status === "failed")) return result;
    try {
      const conversation = await chat.open(project.itemId);
      const record = await publish({ project, rootDir, library, conversation });
      await projects.recordBuild(project, record.intent.editorHash);
      result.built = true;
    } catch (error) {
      result.error = reason(error);
    }
    return result;
  }

  return async function request(input, onProgress = () => {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid editor request.");
    const { action, project, maxOutputTokens = DEFAULT_GENERATION_TOKENS } = input;
    if (!validGenerationBudget(maxOutputTokens)) throw new Error("Invalid model token limit.");
    if (action === "list") return projects.list();
    if (action === "sample") return {
      itemId: "editor_" + randomBytes(12).toString("hex"), plan: structuredClone(sample), files: {}, hashes: {},
    };
    if (action === "open") {
      const saved = await projects.get(checkId(input.itemId));
      if (!saved) throw new Error("Project no longer exists.");
      return saved;
    }
    if (action === "import") return importPng(input.options);
    if (action === "delete") return chat.remove(checkId(input.itemId), { editorOnly: true });
    return chat.edit(async () => {
      checkId(project?.itemId);
      await assertProject(project);
      const existing = await library.get(project.itemId);
      if (existing && !existing.intent?.editorHash) throw new Error("This ID belongs to a chat item.");
      if (action === "save") return projects.put(project);
      if (action === "generate") return generate(input, onProgress, maxOutputTokens);
      if (action === "draft") {
        const { message, picture, fresh = false } = input;
        if (typeof fresh !== "boolean" || typeof message !== "string" ||
            (!message.trim() && !project.sketch?.shapes.length) || message.length > 4000) {
          throw new Error("Sketch the item or describe it in 1 to 4000 characters.");
        }
        if (fresh && (existing || Object.keys(project.files).length)) throw new Error("Start a new project first.");
        const pictures = await prepareReferences(picture == null ? [] : [picture]);
        const plan = await draftPlan({ message, previous: fresh ? undefined : project.plan,
          sketch: project.sketch, pictures, modelClient, maxOutputTokens });
        const next = reviseProject(project, plan);
        await assertProject(next);
        return next;
      }
      throw new Error("Unknown editor action.");
    });
  };
}
