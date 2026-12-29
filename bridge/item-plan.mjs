import schema from "../content-contract/item-plan.schema.json" with { type: "json" };

const utf8 = new TextEncoder();
const atlasSize = 1024;

function issue(path, message, nodeId) {
  return { path: path || "$", message, ...(typeof nodeId === "string" && { nodeId }) };
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

// Only the local plan schema is interpreted here. Keep the structural bounds in
// one place for the model, the browser and the bridge. No input supplies rules.
function checkShape(plan, errors) {
  const defs = schema.$defs;
  function visit(value, rule, path, nodeId) {
    if (errors.length >= 100) return;
    if (rule.$ref) rule = defs[rule.$ref.slice("#/$defs/".length)];
    const error = (message, at = path) => errors.push(issue(at, message, nodeId));
    if (rule.const !== undefined) {
      if (value !== rule.const) error(`Expected ${JSON.stringify(rule.const)}.`);
      return;
    }
    if (rule.enum) {
      if (!rule.enum.includes(value)) error(`Expected one of ${rule.enum.join(", ")}.`);
      return;
    }
    if (rule.type === "array") {
      if (!Array.isArray(value)) return error("Expected an array.");
      const min = rule.minItems ?? 0;
      if (value.length < min || value.length > rule.maxItems) {
        return error(`Expected ${min} to ${rule.maxItems} entries.`);
      }
      for (let i = 0; i < value.length; i++) visit(value[i], rule.items, `${path}[${i}]`, nodeId);
      return;
    }
    if (rule.type === "string") {
      if (typeof value !== "string") return error("Expected a string.");
      if (rule === defs.itemText && (value.length > 64 || utf8.encode(value).length > 64)) {
        return error("Use at most 64 UTF-8 bytes. This is the short in-game pickup text.");
      }
      if (rule.maxLength && (value.length > rule.maxLength * 2 || [...value].length > rule.maxLength)) {
        return error(`Use at most ${rule.maxLength} characters.`);
      }
      if (!new RegExp(rule.pattern).test(value)) {
        if (rule === defs.id || rule === defs.partId) {
          error("Use 1–32 lowercase letters, digits or underscores, starting with a letter. Avoid reserved names."
            + (rule === defs.partId ? ' Parts cannot be "icon" or contain "save".' : ""));
        } else if (rule.maxLength) error("Expected nonblank text without control characters.");
        else error("Expected a #rrggbb color.");
      }
      return;
    }
    if (rule.type === "boolean") {
      if (typeof value !== "boolean") error("Expected a boolean.");
      return;
    }
    if (rule.type === "integer" || rule.type === "number") {
      if (!Number.isFinite(value) || (rule.type === "integer" && !Number.isInteger(value))
          || value < rule.minimum || value > rule.maximum
          || value <= rule.exclusiveMinimum || value >= rule.exclusiveMaximum) {
        const min = rule.minimum === undefined ? `> ${rule.exclusiveMinimum}` : `>= ${rule.minimum}`;
        const max = rule.maximum === undefined ? `< ${rule.exclusiveMaximum}` : `<= ${rule.maximum}`;
        error(`Expected a finite ${rule.type} ${min} and ${max}.`);
      }
      return;
    }
    if (!isRecord(value)) return error("Expected an object.");
    if ([defs.part, defs.sequence, defs.decision, defs.cue, defs.effect].includes(rule)) nodeId = value.id;
    if (rule === defs.track || rule === defs.binding) nodeId = value.part ?? value.cue;
    const field = key => path ? `${path}.${key}` : key;
    const keys = Object.keys(value);
    if (keys.length > rule.maxProperties) return error(`Expected at most ${rule.maxProperties} entries.`);

    // The only conditional shapes in v1 use a fixed discriminator or field presence.
    let branch;
    if (rule.if) {
      const matches = rule.if.required
        ? rule.if.required.every(key => Object.hasOwn(value, key))
        : Object.entries(rule.if.properties).every(([key, check]) => value[key] === check.const);
      branch = matches ? rule.then : rule.else;
    } else if (rule === defs.effect) {
      branch = rule.oneOf.find(option => option.properties.kind.const === value.kind);
    } else if (rule === defs.cue && Object.hasOwn(value, "tick") === Object.hasOwn(value, "event")) {
      error("A cue needs exactly one of tick or event.");
    }
    for (const key of [...(rule.required ?? []), ...(branch?.required ?? [])]) {
      if (!Object.hasOwn(value, key)) error("Required field is missing.", field(key));
    }
    for (const key of keys) {
      if (errors.length >= 100) break;
      if (rule.propertyNames) visit(key, rule.propertyNames, field(key), nodeId);
      const base = Object.hasOwn(rule.properties ?? {}, key) ? rule.properties[key] : rule.additionalProperties;
      const check = Object.hasOwn(branch?.properties ?? {}, key) ? branch.properties[key] : base;
      if (!check) error("Field is not allowed here.", field(key));
      else visit(value[key], check, field(key), nodeId);
    }
  }
  visit(plan, schema, "");
}

function checkLinks(plan, errors, warnings) {
  const fail = (path, message, nodeId) => errors.push(issue(path, message, nodeId));
  const ids = new Map();
  const nodes = new Set();
  const outcomes = new Set();
  const parts = new Map(plan.parts.map(part => [part.id, part]));
  const effects = new Set(plan.effects.map(effect => effect.id));
  const usedParts = new Set();
  const usedEffects = new Set();

  function register(id, path, nodeId = id) {
    if (ids.has(id)) fail(`${path}.id`, `Duplicate ID "${id}" already used at ${ids.get(id)}.`, nodeId);
    else ids.set(id, path);
    nodes.add(nodeId);
  }

  function checkClip({ part, clip }, path, owner) {
    const art = parts.get(part);
    if (!art) fail(`${path}.part`, `Unknown part "${part}".`, owner);
    else if (!art.clips.some(entry => entry.id === clip)) {
      fail(`${path}.clip`, `Part "${part}" has no clip "${clip}".`, part);
    }
    usedParts.add(part);
    return art;
  }

  plan.parts.forEach((part, i) => {
    const path = `parts[${i}]`;
    register(part.id, path);
    const clips = new Set();
    let cells = 0;
    part.clips.forEach((clip, j) => {
      if (clips.has(clip.id)) fail(`${path}.clips[${j}].id`, `Duplicate clip "${clip.id}".`, part.id);
      clips.add(clip.id);
      cells += clip.frames.length;
    });
    const [w, h] = part.size;
    const capacity = Math.floor(atlasSize / w) * Math.floor(atlasSize / h);
    if (cells > capacity) {
      fail(`${path}.clips`, `${cells} frames exceed the 1024×1024 atlas capacity of ${capacity} cells.`, part.id);
    }
    part.pivot.forEach((coordinate, axis) => {
      if (coordinate > part.size[axis]) fail(`${path}.pivot[${axis}]`, "Pivot must be inside the part.", part.id);
    });
    if (part.parent && !parts.has(part.parent)) fail(`${path}.parent`, `Unknown parent "${part.parent}".`, part.id);
    const seen = new Set([part.id]);
    for (let id = part.parent; id; id = parts.get(id)?.parent) {
      if (seen.has(id)) {
        fail(`${path}.parent`, `Parent chain loops at "${id}".`, part.id);
        break;
      }
      seen.add(id);
    }
  });

  plan.effects.forEach((effect, i) => {
    register(effect.id, `effects[${i}]`);
    if (effect.kind === "custom_lua" && effect.id === "icon") {
      fail(`effects[${i}].id`, "The icon ID is reserved for the item artwork.", effect.id);
    }
  });
  plan.sequences.forEach((sequence, i) => {
    const path = `sequences[${i}]`;
    const { id, duration } = sequence;
    register(id, path);
    if (sequence.trigger === "on_use" && plan.item.type !== "active") {
      fail(`${path}.trigger`, "Only active items support on_use.", id);
    }
    const decisions = new Map();
    const localOutcomes = new Set();
    sequence.decisions.forEach((decision, j) => {
      const at = `${path}.decisions[${j}]`;
      register(decision.id, at);
      decisions.set(decision.id, decision);
      let total = 0;
      decision.outcomes.forEach((outcome, k) => {
        register(outcome.id, `${at}.outcomes[${k}]`, decision.id);
        localOutcomes.add(outcome.id);
        outcomes.add(outcome.id);
        total += outcome.weight;
      });
      if (Math.abs(total - 100) > 1e-10) fail(`${at}.outcomes`, "Weights must total 100.", decision.id);
    });

    const cues = new Set();
    sequence.cues.forEach((cue, j) => {
      const at = `${path}.cues[${j}]`;
      register(cue.id, at);
      cues.add(cue.id);
      if (cue.tick > duration) fail(`${at}.tick`, `Cue must fall within ticks 0–${duration}.`, cue.id);
    });

    sequence.tracks.forEach((track, j) => {
      const at = `${path}.tracks[${j}]`;
      const art = checkClip(track, at, id);
      const owner = art?.id ?? id;
      const end = track.end ?? duration;
      if (track.start >= duration) fail(`${at}.start`, "Track must start before the sequence ends.", owner);
      if (end <= track.start || end > duration) fail(`${at}.end`, `End must be after start and at most ${duration}.`, owner);
      let previous = -1;
      track.keyframes?.forEach(({ tick }, k) => {
        // A final interpolation endpoint can coincide with the exclusive end.
        if (tick < track.start || tick > end || tick <= previous) {
          fail(`${at}.keyframes[${k}].tick`, `Keyframes must increase within ticks ${track.start}–${end}.`, owner);
        }
        previous = tick;
      });
      if (track.orbit && art?.role !== "attached") fail(`${at}.orbit`, "Orbit needs an attached part.", owner);
      if (track.target) {
        const decision = decisions.get(track.target);
        if (!decision) fail(`${at}.target`, `Unknown decision "${track.target}" in this sequence.`, owner);
        if (!track.keyframes?.length) fail(`${at}.keyframes`, "A targeted track needs a final keyframe.", owner);
        for (const outcome of decision?.outcomes ?? []) {
          if (art && !Object.hasOwn(art.slots ?? {}, outcome.id)) {
            fail(`${at}.target`, `Part "${art.id}" needs a slot for "${outcome.id}".`, owner);
          }
        }
      }
    });

    const bound = new Set();
    sequence.bindings.forEach((binding, j) => {
      const at = `${path}.bindings[${j}]`;
      const { cue, outcome, effect } = binding;
      if (!cues.has(cue)) fail(`${at}.cue`, `Unknown cue "${cue}" in this sequence.`, id);
      else bound.add(cue);
      if (outcome && !localOutcomes.has(outcome)) fail(`${at}.outcome`, `Unknown outcome "${outcome}" in this sequence.`, cue);
      if (effect) {
        if (!effects.has(effect)) fail(`${at}.effect`, `Unknown effect "${effect}".`, cue);
        else if (cues.has(cue)) usedEffects.add(effect);
      } else checkClip(binding, at, cue);
    });
    sequence.cues.forEach((cue, j) => {
      if (!bound.has(cue.id)) warnings.push(issue(`${path}.cues[${j}]`, "Cue has no binding.", cue.id));
    });
  });

  plan.effects.forEach(({ id }, i) => {
    if (!usedEffects.has(id)) fail(`effects[${i}]`, "Effect must be bound to a cue.", id);
  });
  plan.parts.forEach(({ id, slots }, i) => {
    if (!usedParts.has(id)) warnings.push(issue(`parts[${i}]`, "Part is unused.", id));
    for (const key of Object.keys(slots ?? {})) {
      if (!outcomes.has(key)) fail(`parts[${i}].slots.${key}`, `Unknown outcome "${key}".`, id);
    }
  });
  for (const key of Object.keys(plan.layout)) {
    if (!nodes.has(key)) fail(`layout.${key}`, `Unknown map node "${key}".`);
  }
}

export function validateItemPlan(plan) {
  const errors = [];
  const warnings = [];
  checkShape(plan, errors);
  if (!errors.length) checkLinks(plan, errors, warnings);
  return { valid: !errors.length, errors, warnings };
}

export function assertItemPlan(plan) {
  const { errors } = validateItemPlan(plan);
  if (errors.length) {
    const { path, message } = errors[0];
    throw new Error(`Invalid item plan at ${path}: ${message}`);
  }
  return plan;
}
