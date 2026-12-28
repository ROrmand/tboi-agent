import { assertValidItemId } from "./item-package.mjs";
import { assertItemPlan } from "./item-plan.mjs";
import { compileEffects } from "./plan-effects.mjs";

// Always quote keys, including plan IDs that are Lua keywords.
function literal(value) {
  if (Array.isArray(value)) return "{" + value.map(literal).join(", ") + "}";
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).filter(([, v]) => v !== undefined)
      .map(([k, v]) => `[${literal(k)}]=${literal(v)}`).join(", ") + "}";
  }
  return JSON.stringify(value).replace(/\\u00([0-9a-f]{2})/g, "\\x$1");
}

function partData({ id, role, parent, slots, clips }, itemId) {
  return {
    id, role, parent, slots, path: `gfx/effects/custom/${itemId}/parts/${id}.anm2`,
    first: clips[0].id,
    clips: Object.fromEntries(clips.map(({ id, loop, frames }) =>
      [id, { loop, length: frames.reduce((sum, frame) => sum + frame.delay, 0) }])),
  };
}

// Resolve sparse keyframes once. Only the final rotation depends on the roll.
function trackData({ part, clip, start, end, keyframes = [], orbit, target }, duration) {
  let pose = { x: 0, y: 0, rotation: 0, scale: 1, opacity: 1 };
  const keys = keyframes.map(({ tick, offset, rotation, scale, opacity, easing }) => {
    pose = {
      x: offset?.[0] ?? pose.x, y: offset?.[1] ?? pose.y,
      rotation: rotation ?? pose.rotation, scale: scale ?? pose.scale, opacity: opacity ?? pose.opacity,
    };
    return { tick, ...pose, ease: easing === "ease_out" };
  });
  return {
    part, clip, start, stop: end ?? duration, keys, target,
    orbit: orbit && {
      ...orbit, start: keys.length >= 2 ? keys[0].tick : start,
      stop: keys.length >= 2 ? keys.at(-1).tick : end ?? duration,
    },
  };
}

function sequenceData({ trigger, duration, onInterrupt, decisions, tracks, cues, bindings }) {
  return {
    trigger, duration, onInterrupt, decisions, cues, bindings,
    tracks: tracks.map(track => trackData(track, duration)),
    times: [...new Set(cues.map(c => c.tick).filter(Number.isInteger))].sort((a, b) => a - b),
  };
}

const rendering = `
  local sprites = {}
  local function ease(t)
    return 1 - (1 - t) ^ 2
  end

  local function poseAt(run, part, track)
    local keys, tick = track.keys, run.tick
    local x, y, angle, scale, opacity = 0, 0, 0, 1, 1
    if keys then
      for i, key in ipairs(keys) do
        local rotation = key.rotation
        if i == #keys and track.target then
          rotation = rotation - part.slots[run.outcomes[track.target]]
        end
        if i > 1 and tick < key.tick then
          local start = keys[i-1].tick
          local t = (tick - start) / (key.tick - start)
          if key.ease then t = ease(t) end
          x, y = x + (key.x - x) * t, y + (key.y - y) * t
          angle = angle + (rotation - angle) * t
          scale = scale + (key.scale - scale) * t
          opacity = opacity + (key.opacity - opacity) * t
          break
        end
        x, y, angle, scale, opacity = key.x, key.y, rotation, key.scale, key.opacity
        if tick <= key.tick then break end
      end
    end
    local orbit = track.orbit
    if orbit then
      local t = math.max(0, math.min(1, (tick - orbit.start) / (orbit.stop - orbit.start)))
      local radians = (orbit.turns * ease(t) % 1) * 2 * math.pi
      x, y = x + orbit.radius * math.sin(radians), y - orbit.radius * math.cos(radians)
    end
    return { x = x, y = y, rotation = angle, scale = scale, opacity = opacity }
  end

  local function sample(run, id)
    if run.poses[id] then return run.poses[id] end
    local track, part = run.tracks[id], parts[id]
    if not track or run.tick >= track.stop then return end
    local pose = poseAt(run, part, track)
    local parent = not track.position and part.parent and sample(run, part.parent)
    if parent then
      pose.x, pose.y = pose.x + parent.x, pose.y + parent.y
      pose.anchor = parent.anchor
    else
      pose.anchor = track.position or (part.role == "overlay" and run.player.Position or run.origin)
    end
    run.poses[id] = pose
    return pose
  end

  local function draw(run)
    run.poses = run.poses or {}
    for _, id in ipairs(order) do
      local pose = sample(run, id)
      if pose then
        local sprite = sprites[id]
        if not sprite then
          sprite = Sprite()
          sprite:Load(parts[id].path, true)
          sprites[id] = sprite
        end
        local track = run.tracks[id]
        local clip = parts[id].clips[track.clip]
        local elapsed = run.tick - track.start
        -- ANM2 FrameNum is the sum of entry delays, so SetFrame takes a clip tick.
        sprite:SetFrame(track.clip, clip.loop and elapsed % clip.length or math.min(elapsed, clip.length - 1))
        sprite.Rotation = pose.rotation
        sprite.Scale = Vector(pose.scale, pose.scale)
        sprite.Color = Color(1, 1, 1, pose.opacity)
        sprite:Render(Isaac.WorldToScreen(pose.anchor) + Vector(pose.x, pose.y))
      end
    end
  end
`;

const playback = `
  local active, applying = {}, false
  local function owned(player)
    return player and player:Exists() and player:HasCollectible(collectibleId)
  end

  local function fireCues(run, impact, position)
    local due = {}
    for _, cue in ipairs(run.seq.cues) do
      if not run.fired[cue.id] and (cue.tick == run.tick or (impact and cue.event == "impact")) then
        due[cue.id], run.fired[cue.id] = true, true
      end
    end
    if not next(due) then return end
    for _, binding in ipairs(run.seq.bindings) do
      if due[binding.cue] and (not binding.outcome or run.chosen[binding.outcome]) then
        if binding.effect then
          -- Synchronous damage and tear callbacks must not recursively start more runs.
          applying = true
          local ok, err = pcall(effects[binding.effect], run.player, position or run.origin,
            run.rng, binding.outcome or run.first, run.play, run.spawn)
          applying = false
          if not ok then error(err) end
        else
          run.play(binding.part, binding.clip)
        end
      end
    end
  end

  local function advance(run, tick, impact)
    run.tick, run.poses = tick, nil
    for _, track in ipairs(run.seq.tracks) do
      if track.start == tick then run.tracks[track.part] = track end
    end
    fireCues(run, impact)
  end

  local function start(trigger, player, origin, rng, tearSeed)
    if applying or not owned(player) then return end
    for _, seq in ipairs(sequences) do
      if #active >= 8 then return end
      if seq.trigger == trigger then
        rng = rng or player:GetCollectibleRNG(collectibleId)
        local run = { seq = seq, player = player, origin = origin, rng = rng, tearSeed = tearSeed,
          frame = Game():GetFrameCount(), tracks = {}, fired = {}, chosen = {}, outcomes = {} }
        for _, decision in ipairs(seq.decisions) do
          local roll = rng:RandomFloat() * 100
          for _, outcome in ipairs(decision.outcomes) do
            roll = roll - outcome.weight
            if roll < 0 then
              run.outcomes[decision.id], run.chosen[outcome.id] = outcome.id, true
              run.first = run.first or outcome.id
              break
            end
          end
        end
        run.play = function(id, clip)
          run.tracks[id] = { clip = clip, start = run.tick, stop = seq.duration }
          run.poses = nil
        end
        run.spawn = function(id, position)
          run.play(id, parts[id].first)
          run.tracks[id].position = position
        end
        active[#active+1] = run
        advance(run, 0, trigger == "on_hit")
      end
    end
  end
`;

export function compilePlan(plan, { itemId, handlers = {} }) {
  assertItemPlan(plan);
  assertValidItemId(itemId);
  const { apis, cacheFlags, lua: effects, evaluate } = compileEffects(plan, handlers);
  const triggers = new Set(plan.sequences.map(s => s.trigger));
  const impacts = plan.sequences.some(s => s.cues.some(cue => cue.event === "impact"));
  const callbacks = new Map();
  function uses(...names) {
    for (const name of names) apis.add(name);
  }
  function callback(name, args, body, filter = "") {
    callbacks.set(name, `  mod:AddCallback(ModCallbacks.${name}, function(${args})
${body}
  end${filter})`);
  }
  uses("Entity:Exists", "EntityPlayer:HasCollectible", "Entity.Position", "Game", "Game:GetFrameCount");
  if (plan.sequences.some(s => s.decisions.length)) uses("RNG:RandomFloat");
  if (triggers.size > 1 || !triggers.has("on_use")) uses("EntityPlayer:GetCollectibleRNG");

  if (plan.item.type === "active") {
    callback("MC_USE_ITEM", "_, id, rng, player", `    if id ~= collectibleId or not owned(player) then return end
    start("on_use", player, player.Position, rng)
    return { Discharge = true, Remove = false, ShowAnim = true }`, ", collectibleId");
  }
  if (triggers.has("on_fire")) {
    uses("Entity.SpawnerEntity", "Entity:ToPlayer", "Entity.InitSeed");
    callback("MC_POST_FIRE_TEAR", "_, tear", `    local owner = tear.SpawnerEntity and tear.SpawnerEntity:ToPlayer()
    start("on_fire", owner, tear.Position, nil, tear.InitSeed)`);
  }
  if (triggers.has("on_hit") || impacts) {
    uses("Entity:ToTear", "Entity.SpawnerEntity", "Entity:ToPlayer", "Entity:IsEnemy");
    if (impacts) uses("GetPtrHash", "Entity.InitSeed");
    callback("MC_POST_ENTITY_TAKE_DMG", "_, enemy, damage, flags, source, countdown, extra", `    if applying or not enemy:IsEnemy() then return end
    local tear = extra and extra.Entity and extra.Entity:ToTear()
    tear = tear or (source and source.Entity and source.Entity:ToTear())
    local owner = tear and tear.SpawnerEntity and tear.SpawnerEntity:ToPlayer()
    if not owned(owner) then return end${impacts ? `
    for _, run in ipairs(active) do
      if GetPtrHash(run.player) == GetPtrHash(owner) and
          (not run.tearSeed or run.tearSeed == tear.InitSeed) then
        fireCues(run, true, enemy.Position)
      end
    end` : ""}${triggers.has("on_hit") ? `
    start("on_hit", owner, enemy.Position)` : ""}`);
  }
  if (triggers.has("on_kill")) {
    uses("Entity:IsEnemy", "Entity:ToPlayer", "Entity.SpawnerEntity");
    callback("MC_POST_ENTITY_KILL", "_, enemy, source", `    if not enemy:IsEnemy() then return end
    local entity = source and source.Entity
    local owner = entity and (entity:ToPlayer() or (entity.SpawnerEntity and entity.SpawnerEntity:ToPlayer()))
    start("on_kill", owner, enemy.Position)`);
  }
  if (cacheFlags.length) {
    callback("MC_EVALUATE_CACHE", "_, player, flag", `    local values = boosts[GetPtrHash(player)]
    local amount = values and values[flag]
    if not amount or not owned(player) then return end
${evaluate}`);
  }
  function roomTrigger(trigger) {
    uses("Game:GetNumPlayers", "Isaac.GetPlayer");
    return `    for index = 0, Game():GetNumPlayers() - 1 do
      local player = Isaac.GetPlayer(index)
      start("${trigger}", player, player.Position)
    end`;
  }
  if (triggers.has("on_room_clear")) {
    callback("MC_PRE_SPAWN_CLEAN_AWARD", "", roomTrigger("on_room_clear"));
  }
  callback("MC_POST_NEW_ROOM", "", `    for _, run in ipairs(active) do
      if run.seq.onInterrupt == "finish_now" and owned(run.player) then
        for _, tick in ipairs(run.seq.times) do
          if tick > run.tick then advance(run, tick, false) end
        end
      end
    end
    active = {}${cacheFlags.length ? "\n    clearBoosts()" : ""}${triggers.has("on_room_enter") ? "\n" + roomTrigger("on_room_enter") : ""}`);
  callback("MC_POST_UPDATE", "", `    if #active == 0 then return end
    local frame = Game():GetFrameCount()
    for i = #active, 1, -1 do
      local run = active[i]
      if not owned(run.player) then
        table.remove(active, i)
      elseif run.frame ~= frame then
        run.frame = frame
        advance(run, run.tick + 1, false)
        if run.tick >= run.seq.duration then table.remove(active, i) end
      end
    end`);
  if (plan.parts.length) {
    uses("Sprite", "Sprite:Load", "Sprite:SetFrame", "Sprite.Rotation", "Sprite.Scale", "Sprite.Color",
      "Sprite:Render", "Isaac.WorldToScreen", "Vector", "Color");
    callback("MC_POST_RENDER", "", `    for _, run in ipairs(active) do
      if owned(run.player) then draw(run) end
    end`);
  }

  const parts = Object.fromEntries(plan.parts.map(part => [part.id, partData(part, itemId)]));
  const lua = `local Item = { id = "${itemId}" }
local parts = ${literal(parts)}
local order = ${literal(plan.parts.map(part => part.id))}
local sequences = ${literal(plan.sequences.map(sequenceData))}

function Item.register(mod, collectibleId)
${effects}
${plan.parts.length ? rendering : ""}
${playback}
${[...callbacks.values()].join("\n\n")}
end

return Item
`;
  return { lua, callbacksNeeded: [...callbacks.keys()], requiredApis: [...apis], cacheFlags };
}
