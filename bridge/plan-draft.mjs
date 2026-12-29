import { DEFAULT_GENERATION_TOKENS, validGenerationBudget } from "./generation-budget.mjs";
import { DEFAULT_MAX_INPUT_CHARS, ItemAuthorError, modelContent, truncateUtf8Bytes } from "./item-author.mjs";
import { assertItemPlan, validateItemPlan } from "./item-plan.mjs";
import { validateHandlerInputs } from "./plan-handlers.mjs";
import { planInstructions, repairPlan } from "./plan-repair.mjs";

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parsePlan(response) {
  const content = modelContent(response);
  if (typeof content !== "string") return structuredClone(content);
  const fenced = content.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  try {
    return JSON.parse(fenced?.[1] ?? content);
  } catch {
    throw new ItemAuthorError("MODEL_INVALID_JSON", "The model did not return a complete item plan as JSON.");
  }
}

function unwrapPlan(value) {
  let current = value;
  for (let i = 0; i < 3 && isRecord(current); i++) {
    if (current.schemaVersion === 1 || current.item || current.sequences || current.parts) return current;
    const nested = ["plan", "itemPlan", "draft", "result"].map(key => current[key]).find(isRecord);
    if (!nested) return current;
    current = nested;
  }
  return current;
}

// Models often drop empty arrays or required defaults. Fill only those omissions.
function fillPlanDefaults(plan) {
  if (!isRecord(plan)) return plan;
  plan.schemaVersion ??= 1;
  if (!Array.isArray(plan.sequences)) {
    if (Array.isArray(plan.sequence)) plan.sequences = plan.sequence;
    else if (isRecord(plan.sequence)) plan.sequences = [plan.sequence];
    if (Array.isArray(plan.sequences)) delete plan.sequence;
  }
  if (isRecord(plan.style)) {
    plan.style.palette ??= ["#251b22", "#c33537", "#eab651", "#fff4d7"];
    plan.style.description ??= "Readable pixel art with a dark outline";
  } else if (plan.style == null) {
    plan.style = { palette: ["#251b22", "#c33537", "#eab651", "#fff4d7"],
      description: "Readable pixel art with a dark outline" };
  }
  if (!Array.isArray(plan.parts)) plan.parts = [];
  if (!Array.isArray(plan.effects)) plan.effects = [];
  if (!isRecord(plan.layout)) plan.layout = {};
  for (const part of plan.parts) {
    if (!isRecord(part)) continue;
    part.source ??= "placeholder";
    part.locked ??= false;
    if (!part.pivot && Array.isArray(part.size) && part.size.length === 2) {
      part.pivot = [part.size[0] / 2, part.size[1] / 2];
    }
  }
  if (Array.isArray(plan.sequences)) {
    for (const sequence of plan.sequences) {
      if (!isRecord(sequence)) continue;
      sequence.duration ??= 60;
      sequence.onInterrupt ??= "cancel";
      if (!Array.isArray(sequence.tracks)) sequence.tracks = [];
      if (!Array.isArray(sequence.cues)) sequence.cues = [];
      if (!Array.isArray(sequence.decisions)) sequence.decisions = [];
      if (!Array.isArray(sequence.bindings)) sequence.bindings = [];
    }
  }
  return plan;
}

function planIssues(plan) {
  const { errors } = validateItemPlan(plan);
  return errors.slice(0, 6).map(({ path, message }) => `${path}: ${message}`).join("; ");
}

// Asset provenance and locks belong to the editor. A resized part loses its source in reviseProject.
function preserveEdits(plan, previous) {
  for (const [index, part] of plan.parts.entries()) {
    const old = previous?.parts.find(candidate => candidate.id === part.id);
    if (old?.locked) {
      plan.parts[index] = structuredClone(old);
    } else {
      part.locked = false;
      part.source = old && old.size.join() === part.size.join() ? old.source : "placeholder";
    }
  }
  if (!previous) return;
  for (const [index, old] of previous.parts.entries()) {
    if (old.locked && !plan.parts.some(part => part.id === old.id)) {
      plan.parts.splice(index, 0, structuredClone(old));
    }
  }
  const nodes = [...plan.parts, ...plan.effects, ...plan.sequences,
    ...plan.sequences.flatMap(sequence => [...sequence.cues, ...sequence.decisions])];
  for (const { id } of nodes) {
    if (Object.hasOwn(previous.layout, id)) plan.layout[id] = [...previous.layout[id]];
  }
}

// Package XML only allows 64 UTF-8 bytes. Models often paste the wish into these fields.
function fitItemText(plan) {
  if (!plan?.item || typeof plan.item !== "object") return;
  if (typeof plan.item.name === "string") {
    plan.item.name = truncateUtf8Bytes(plan.item.name, 64) || "New item";
  }
  if (typeof plan.item.description !== "string") return;
  const cleaned = plan.item.description.replace(/\s+/g, " ").trim();
  if (cleaned && Buffer.byteLength(cleaned, "utf8") <= 64) {
    plan.item.description = cleaned;
    return;
  }
  const sentence = cleaned.split(/(?<=[.!?])\s+/)[0] ?? "";
  plan.item.description = sentence && Buffer.byteLength(sentence, "utf8") <= 64
    ? sentence
    : (plan.item.name || "Custom item");
}

export async function draftPlan({
  message = "", previous = null, sketch = null, pictures = [], modelClient,
  maxOutputTokens = DEFAULT_GENERATION_TOKENS,
} = {}) {
  if (typeof message !== "string" || message.includes("\0") || message.length > DEFAULT_MAX_INPUT_CHARS
    || (!message.trim() && !sketch?.shapes?.length && !pictures.length)) {
    throw new Error("Describe or sketch the item. Use up to 4000 characters.");
  }
  if (!validGenerationBudget(maxOutputTokens)) throw new Error("Invalid token limit.");
  if (previous !== null) assertItemPlan(previous);
  if (typeof modelClient !== "function" && typeof modelClient?.complete !== "function") {
    throw new Error("Connect a model to draft an item plan.");
  }

  // The editor sends freehand strokes as a prepared picture. Keep the prompt independent of stroke length.
  const input = structuredClone({ message: message.trim(), previous, sketch: sketch && {
    shapes: sketch.shapes.filter(shape => shape.kind !== "pen"), connections: sketch.connections,
  } });
  const request = {
    kind: "plan", input, maxOutputTokens,
    ...(pictures.length && { images: pictures.map(picture => picture.url) }),
    prompt: [
      planInstructions,
      ...(pictures.length ? ["Reference grids use palette indices and dots for transparency: "
        + JSON.stringify(pictures.map(picture => picture.sketch))] : []),
      JSON.stringify(input),
    ].join("\n"),
  };
  const complete = typeof modelClient === "function" ? modelClient : request => modelClient.complete(request);
  let lastError, lastPlan;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await complete(attempt ? {
      ...request,
      prompt: [
        request.prompt,
        "The previous plan was invalid: " + lastError + ".",
        lastPlan ? "Repair this plan. Keep the design and restore every missing required field: " + JSON.stringify(lastPlan) : "",
        "Return a complete corrected plan.",
      ].filter(Boolean).join("\n"),
    } : request);
    try {
      let plan = fillPlanDefaults(unwrapPlan(parsePlan(response)));
      fitItemText(plan);
      plan = repairPlan(plan, { message, previous });
      lastPlan = plan;
      const issues = planIssues(plan);
      if (issues) throw new Error("Invalid item plan at " + issues);
      preserveEdits(plan, previous);
      for (const effect of plan.effects) if (effect.kind === "custom_lua") validateHandlerInputs({ plan, effect });
      return assertItemPlan(plan);
    } catch (error) {
      lastError = error.message;
      if (attempt === 1 || error.code === "MODEL_TOKEN_LIMIT" || error.code === "MODEL_EMPTY_RESPONSE") throw error;
    }
  }
}
