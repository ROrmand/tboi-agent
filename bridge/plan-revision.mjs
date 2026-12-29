// A nonempty hash distinguishes an unlocked icon awaiting generation from
// imported icon art, which has no hash. Keep this marker across saves and undo.
export const pendingArtHash = "0".repeat(64);

export function pendingArt(project) {
  return ["icon", ...project.plan.parts.filter(p => !p.locked).map(p => p.id)]
    .filter(id => project.hashes[id] === pendingArtHash);
}

// The style field stays plain, editable text. Icon-specific direction must
// never leak into a part's prompt or invalidate its cached image.
export function splitArtDirection(description) {
  const [style, icon] = description.split(" Icon only: ", 2);
  return { style, icon };
}

export function handlerInputs(plan, effect) {
  const { summary, apis } = effect.params;
  const parts = plan.parts.map(part => ({ id: part.id, clips: part.clips.map(clip => clip.id) }));
  const outcomes = plan.sequences.filter(sequence => sequence.bindings.some(b => b.effect === effect.id))
    .flatMap(sequence => sequence.decisions.flatMap(d => d.outcomes.map(o => o.id)));
  return { id: effect.id, summary, apis: [...apis].sort(), parts, outcomes };
}

// Keep only files that still belong to this draft. The previous project remains
// available to Undo, including any discarded frames.
export function reviseProject(project, plan, rename) {
  const files = {};
  const hashes = {};
  function retain(key, old = key) {
    if (Object.hasOwn(project.files, old)) files[key] = project.files[old];
  }
  function keepHash(id) {
    if (Object.hasOwn(project.hashes, id)) hashes[id] = project.hashes[id];
  }
  retain("sources/icon.png");
  keepHash("icon");
  for (const part of plan.parts) {
    const previousId = rename?.part === part.id && !rename.clip ? rename.from : part.id;
    const previous = project.plan.parts.find(p => p.id === previousId);
    if (!previous || previous.size.join() !== part.size.join()) continue;
    retain(`sources/${part.id}.png`, `sources/${previousId}.png`);
    if (project.hashes[previousId]) hashes[part.id] = project.hashes[previousId];
    for (const clip of part.clips) {
      const old = rename?.part === part.id && rename.clip === clip.id ? rename.from : clip.id;
      for (const { ref } of clip.frames) {
        retain(`frames/${part.id}/${clip.id}/${ref}.png`, `frames/${previousId}/${old}/${ref}.png`);
      }
    }
  }
  for (const effect of plan.effects) {
    if (effect.kind !== "custom_lua") continue;
    const previous = project.plan.effects.find(e => e.id === effect.id && e.kind === "custom_lua");
    if (!previous || JSON.stringify(handlerInputs(plan, effect)) !==
        JSON.stringify(handlerInputs(project.plan, previous))) continue;
    retain(`handlers/${effect.id}.lua`);
    keepHash(effect.id);
  }
  return { ...project, files, hashes, plan };
}
