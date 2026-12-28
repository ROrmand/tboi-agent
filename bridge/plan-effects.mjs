import { validateHandler } from "./plan-handlers.mjs";

const pickups = { coin: "AddCoins", bomb: "AddBombs", key: "AddKeys" };
const stats = { damage: "Damage", speed: "MoveSpeed" };

// Effect parameters have passed assertItemPlan. Only a separately validated
// handler body may contribute source text, never its summary or API list.
export function compileEffects(plan, handlers) {
  const apis = new Set();
  const cacheFlags = new Set();
  function body(effect) {
    const { id, kind, params: p } = effect;
    switch (kind) {
      case "custom_lua": {
        const source = Object.hasOwn(handlers, id) && handlers[id];
        if (typeof source !== "string") throw new Error(`Missing handler for ${id}`);
        validateHandler(source, { plan, effect });
        for (const api of p.apis) apis.add(api);
        return source;
      }
      case "heal":
        apis.add("EntityPlayer:AddHearts");
        return `player:AddHearts(${p.amount})`;
      case "give_pickup":
        apis.add(`EntityPlayer:${pickups[p.pickup]}`);
        return `player:${pickups[p.pickup]}(${p.amount})`;
      case "stat_boost":
        cacheFlags.add(p.stat);
        apis.add(`CacheFlag.CACHE_${p.stat.toUpperCase()}`);
        apis.add(`EntityPlayer.${stats[p.stat]}`);
        return `boost(player, CacheFlag.CACHE_${p.stat.toUpperCase()}, ${p.amount})`;
      case "damage_radius":
      case "status_radius": {
        for (const api of ["Isaac.FindInRadius", "EntityPartition.ENEMY", "Entity:IsVulnerableEnemy", "EntityRef"]) {
          apis.add(api);
        }
        const [method, args] = kind === "damage_radius" ? ["TakeDamage", `${p.damage}, 0, source, 0`] : {
          freeze: ["AddFreeze", `source, ${p.duration}`],
          poison: ["AddPoison", `source, ${p.duration}, 1`],
          slow: ["AddSlowing", `source, ${p.duration}, 0.5, Color(0.5, 0.7, 1, 1)`],
        }[p.status];
        apis.add(`Entity:${method}`);
        if (method === "AddSlowing") apis.add("Color");
        return `local source = EntityRef(player)
    for _, enemy in ipairs(Isaac.FindInRadius(position, ${p.radius}, EntityPartition.ENEMY)) do
      if enemy:IsVulnerableEnemy() then enemy:${method}(${args}) end
    end`;
      }
      default:
        throw new Error(`Unknown plan effect ${kind}`);
    }
  }

  const functions = plan.effects.map(effect =>
    `  effects["${effect.id}"] = function(player, position, rng, outcome, play, spawn)
    ${body(effect)}
  end`);
  if (cacheFlags.size) {
    for (const api of ["EntityPlayer:AddCacheFlags", "EntityPlayer:EvaluateItems", "GetPtrHash",
      "Game", "Game:GetNumPlayers", "Isaac.GetPlayer"]) apis.add(api);
  }
  return {
    apis, cacheFlags: [...cacheFlags],
    lua: `${cacheFlags.size ? roomBoosts : ""}
  local effects = {}
${functions.join("\n")}`,
    evaluate: [...cacheFlags].map(stat =>
      `    if flag == CacheFlag.CACHE_${stat.toUpperCase()} then player.${stats[stat]} = player.${stats[stat]} + amount end`).join("\n"),
  };
}

const roomBoosts = `
  local boosts = {}
  local function boost(player, flag, amount)
    local key = GetPtrHash(player)
    local values = boosts[key] or {}
    boosts[key] = values
    values[flag] = (values[flag] or 0) + amount
    player:AddCacheFlags(flag)
    player:EvaluateItems()
  end

  local function clearBoosts()
    local previous = boosts
    boosts = {}
    for index = 0, Game():GetNumPlayers() - 1 do
      local player = Isaac.GetPlayer(index)
      local values = previous[GetPtrHash(player)]
      if values then
        for flag in pairs(values) do player:AddCacheFlags(flag) end
        player:EvaluateItems()
      end
    end
  end
`;
