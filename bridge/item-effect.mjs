import { readFile } from "node:fs/promises";
import path from "node:path";
import { PACKAGE_FILES } from "./item-package.mjs";
import { assertCustomEffect } from "./item-custom-effect.mjs";
import { ENGINE_SURFACE } from "./engine-surface.mjs";

// After syntax validation, inspect the author's inline callback form without
// executing generated code. Keep a sentinel for strings so tokens cannot join.
function luaCode(source) {
  const literals = /(?:--)?\[(=*)\[[\s\S]*?\]\1\]|--[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/g;
  return source.replace(literals, (token) => token.startsWith("--") ? " " : " # ")
    .replace(/\s+/g, " ").replace(/ *([.:(),]) */g, "$1");
}

function callbacks(code) {
  const result = [];
  const blocks = [];
  // A loop opens at "do". An elseif does not open a second block.
  for (const match of code.matchAll(/\b(function|if|do|repeat|end|until)\b/g)) {
    const [word] = match;
    if (word !== "end" && word !== "until") {
      blocks.push({ word, start: match.index });
      continue;
    }
    const block = blocks.pop();
    if (block?.word !== "function") continue;
    const parent = blocks.length === 1 && blocks[0].word === "function" && blocks[0];
    if (!parent) continue;
    const register = /^function (\w+)\.register\((\w+),(\w+)\)/.exec(code.slice(parent.start));
    if (!register || !code.endsWith("return " + register[1])) continue;
    const prefix = /(\w+):AddCallback\(ModCallbacks\.(MC_\w+),$/.exec(code.slice(parent.start, block.start));
    if (!prefix || prefix[1] !== register[2]) continue;
    const fn = /^function\(([\w,]*)\)(.*)$/.exec(code.slice(block.start, match.index));
    if (!fn || /\bfunction\b|\bif (?:false|nil) then\b/.test(fn[2])) continue;
    result.push({ event: prefix[2], args: fn[1].split(","), body: fn[2], id: register[3] });
  }
  return result;
}

function hasEffect(code, { itemType, effect }) {
  const handlers = callbacks(code);
  const positive = (value) => {
    if (!value) return false;
    const literal = /^\d/.test(value) ? value
      : new RegExp(`\\blocal ${value} *= *(\\d+(?:\\.\\d+)?) *(?=;|local |function )`).exec(code)?.[1];
    return Number(literal) > 0;
  };
  // Follow the nearby enemy list into the loop. Unrelated player damage
  // elsewhere in a callback does not constitute a pulse.
  function damages(body, origin) {
    const query = /(\w+) *= *Isaac\.FindInRadius\(([\w.]+),([\w.]+),EntityPartition\.ENEMY\)/.exec(body);
    if (!query || (origin && query[2] !== origin) || !positive(query[3])) return false;
    const loop = /for \w+,(\w+) in ipairs\((\w+)\)do\b/.exec(body.slice(query.index));
    if (!loop || loop[2] !== query[1]) return false;
    const damage = new RegExp(`\\b${loop[1]}:TakeDamage\\(([\\w.]+),`);
    return positive(damage.exec(body.slice(query.index + loop.index))?.[1]);
  }

  return handlers.some(({ event, args, body, id }) => {
    const subject = args[1];
    if (!subject) return false;
    if (itemType === "active") {
      if (event !== "MC_USE_ITEM" || !new RegExp(`\\b${subject} *(?:~=|==) *${id}\\b`).test(body)) return false;
      if (effect === "damage_pulse") return damages(body);
      if (effect !== "planted_pulse") return false;
      const position = new RegExp(`(\\w+) *= *${args[3]}\\.Position\\b`).exec(body)?.[1];
      const fuse = /(\w+) *= *([1-9]\d*)\b/.exec(body)?.[1];
      if (!position || !fuse || body.includes("local " + position) || body.includes("local " + fuse)) return false;
      const countdown = new RegExp(`\\b${fuse} *= *${fuse} *- *1 *;? *if ${fuse} *(?:<=|==) *0 then\\b`);
      return handlers.some((update) => {
        if (update.event !== "MC_POST_UPDATE") return false;
        const timer = countdown.exec(update.body);
        return timer && damages(update.body.slice(timer.index).split(/\bend\b/)[0], position);
      });
    }
    if (itemType !== "passive" || !body.includes(`:HasCollectible(${id})`)) return false;
    if (effect === "stat_up" && event === "MC_EVALUATE_CACHE") {
      const stats = { Damage: "DAMAGE", MoveSpeed: "SPEED", Luck: "LUCK", ShotSpeed: "SHOTSPEED",
        TearRange: "RANGE", MaxFireDelay: "FIREDELAY" };
      return Object.entries(stats).some(([stat, flag]) => {
        const field = `${subject}\\.${stat}`;
        const op = stat === "MaxFireDelay" ? "-" : "\\+";
        return body.includes(`CacheFlag.CACHE_${flag}`)
          && positive(new RegExp(`\\b${field} *= *${field} *${op} *(\\w+(?:\\.\\d+)?)`).exec(body)?.[1]);
      });
    }
    if (effect === "arched_shot" && ["MC_POST_FIRE_TEAR", "MC_POST_TEAR_UPDATE"].includes(event)) {
      return new RegExp(`\\b${subject}\\.FallingSpeed *= *- *[1-9]`).test(body)
        && positive(new RegExp(`\\b${subject}\\.FallingAcceleration *= *(\\w+(?:\\.\\d+)?)`).exec(body)?.[1]);
    }
    if (effect === "wall_spark" && event === "MC_POST_TEAR_UPDATE") {
      const collision = body.split(`if ${subject}:CollidesWithGrid()then`)[1]?.split(/\bend\b/)[0];
      return collision && (/:FireTechLaser\(|\bEntityLaser\.ShootAngle\(/.test(collision) || damages(collision));
    }
    return false;
  });
}

export async function assertItemEffect({ packageDir, intent, surface = ENGINE_SURFACE }) {
  let source;
  try {
    source = await readFile(path.join(packageDir, PACKAGE_FILES.LUA), "utf8");
  } catch {
    throw new Error("Cannot read item.lua to verify the item effect.");
  }
  if (intent?.effect === "custom") {
    let spec;
    try {
      spec = JSON.parse(await readFile(path.join(packageDir, PACKAGE_FILES.SPEC), "utf8"));
    } catch {
      throw new Error("Cannot read spec.json to verify the custom effect.");
    }
    return assertCustomEffect({ source, spec, intent, surface });
  }
  if (!intent || !hasEffect(luaCode(source).trim().replace(/;$/, ""), intent)) {
    throw new Error("Could not verify the requested gameplay effect in item.lua.");
  }
}
