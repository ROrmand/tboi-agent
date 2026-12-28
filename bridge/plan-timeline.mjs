function frameAt({ frames, loop }, elapsed) {
  if (loop) elapsed %= frames.reduce((total, frame) => total + frame.delay, 0);
  for (let i = 0; i < frames.length; i++) {
    if (elapsed < frames[i].delay) return i;
    elapsed -= frames[i].delay;
  }
  return frames.length - 1;
}

const easeOut = t => 1 - (1 - t) ** 2;

function poseAt(keys, tick, slotAngle) {
  let from = { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 };
  for (const [i, key] of keys.entries()) {
    const to = {
      x: key.offset?.[0] ?? from.x,
      y: key.offset?.[1] ?? from.y,
      rotation: (key.rotation ?? from.rotation) - (i === keys.length - 1 ? slotAngle : 0),
      scale: key.scale ?? from.scale,
      opacity: key.opacity ?? from.opacity,
    };
    if (tick <= key.tick) {
      if (i === 0 || tick === key.tick) return to;
      const start = keys[i - 1].tick;
      const t = (tick - start) / (key.tick - start);
      const progress = key.easing === "ease_out" ? easeOut(t) : t;
      for (const field of Object.keys(to)) {
        to[field] = from[field] + (to[field] - from[field]) * progress;
      }
      return to;
    }
    from = to;
  }
  return from;
}

function sampleTrack(part, track, tick, duration, outcomes) {
  const { keyframes = [], orbit, target } = track;
  const clip = part.clips.find(candidate => candidate.id === track.clip);
  const frame = frameAt(clip, tick - track.start);
  const pose = poseAt(keyframes, tick, target ? part.slots[outcomes[target]] : 0);
  if (orbit) {
    const start = keyframes.length >= 2 ? keyframes[0].tick : track.start;
    const end = keyframes.length >= 2 ? keyframes.at(-1).tick : track.end ?? duration;
    const t = Math.max(0, Math.min(1, (tick - start) / (end - start)));
    const angle = (orbit.turns * easeOut(t) % 1) * 2 * Math.PI;
    pose.x += orbit.radius * Math.sin(angle);
    pose.y -= orbit.radius * Math.cos(angle);
  }
  return { id: part.id, clip: clip.id, frame, ref: clip.frames[frame].ref, ...pose };
}

// Sample a validated plan without retaining playback state between seeks.
export function evaluateTimeline(plan, tick, { sequenceId, outcomes = {}, impactTick } = {}) {
  const sequence = sequenceId === undefined ? plan.sequences[0]
    : plan.sequences.find(candidate => candidate.id === sequenceId);
  if (!sequence) throw new Error("Unknown timeline sequence.");
  const selected = Object.fromEntries(sequence.decisions.map(decision => [
    decision.id, outcomes[decision.id] ?? decision.outcomes[0].id,
  ]));
  const state = { parts: [], cues: [], effects: [], outcomes: selected };
  if (tick < 0 || tick > sequence.duration) return state;

  const cueTicks = new Map();
  for (const cue of sequence.cues) {
    const time = cue.event === "impact" ? impactTick : cue.tick;
    if (!Number.isInteger(time) || time < 0 || time > tick) continue;
    cueTicks.set(cue.id, time);
    if (time === tick) state.cues.push(cue.id);
  }

  // A clip binding is a new track. Compare start times even when bindings
  // are listed out of order or the user seeks past several cues at once.
  const tracks = new Map();
  function startTrack(track) {
    const previous = tracks.get(track.part);
    if (track.start <= tick && (!previous || previous.start <= track.start)) {
      tracks.set(track.part, track);
    }
  }
  for (const track of sequence.tracks) startTrack(track);
  const choices = new Set(Object.values(selected));
  for (const binding of sequence.bindings) {
    const start = cueTicks.get(binding.cue);
    if (start === undefined || (binding.outcome && !choices.has(binding.outcome))) continue;
    if (binding.effect) {
      if (start === tick) state.effects.push(binding.effect);
    } else {
      startTrack({ part: binding.part, clip: binding.clip, start });
    }
  }
  if (tick === sequence.duration) return state;

  const visible = new Map();
  function sample(part) {
    const track = tracks.get(part.id);
    if (!track || tick >= (track.end ?? sequence.duration)) return;
    if (visible.has(part.id)) return visible.get(part.id);
    const pose = sampleTrack(part, track, tick, sequence.duration, selected);
    visible.set(part.id, pose);
    if (part.parent) {
      const parent = sample(plan.parts.find(candidate => candidate.id === part.parent));
      if (parent) {
        pose.x += parent.x;
        pose.y += parent.y;
      }
    }
    return pose;
  }
  state.parts = plan.parts.map(sample).filter(Boolean);
  return state;
}
