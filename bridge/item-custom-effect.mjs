// The package syntax check runs separately. Inspect a restricted authoring
// subset here without loading the module or evaluating Lua expressions.
const name = /^[a-zA-Z_]\w*$/;
const unsafe = /^(?:_G|_ENV|os|io|debug|package|ffi|require|include|load|loadfile|loadstring|dofile|rawget|rawset|getmetatable|setmetatable|collectgarbage|RegisterMod|ExecuteCommand|DebugString|ConsoleOutput|GetPersistentGameData|GetSaveSlot|SaveData|LoadData|HasData|RemoveData|DestroyGrid\w*|TryUnlock|IncreaseEventCounter|SaveGame|Exit)$/;
const builtins = new Set([
  "pairs", "ipairs", "next", "type", "tonumber", "tostring", "select",
  "math.abs", "math.ceil", "math.floor", "math.max", "math.min", "math.sqrt",
  "math.sin", "math.cos", "math.atan", "math.rad", "math.deg", "math.random",
  "table.insert", "table.remove", "table.unpack", "table.sort", "string.format",
]);

function check(ok, message) {
  if (!ok) throw new Error("Custom effect: " + message);
}

function strings(list, field, empty = false) {
  check(Array.isArray(list) && (empty || list.length) &&
    list.every((s) => typeof s === "string" && s.trim()), "invalid " + field);
  return list;
}

function tokenize(source) {
  const tokens = [];
  const pattern = /(?:--)?\[(=*)\[[\s\S]*?\]\1\]|--[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[a-zA-Z_]\w*|\d+(?:\.\d+)?|==|~=|<=|>=|\.\.\.?|\S/g;
  for (const [token, equals] of source.matchAll(pattern)) {
    if (token.startsWith("--")) continue;
    const trim = equals === undefined ? 1 : equals.length + 2;
    tokens.push(equals !== undefined || /^["']/.test(token)
      ? '"' + token.slice(trim, -trim) : token);
  }
  return tokens;
}

// Record function ownership so unused helpers cannot satisfy a declaration.
function functions(t, events) {
  const stack = [], owners = [], handlers = [], helpers = new Map();
  const metadata = new Set();
  let itemEnd = Infinity;
  const last = t.length - (t.at(-1) === ";" ? 2 : 1);
  let register, owner;
  for (const [i, word] of t.entries()) {
    owners[i] = owner;
    if (!stack.length && word === "local" && t[i + 1] === "Item" && t[i + 2] === "=" && t[i + 3] === "{") {
      metadata.clear();
      // Only direct keys of the local module constructor are metadata.
      let depth = 1;
      for (let j = i + 4; depth && j < t.length; j++) {
        if (depth === 1 && ["{", ",", ";"].includes(t[j - 1]) &&
            ["id", "name"].includes(t[j]) && t[j + 1] === "=") metadata.add(t[j]);
        if (t[j] === "{") depth++;
        if (t[j] === "}" && --depth === 0) itemEnd = j;
      }
    }
    if (word === "function") {
      const fn = { parent: owner, start: i, calls: new Set(), used: new Set(), art: [] };
      if (!stack.length && t[i + 2] === "." && t[i + 3] === "register") {
        check(!register && /^\( \w+ , \w+ \)$/.test(t.slice(i + 4, i + 9).join(" ")) &&
          t[last - 1] === "return" && t[last] === t[i + 1], "invalid Item.register");
        register = fn;
        fn.mod = t[i + 5];
      } else if (t[i - 1] === "local" && t[i + 2] === "(") {
        const key = t[i + 1];
        check(stack.length === (owner ? 1 : 0) && (!owner || owner === register) && !helpers.has(key),
          "define unique local helpers at module or register scope");
        helpers.set(key, fn);
      } else {
        const event = t[i - 2];
        check(register && owner === register && stack.length === 1 && t[i - 8] === register.mod &&
          t[i - 9] !== "." &&
          t.slice(i - 7, i - 2).join("") === ":AddCallback(ModCallbacks." &&
          t[i - 1] === "," && t[i + 1] === "(", "use direct inline mod:AddCallback handlers");
        check(events.has(event), "unknown callback " + event);
        fn.event = event;
        handlers.push(fn);
      }
      stack.push(fn);
      owner = fn;
    } else if (["if", "do", "repeat"].includes(word)) {
      check(word !== "if" || !["false", "nil"].includes(t[i + 1]), "remove disabled branches");
      stack.push(null);
    } else if (word === "end" || word === "until") {
      const fn = stack.pop();
      if (fn) {
        fn.end = i;
        owner = fn.parent;
      }
    }
  }
  check(register && handlers.length && !stack.length, "missing inline callback in Item.register");
  if (t[last] !== "Item") metadata.clear();
  return { handlers, helpers, owners, metadata, itemEnd };
}

function inspect(t, surface, events) {
  const { handlers, helpers, owners, metadata, itemEnd } = functions(t, events);
  const apis = new Set(surface.apis);
  const constants = new Set(surface.constants);
  const methods = new Map(), fields = new Map();
  for (const api of surface.apis) {
    const [, member] = api.split(/[.:]/);
    if (!member) continue;
    const index = api.includes(":") ? methods : fields;
    if (!index.has(member)) index.set(member, []);
    index.get(member).push(api);
  }

  const literals = new Map();
  for (const [i, word] of t.entries()) {
    const fn = owners[i], before = t[i - 1], after = t[i + 1];
    check(!unsafe.test(word), "unsafe API " + word);
    if (word === "[" && t[i + 1]?.startsWith('"')) {
      check(!unsafe.test(t[i + 1].slice(1)), "unsafe indexed access");
    }
    if (after === "=" && name.test(word)) {
      if (before === "local" && t[i + 2]?.startsWith('"') && t[i + 3] !== ".." && !literals.has(word)) {
        literals.set(word, t[i + 2].slice(1));
      } else {
        literals.set(word, null);
      }
    }
    const call = after === "(" || after === "{" || after?.startsWith('"');
    if (word === "]" || word === ")") check(!call, "indirect calls are unsupported");
    if (!name.test(word) || before === "function" ||
        /^(?:if|elseif|while|until|return|and|or|not|in|then|do|else|end|function)$/.test(word)) continue;
    const base = t[i - 2];
    let matches = [];
    if (before === ":") {
      if (word === "AddCallback") {
        check(handlers.some((h) => h.start === i + 6), "invalid AddCallback");
        continue;
      }
      check(call && methods.has(word), "unknown method :" + word);
      matches = methods.get(word);
      if (fn && ["Load", "Play"].includes(word)) {
        const arg = t[i + 2];
        check(after === "(" && [",", ")"].includes(t[i + 3]), "use a literal sprite path or animation");
        fn.art.push({ base, word, value: arg?.startsWith('"') ? arg.slice(1) : literals.get(arg) });
      }
    } else if (before === ".") {
      const api = base + "." + word;
      if (word === "register" && t[i - 3] === "function") continue;
      if (base === "Item" && t[i - 3] !== "." && i > itemEnd && metadata.has(word) && !call && after !== "=") continue;
      if (base === "ModCallbacks") {
        check(events.has(word), "unknown callback " + word);
        continue;
      }
      if (builtins.has(api)) continue;
      if (call || /^[A-Z]/.test(base) || base === "math") {
        check(call ? apis.has(api) : constants.has(api) || api === "math.pi" || (api === "Vector.Zero" && apis.has(api)),
          "unknown API " + api);
        matches = [api];
      } else {
        matches = fields.get(word) ?? [];
        if (after === "=" && /^[A-Z]/.test(word)) check(matches.length, "unknown field ." + word);
      }
    } else if (call) {
      if (builtins.has(word)) continue;
      const helper = helpers.get(word);
      if (helper && helper.start < i) {
        fn?.calls.add(helper);
        continue;
      }
      check(apis.has(word), "unknown function " + word);
      matches = [word];
    }
    if (!fn) continue;
    for (const api of matches) fn.used.add(api);
    // Queries, constructors and sprite changes alone are not gameplay.
    const spawn = matches.includes("Isaac.Spawn") && t[i + 2] === "EntityType" &&
      /^ENTITY_(BOMB|PICKUP|FAMILIAR|LASER|KNIFE)$/.test(t[i + 4]);
    if (spawn || (call && matches.some((api) => !api.startsWith("Sprite:") &&
        !["Entity:SetColor", "RNG:SetSeed"].includes(api) &&
        /[.:](?:Add|Apply|Fire|Take|Use|Give|Throw|Shoot|Charm|Kill|Explode|Bomb|Change|Set|Multiply|Remove|Revive|Deflect|Morph|Die|Open|Close|Clear|Follow|Evaluate|CheckFamiliar)/.test(api))) ||
        (before === "." && after === "=" && !/^(Color|TearColor|Visible|SpriteScale|SpriteOffset)$/.test(word) &&
          matches.some(api => !api.startsWith("Sprite.")))) {
      fn.action = true;
    }
  }
  const reachable = new Set(handlers);
  const used = new Set();
  for (const fn of reachable) {
    for (const helper of fn.calls) reachable.add(helper);
    for (const api of fn.used) used.add(api);
    if (fn.event) used.add("ModCallbacks." + fn.event);
  }
  return { reachable, used };
}

function checkAssets(spec, intent, reachable) {
  const assets = new Set((spec.effectAssets ?? []).map((asset) => asset.id));
  if (intent.hasCustomTears || spec.hasCustomTears || spec.tearAssets) assets.add("tear");
  for (const id of intent.composition.assets) {
    if (id !== "icon") check(assets.has(id), "missing declared asset " + id);
  }
  const expected = new Map();
  for (const id of assets) {
    const folder = id === "tear" ? "tears" : "effects";
    expected.set("gfx/" + folder + "/custom/" + spec.itemId + "/" + id + ".anm2", id);
  }
  const played = new Set();
  for (const fn of reachable) {
    const loaded = new Map();
    for (const { base, word, value } of fn.art) {
      if (word === "Load") {
        check(expected.has(value), "incorrect sprite load path");
        loaded.set(base, expected.get(value));
      } else if (loaded.has(base)) {
        const id = loaded.get(base);
        const valid = id === "tear" ? /^RegularTear(?:[1-9]|1[0-3])$/.test(value)
          : value === (id === "effect" ? "Play" : "Idle");
        if (valid) played.add(id);
      }
    }
  }
  for (const id of assets) check(played.has(id), "load and play " + id + " on the same sprite");
  if (intent.storyboard?.some(stage => stage.motion === "puddle")) {
    check([...reachable].some(fn => fn.art.some(call => call.word === "Play" && call.value === "Arm")),
      "play Arm once during the last 24 ticks of the pool");
    check([...reachable].some(fn => fn.used.has("EntityEffect:SetTimeout") || fn.used.has("Entity:Remove")),
      "expire the pool with its gameplay effect");
  }
}

export function assertCustomEffect({ source, spec, intent, surface }) {
  check(intent.fidelity === "exact" || (intent.fidelity === "lookalike" &&
    typeof intent.gap === "string" && intent.gap.trim()), "use exact or lookalike with a gap");
  for (const key of ["triggers", "callbacks", "apis", "actions", "assets"]) {
    strings(intent.composition?.[key], "composition." + key, key === "assets");
  }
  for (const key of ["callbacks", "apis", "constants"]) strings(surface?.[key], "surface." + key, true);
  check(spec && typeof spec === "object", "invalid spec.json");
  const events = new Set(surface.callbacks);
  const { reachable, used } = inspect(tokenize(source), surface, events);
  for (const event of [...intent.composition.callbacks, ...strings(spec.callbacksNeeded ?? [], "callbacksNeeded", true)]) {
    check(used.has("ModCallbacks." + event), "missing inline callback " + event);
  }
  for (const api of [...intent.composition.apis, ...strings(spec.requiredApis, "requiredApis", true)]) {
    check(used.has(api), "unknown or unused API " + api);
  }
  check([...reachable].some((fn) => fn.action), "missing gameplay action in a callback");
  checkAssets(spec, intent, reachable);
}
