import { access, readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { LuaFactory } from "wasmoon";
import {
  ANIMATED_EFFECT_CLIPS,
  computePackageManifest,
  EFFECT_CLIPS,
  getDeclaredEffectAssetPaths,
  isPathInside,
  ITEM_ID_PATTERN,
  MAX_TEXT_UTF8_BYTES,
  normalizeSafeRelativePath,
  PACKAGE_FILES,
  PACKAGE_SCHEMA_VERSION,
  REQUIRED_PACKAGE_FILES,
  VALID_ITEM_TYPES,
} from "./item-package.mjs";

export const LUA_VALIDATOR_ENGINE = "wasmoon";
export const LUA_VALIDATOR_VERSION = "Lua 5.4 (wasmoon)";

export const EXPECTED_ICON_WIDTH = 32;
export const EXPECTED_ICON_HEIGHT = 32;
export const EXPECTED_TEAR_ATLAS_WIDTH = 256;
export const EXPECTED_TEAR_ATLAS_HEIGHT = 64;
export const EXPECTED_DEFAULT_TEAR_ANIMATION = "RegularTear6";
export const REQUIRED_TEAR_ANIMATIONS = Object.freeze(
  Array.from({ length: 13 }, (_, index) => `RegularTear${index + 1}`),
);

export const FORBIDDEN_LUA_RULES = Object.freeze([
  {
    id: "forbidden-os-execute",
    label: "os.execute",
    regex: /\bos\s*(?:\.\s*execute\b|\[\s*['"]execute['"]\s*\])/,
  },
  {
    id: "forbidden-os-remove",
    label: "os.remove",
    regex: /\bos\s*(?:\.\s*remove\b|\[\s*['"]remove['"]\s*\])/,
  },
  {
    id: "forbidden-os-rename",
    label: "os.rename",
    regex: /\bos\s*(?:\.\s*rename\b|\[\s*['"]rename['"]\s*\])/,
  },
  {
    id: "forbidden-io-popen",
    label: "io.popen",
    regex: /\bio\s*(?:\.\s*popen\b|\[\s*['"]popen['"]\s*\])/,
  },
  {
    id: "forbidden-io-open",
    label: "io.open",
    regex: /\bio\s*(?:\.\s*open\b|\[\s*['"]open['"]\s*\])/,
  },
  {
    id: "forbidden-dofile",
    label: "dofile",
    regex: /\bdofile\b/,
  },
  {
    id: "forbidden-loadfile",
    label: "loadfile",
    regex: /\bloadfile\b/,
  },
  {
    id: "forbidden-package-loadlib",
    label: "package.loadlib",
    regex: /\bpackage\s*(?:\.\s*loadlib\b|\[\s*['"]loadlib['"]\s*\])/,
  },
  {
    id: "forbidden-ffi",
    label: "ffi.",
    regex: /\bffi\s*\.|\brequire\s*(?:\(\s*)?['"]ffi['"]/,
  },
  {
    id: "forbidden-debug-sethook",
    label: "debug.sethook",
    regex: /\bdebug\s*(?:\.\s*sethook\b|\[\s*['"]sethook['"]\s*\])/,
  },
  {
    id: "forbidden-debug-setmetatable",
    label: "debug.setmetatable",
    regex: /\bdebug\s*(?:\.\s*setmetatable\b|\[\s*['"]setmetatable['"]\s*\])/,
  },
  {
    id: "forbidden-debug-getregistry",
    label: "debug.getregistry",
    regex: /\bdebug\s*(?:\.\s*getregistry\b|\[\s*['"]getregistry['"]\s*\])/,
  },
]);

const CORE_FILE_SET = new Set(REQUIRED_PACKAGE_FILES);
const ALLOWED_SPEC_KEYS = new Set([
  "schemaVersion",
  "itemId",
  "name",
  "description",
  "quality",
  "itemType",
  "tags",
  "hasCustomTears",
  "callbacksNeeded",
  "requiredApis",
  "gameplaySummary",
  "testScenario",
  "maxCharges",
  "cacheFlags",
  "tearAssets",
  "effectAssets",
  "parts",
]);
const ALLOWED_TEST_SCENARIO_KEYS = new Set(["setup", "action", "expected", "continueCheck"]);
const ALLOWED_TEAR_ASSET_KEYS = new Set(["atlas", "anm2"]);

const luaFactory = new LuaFactory();

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function stripLuaCommentsPreservingLines(source) {
  const out = [];
  const len = source.length;
  let i = 0;

  function matchLongBracketOpen(pos) {
    if (source[pos] !== "[") return -1;
    let j = pos + 1;
    while (j < len && source[j] === "=") j++;
    if (j < len && source[j] === "[") {
      return j - pos - 1;
    }
    return -1;
  }

  function findLongBracketClose(pos, eqCount) {
    const closing = `]${"=".repeat(eqCount)}]`;
    const idx = source.indexOf(closing, pos);
    return idx === -1 ? -1 : idx + closing.length;
  }

  while (i < len) {
    const ch = source[i];

    // Line or block comment: -- or --[=[ ... ]=]
    if (ch === "-" && source[i + 1] === "-") {
      const eqCount = matchLongBracketOpen(i + 2);
      if (eqCount >= 0) {
        const bodyStart = i + 2 + eqCount + 2;
        const closeEnd = findLongBracketClose(bodyStart, eqCount);
        const end = closeEnd === -1 ? len : closeEnd;
        for (let k = i; k < end; k++) {
          out.push(source[k] === "\n" ? "\n" : " ");
        }
        i = end;
        continue;
      }
      while (i < len && source[i] !== "\n") {
        out.push(" ");
        i++;
      }
      continue;
    }

    // Quoted strings: '...' or "..."
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < len) {
        const cur = source[i];
        out.push(cur);
        if (cur === "\\" && i + 1 < len) {
          i++;
          out.push(source[i]);
          i++;
          continue;
        }
        i++;
        if (cur === quote || cur === "\n") break;
      }
      continue;
    }

    // Long strings: [=[ ... ]=]
    if (ch === "[") {
      const eqCount = matchLongBracketOpen(i);
      if (eqCount >= 0) {
        const bodyStart = i + eqCount + 2;
        const closeEnd = findLongBracketClose(bodyStart, eqCount);
        const end = closeEnd === -1 ? len : closeEnd;
        out.push(source.slice(i, end));
        i = end;
        continue;
      }
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}

export function checkForbiddenLuaPatterns(luaSource) {
  if (typeof luaSource !== "string" || luaSource.length === 0) {
    return [];
  }

  const sanitized = stripLuaCommentsPreservingLines(luaSource);
  const lines = sanitized.split(/\r?\n/);
  const issues = [];

  for (let index = 0; index < lines.length; index++) {
    const lineText = lines[index];
    const lineNumber = index + 1;
    for (const rule of FORBIDDEN_LUA_RULES) {
      if (rule.regex.test(lineText)) {
        issues.push({
          check: "lua-safety",
          code: rule.id,
          ruleId: rule.id,
          pattern: rule.label,
          message: `Forbidden Lua pattern "${rule.label}" detected on line ${lineNumber}`,
          line: lineNumber,
        });
      }
    }
  }

  return issues;
}

function extractLuaErrorLine(errorMessage) {
  if (typeof errorMessage !== "string") return null;
  const namedMatch = errorMessage.match(/\[string "item\.lua"\]:(\d+):/);
  if (namedMatch) return Number(namedMatch[1]);
  const genericMatch = errorMessage.match(/:(\d+):/);
  if (genericMatch) return Number(genericMatch[1]);
  return null;
}

export async function validateLuaSyntax(luaSource) {
  if (typeof luaSource !== "string" || luaSource.trim().length === 0) {
    return {
      valid: false,
      luaVersion: LUA_VALIDATOR_VERSION,
      runtimeVersion: "Lua 5.4",
      errors: [
        {
          check: "lua-syntax",
          code: "LUA_EMPTY",
          message: "item.lua must be a non-empty Lua source string",
        },
      ],
    };
  }

  const lua = await luaFactory.createEngine();
  try {
    // Pass source via a Lua global and compile with text-only load() without executing chunk.
    lua.global.set("__tboi_validate_source", luaSource);
    const result = await lua.doString(`
      local chunk, err = load(__tboi_validate_source, "item.lua", "t")
      if chunk == nil then
        return { ok = false, err = tostring(err), version = _VERSION }
      end
      return { ok = true, err = nil, version = _VERSION }
    `);

    const runtimeVersion = typeof result?.version === "string" ? result.version : "Lua 5.4";
    if (result?.ok) {
      return {
        valid: true,
        luaVersion: LUA_VALIDATOR_VERSION,
        runtimeVersion,
        errors: [],
      };
    }

    const message = String(result?.err || "Unknown Lua syntax error");
    const line = extractLuaErrorLine(message);
    return {
      valid: false,
      luaVersion: LUA_VALIDATOR_VERSION,
      runtimeVersion,
      errors: [
        {
          check: "lua-syntax",
          code: "LUA_SYNTAX_ERROR",
          message,
          ...(line !== null ? { line } : {}),
        },
      ],
    };
  } catch (error) {
    return {
      valid: false,
      luaVersion: LUA_VALIDATOR_VERSION,
      runtimeVersion: "Lua 5.4",
      errors: [
        {
          check: "lua-syntax",
          code: "LUA_VALIDATOR_ERROR",
          message: `Lua validator engine error: ${error?.message || String(error)}`,
        },
      ],
    };
  } finally {
    lua.global.close();
  }
}

function decodeXmlEntities(raw, line) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch !== "&") {
      out += ch;
      i++;
      continue;
    }
    const semi = raw.indexOf(";", i + 1);
    if (semi === -1) {
      return { ok: false, error: "Unterminated XML entity reference", line };
    }
    const entity = raw.slice(i + 1, semi);
    if (entity === "amp") out += "&";
    else if (entity === "lt") out += "<";
    else if (entity === "gt") out += ">";
    else if (entity === "quot") out += '"';
    else if (entity === "apos") out += "'";
    else if (/^#[0-9]+$/.test(entity)) {
      const codePoint = Number.parseInt(entity.slice(1), 10);
      if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
        return { ok: false, error: `Invalid numeric XML entity &${entity};`, line };
      }
      out += String.fromCodePoint(codePoint);
    } else if (/^#x[0-9a-fA-F]+$/.test(entity)) {
      const codePoint = Number.parseInt(entity.slice(2), 16);
      if (!Number.isInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
        return { ok: false, error: `Invalid hex XML entity &${entity};`, line };
      }
      out += String.fromCodePoint(codePoint);
    } else {
      return { ok: false, error: `Unknown XML entity &${entity};`, line };
    }
    i = semi + 1;
  }
  return { ok: true, value: out };
}

function isXmlWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isXmlNameStart(ch) {
  return ch !== undefined && /[A-Za-z_]/.test(ch);
}

function isXmlNameChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_.:-]/.test(ch);
}

export function parseXmlDocument(xmlSource) {
  if (typeof xmlSource !== "string" || xmlSource.trim().length === 0) {
    return { ok: false, error: "XML document is empty", line: 1 };
  }

  let src = xmlSource;
  if (src.startsWith("\uFEFF")) {
    src = src.slice(1);
  }

  const len = src.length;
  let pos = 0;
  let line = 1;
  let root = null;
  let seenProlog = false;
  const stack = [];

  function advance(count = 1) {
    for (let k = 0; k < count && pos < len; k++) {
      if (src[pos] === "\n") line++;
      pos++;
    }
  }

  function skipWhitespace() {
    while (pos < len && isXmlWhitespace(src[pos])) {
      advance(1);
    }
  }

  function readName() {
    if (!isXmlNameStart(src[pos])) return null;
    const start = pos;
    advance(1);
    while (pos < len && isXmlNameChar(src[pos])) {
      advance(1);
    }
    return src.slice(start, pos);
  }

  while (pos < len) {
    if (src[pos] !== "<") {
      const textStart = pos;
      const textLine = line;
      while (pos < len && src[pos] !== "<") {
        if (src.startsWith("]]>", pos)) {
          return { ok: false, error: 'Illegal "]]>" sequence in XML text', line };
        }
        advance(1);
      }
      const text = src.slice(textStart, pos);
      if (stack.length === 0) {
        if (text.trim().length > 0) {
          return { ok: false, error: "Unexpected text content outside root XML element", line: textLine };
        }
      } else {
        const decoded = decodeXmlEntities(text, textLine);
        if (!decoded.ok) return decoded;
      }
      continue;
    }

    // Comments: <!-- ... -->
    if (src.startsWith("<!--", pos)) {
      const commentLine = line;
      advance(4);
      const endIdx = src.indexOf("-->", pos);
      if (endIdx === -1) {
        return { ok: false, error: "Unclosed XML comment", line: commentLine };
      }
      const body = src.slice(pos, endIdx);
      if (body.includes("--")) {
        return { ok: false, error: 'XML comment must not contain "--"', line: commentLine };
      }
      advance(endIdx - pos + 3);
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (src.startsWith("<![CDATA[", pos)) {
      const cdataLine = line;
      if (stack.length === 0) {
        return { ok: false, error: "CDATA section is not allowed outside root element", line: cdataLine };
      }
      advance(9);
      const endIdx = src.indexOf("]]>", pos);
      if (endIdx === -1) {
        return { ok: false, error: "Unclosed CDATA section", line: cdataLine };
      }
      advance(endIdx - pos + 3);
      continue;
    }

    // Processing instruction / XML declaration: <? ... ?>
    if (src.startsWith("<?", pos)) {
      const piLine = line;
      const isXmlDecl = /^<\?xml(?:\s|\?>)/i.test(src.slice(pos));
      if (isXmlDecl && (root !== null || stack.length > 0 || seenProlog)) {
        return { ok: false, error: "XML declaration must appear only once at the start of the document", line: piLine };
      }
      advance(2);
      const endIdx = src.indexOf("?>", pos);
      if (endIdx === -1) {
        return { ok: false, error: "Unclosed XML processing instruction", line: piLine };
      }
      if (isXmlDecl) seenProlog = true;
      advance(endIdx - pos + 2);
      continue;
    }

    // Closing tag: </name>
    if (src.startsWith("</", pos)) {
      const closeLine = line;
      advance(2);
      const tagName = readName();
      if (!tagName) {
        return { ok: false, error: "Invalid XML closing tag name", line: closeLine };
      }
      skipWhitespace();
      if (src[pos] !== ">") {
        return { ok: false, error: `Expected ">" to close </${tagName}>`, line };
      }
      advance(1);
      if (stack.length === 0) {
        return { ok: false, error: `Unexpected closing tag </${tagName}> with no matching opening tag`, line: closeLine };
      }
      const open = stack.pop();
      if (open.tag !== tagName) {
        return {
          ok: false,
          error: `Mismatched XML closing tag </${tagName}> (expected </${open.tag}> opened on line ${open.line})`,
          line: closeLine,
        };
      }
      continue;
    }

    // Opening or self-closing tag: <name ...> or <name ... />
    const tagLine = line;
    advance(1); // consume '<'
    const tagName = readName();
    if (!tagName) {
      return { ok: false, error: "Invalid XML tag name", line: tagLine };
    }

    const attrs = {};
    let selfClosing = false;
    let tagClosed = false;

    while (pos < len) {
      const wsBefore = pos;
      skipWhitespace();
      const hadWhitespace = pos > wsBefore;

      if (src.startsWith("/>", pos)) {
        selfClosing = true;
        tagClosed = true;
        advance(2);
        break;
      }
      if (src[pos] === ">") {
        tagClosed = true;
        advance(1);
        break;
      }
      if (!hadWhitespace) {
        return { ok: false, error: `Expected whitespace before attribute in <${tagName}>`, line };
      }

      const attrLine = line;
      const attrName = readName();
      if (!attrName) {
        return { ok: false, error: `Invalid attribute name in <${tagName}>`, line: attrLine };
      }
      if (Object.hasOwn(attrs, attrName)) {
        return { ok: false, error: `Duplicate XML attribute "${attrName}" on <${tagName}>`, line: attrLine };
      }

      skipWhitespace();
      if (src[pos] !== "=") {
        return { ok: false, error: `Expected "=" after attribute "${attrName}" in <${tagName}>`, line };
      }
      advance(1);
      skipWhitespace();

      const quote = src[pos];
      if (quote !== '"' && quote !== "'") {
        return { ok: false, error: `Attribute "${attrName}" value must be quoted in <${tagName}>`, line };
      }
      advance(1);

      const valStart = pos;
      while (pos < len && src[pos] !== quote) {
        if (src[pos] === "<") {
          return { ok: false, error: `Unescaped "<" in attribute "${attrName}" value`, line };
        }
        advance(1);
      }
      if (pos >= len) {
        return { ok: false, error: `Unterminated attribute "${attrName}" value in <${tagName}>`, line: attrLine };
      }
      const rawValue = src.slice(valStart, pos);
      advance(1); // closing quote

      const decoded = decodeXmlEntities(rawValue, attrLine);
      if (!decoded.ok) return decoded;
      attrs[attrName] = decoded.value;
    }

    if (!tagClosed) {
      return { ok: false, error: `Unclosed opening tag <${tagName}>`, line: tagLine };
    }

    const node = {
      tag: tagName,
      attrs,
      children: [],
      line: tagLine,
    };

    if (stack.length === 0) {
      if (root !== null) {
        return { ok: false, error: `Multiple root XML elements found (<${root.tag}> and <${tagName}>)`, line: tagLine };
      }
      root = node;
    } else {
      stack[stack.length - 1].children.push(node);
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    return {
      ok: false,
      error: `Unclosed XML tag <${unclosed.tag}> opened on line ${unclosed.line}`,
      line: unclosed.line,
    };
  }

  if (!root) {
    return { ok: false, error: "XML document contains no root element", line: 1 };
  }

  return { ok: true, root };
}

export function validateItemXml(xmlSource, spec = null) {
  const errors = [];
  const warnings = [];

  if (typeof xmlSource !== "string" || xmlSource.trim().length === 0) {
    errors.push({
      check: "xml",
      code: "XML_EMPTY",
      message: "item.xml must be a non-empty XML string",
    });
    return { valid: false, element: null, attributes: null, errors, warnings };
  }

  const parsed = parseXmlDocument(xmlSource);
  if (!parsed.ok) {
    errors.push({
      check: "xml",
      code: "XML_MALFORMED",
      message: parsed.error,
      ...(parsed.line ? { line: parsed.line } : {}),
    });
    return { valid: false, element: null, attributes: null, errors, warnings };
  }

  const root = parsed.root;
  const attrs = root.attrs;

  if (root.tag !== "passive" && root.tag !== "active") {
    errors.push({
      check: "xml",
      code: "XML_INVALID_ROOT_TAG",
      message: `Expected <passive> or <active> collectible element, got <${root.tag}>`,
      line: root.line,
    });
  } else if (spec?.itemType && root.tag !== spec.itemType) {
    errors.push({
      check: "xml",
      code: "XML_ITEM_TYPE_MISMATCH",
      message: `XML tag <${root.tag}> does not match spec.itemType "${spec.itemType}"`,
      line: root.line,
    });
  }

  // id attribute (optional in Isaac XML, must match spec.itemId when present)
  if (attrs.id !== undefined) {
    if (!ITEM_ID_PATTERN.test(attrs.id)) {
      errors.push({
        check: "xml",
        code: "XML_INVALID_ID",
        message: `XML id attribute ${JSON.stringify(attrs.id)} does not match ${ITEM_ID_PATTERN}`,
        line: root.line,
      });
    } else if (spec?.itemId && attrs.id !== spec.itemId) {
      errors.push({
        check: "xml",
        code: "XML_ID_MISMATCH",
        message: `XML id "${attrs.id}" does not match spec.itemId "${spec.itemId}"`,
        line: root.line,
      });
    }
  }

  // name attribute
  if (attrs.name === undefined || attrs.name.trim().length === 0) {
    errors.push({
      check: "xml",
      code: "XML_MISSING_ATTR",
      message: 'XML element is missing required non-empty attribute "name"',
      line: root.line,
    });
  } else {
    const nameBytes = Buffer.byteLength(attrs.name, "utf8");
    if (nameBytes > MAX_TEXT_UTF8_BYTES) {
      errors.push({
        check: "xml",
        code: "XML_TEXT_TOO_LONG",
        message: `XML name attribute exceeds ${MAX_TEXT_UTF8_BYTES} UTF-8 bytes (got ${nameBytes})`,
        line: root.line,
      });
    }
    if (typeof spec?.name === "string" && attrs.name !== spec.name) {
      errors.push({
        check: "xml",
        code: "XML_NAME_MISMATCH",
        message: `XML name ${JSON.stringify(attrs.name)} does not match spec.name ${JSON.stringify(spec.name)}`,
        line: root.line,
      });
    }
  }

  // description attribute
  if (attrs.description === undefined || attrs.description.trim().length === 0) {
    errors.push({
      check: "xml",
      code: "XML_MISSING_ATTR",
      message: 'XML element is missing required non-empty attribute "description"',
      line: root.line,
    });
  } else {
    const descBytes = Buffer.byteLength(attrs.description, "utf8");
    if (descBytes > MAX_TEXT_UTF8_BYTES) {
      errors.push({
        check: "xml",
        code: "XML_TEXT_TOO_LONG",
        message: `XML description attribute exceeds ${MAX_TEXT_UTF8_BYTES} UTF-8 bytes (got ${descBytes})`,
        line: root.line,
      });
    }
    if (typeof spec?.description === "string" && attrs.description !== spec.description) {
      errors.push({
        check: "xml",
        code: "XML_DESCRIPTION_MISMATCH",
        message: `XML description ${JSON.stringify(attrs.description)} does not match spec.description ${JSON.stringify(spec.description)}`,
        line: root.line,
      });
    }
  }

  // quality attribute
  if (attrs.quality === undefined) {
    errors.push({
      check: "xml",
      code: "XML_MISSING_ATTR",
      message: 'XML element is missing required attribute "quality"',
      line: root.line,
    });
  } else if (!/^[0-4]$/.test(attrs.quality)) {
    errors.push({
      check: "xml",
      code: "XML_INVALID_QUALITY",
      message: `XML quality attribute must be an integer 0–4, got ${JSON.stringify(attrs.quality)}`,
      line: root.line,
    });
  } else if (Number.isInteger(spec?.quality) && Number(attrs.quality) !== spec.quality) {
    errors.push({
      check: "xml",
      code: "XML_QUALITY_MISMATCH",
      message: `XML quality "${attrs.quality}" does not match spec.quality ${spec.quality}`,
      line: root.line,
    });
  }

  // gfx attribute
  if (attrs.gfx === undefined || attrs.gfx.trim().length === 0) {
    errors.push({
      check: "xml",
      code: "XML_MISSING_ATTR",
      message: 'XML element is missing required attribute "gfx"',
      line: root.line,
    });
  } else if (typeof spec?.itemId === "string" && ITEM_ID_PATTERN.test(spec.itemId)) {
    const expectedGfx = `custom/${spec.itemId}.png`;
    if (attrs.gfx !== expectedGfx) {
      errors.push({
        check: "xml",
        code: "XML_GFX_MISMATCH",
        message: `XML gfx ${JSON.stringify(attrs.gfx)} must match custom icon path ${JSON.stringify(expectedGfx)}`,
        line: root.line,
      });
    }
  }

  // maxcharges for active items
  const isActive = spec?.itemType === "active" || root.tag === "active";
  if (isActive) {
    if (attrs.maxcharges === undefined) {
      errors.push({
        check: "xml",
        code: "XML_INVALID_MAXCHARGES",
        message: 'Active item XML must declare a valid "maxcharges" attribute (integer 0–12)',
        line: root.line,
      });
    } else if (!/^(?:[0-9]|1[0-2])$/.test(attrs.maxcharges)) {
      errors.push({
        check: "xml",
        code: "XML_INVALID_MAXCHARGES",
        message: `Active item XML maxcharges must be an integer 0–12, got ${JSON.stringify(attrs.maxcharges)}`,
        line: root.line,
      });
    } else if (Number.isInteger(spec?.maxCharges) && Number(attrs.maxcharges) !== spec.maxCharges) {
      errors.push({
        check: "xml",
        code: "XML_MAXCHARGES_MISMATCH",
        message: `XML maxcharges "${attrs.maxcharges}" does not match spec.maxCharges ${spec.maxCharges}`,
        line: root.line,
      });
    }
  } else if (attrs.maxcharges !== undefined) {
    warnings.push({
      check: "xml",
      code: "XML_UNEXPECTED_MAXCHARGES",
      message: `Passive item XML declares maxcharges=${JSON.stringify(attrs.maxcharges)}`,
      line: root.line,
    });
  }

  return {
    valid: errors.length === 0,
    element: root.tag,
    attributes: { ...attrs },
    errors,
    warnings,
  };
}

function validateTearAnm2Xml(anm2Source, relPath) {
  const errors = [];
  const parsed = parseXmlDocument(anm2Source);
  if (!parsed.ok) {
    errors.push({
      check: "images",
      code: "TEAR_ANM2_MALFORMED",
      message: `${relPath} is not well-formed XML: ${parsed.error}`,
      ...(parsed.line ? { line: parsed.line } : {}),
    });
    return errors;
  }

  const root = parsed.root;
  if (root.tag !== "AnimatedActor") {
    errors.push({
      check: "images",
      code: "TEAR_ANM2_INVALID_ROOT",
      message: `${relPath} root element must be <AnimatedActor>, got <${root.tag}>`,
      line: root.line,
    });
    return errors;
  }

  const animationsEl = root.children.find((child) => child.tag === "Animations");
  if (!animationsEl) {
    errors.push({
      check: "images",
      code: "TEAR_ANM2_MISSING_ANIMATIONS",
      message: `${relPath} is missing <Animations> element`,
      line: root.line,
    });
    return errors;
  }

  if (animationsEl.attrs.DefaultAnimation !== EXPECTED_DEFAULT_TEAR_ANIMATION) {
    errors.push({
      check: "images",
      code: "TEAR_ANM2_DEFAULT_ANIMATION",
      message: `${relPath} <Animations DefaultAnimation> must be "${EXPECTED_DEFAULT_TEAR_ANIMATION}", got ${JSON.stringify(animationsEl.attrs.DefaultAnimation ?? null)}`,
      line: animationsEl.line,
    });
  }

  // Legacy clips may omit tracks, but a V2 animation cannot address a V1 sheet.
  for (const clip of animationsEl.children) {
    const tracks = clip.children.find(node => node.tag === "LayerAnimations");
    if (tracks?.children.some(track => track.children.some(({ attrs }) =>
      Number(attrs.YCrop) + Number(attrs.Height) > EXPECTED_TEAR_ATLAS_HEIGHT ||
      Number(attrs.XCrop) + Number(attrs.Width) > EXPECTED_TEAR_ATLAS_WIDTH))) {
      errors.push({ check: "images", code: "TEAR_ANM2_INVALID_CROP",
        message: `${relPath} references frames outside the legacy tear atlas`, line: clip.line });
      break;
    }
  }

  const declaredNames = new Set(
    animationsEl.children
      .filter((child) => child.tag === "Animation" && typeof child.attrs.Name === "string")
      .map((child) => child.attrs.Name),
  );

  const missing = REQUIRED_TEAR_ANIMATIONS.filter((name) => !declaredNames.has(name));
  if (missing.length > 0) {
    errors.push({
      check: "images",
      code: "TEAR_ANM2_MISSING_ANIMATIONS",
      message: `${relPath} is missing required tear animations: ${missing.join(", ")}`,
      line: animationsEl.line,
    });
  }

  return errors;
}

const animatedTearClips = Object.fromEntries(REQUIRED_TEAR_ANIMATIONS.map((name, row) =>
  [name, Array.from({ length: 8 }, (_, col) => row * 8 + col)]));

function validateAtlasAnm2(source, asset, clips, animated) {
  const tear = asset.id === "tear";
  const defaultName = tear ? EXPECTED_DEFAULT_TEAR_ANIMATION : Object.keys(clips)[0];
  const fail = (code, message) => [{ check: "images", code: (tear ? "TEAR_ANM2_" : "EFFECT_ANM2_") + code, message: `${asset.anm2}: ${message}` }];
  const parsed = parseXmlDocument(source);
  if (!parsed.ok) return fail("MALFORMED", parsed.error);
  const { root } = parsed;
  if (root.tag !== "AnimatedActor") return fail("INVALID_ROOT", "Expected <AnimatedActor>");

  function single(parent, tag) {
    const children = parent?.children.filter((node) => node.tag === tag);
    return children?.length === 1 ? children[0] : null;
  }

  if (animated && single(root, "Info")?.attrs.Fps !== "30") {
    return fail("INVALID_TIMING", "Expected 30 fps");
  }
  const content = single(root, "Content");
  const sheet = single(single(content, "Spritesheets"), "Spritesheet");
  const layer = single(single(content, "Layers"), "Layer");
  if (sheet?.attrs.Path !== path.posix.basename(asset.atlas) || sheet.attrs.Id !== "0" ||
      layer?.attrs.Id !== "0" || layer.attrs.SpritesheetId !== "0") {
    return fail("INVALID_SHEET", "Expected one layer referencing the adjacent atlas");
  }

  const animations = single(root, "Animations");
  const names = Object.keys(clips);
  if (animations?.attrs.DefaultAnimation !== defaultName || animations.children.length !== names.length) {
    return fail("INVALID_ANIMATIONS", `Expected ${names.join(", ")} with default ${defaultName}`);
  }
  for (const [name, indices] of Object.entries(clips)) {
    const clip = animations.children.find((node) => node.tag === "Animation" && node.attrs.Name === name);
    const track = single(single(clip, "LayerAnimations"), "LayerAnimation");
    if (track?.attrs.LayerId !== "0" || track.children.length !== indices.length) {
      return fail("INVALID_ANIMATIONS", `Expected ${name} with ${indices.length} layer frame(s)`);
    }
    const delay = name === "Play" ? 1 : 2;
    if (animated) {
      const duration = String(indices.length * delay);
      const rootTrack = single(clip, "RootAnimation");
      if (clip.attrs.FrameNum !== duration || clip.attrs.Loop !== String(name !== "Play") ||
          rootTrack?.children.length !== 1 || single(rootTrack, "Frame")?.attrs.Delay !== duration) {
        return fail("INVALID_TIMING", `${name} requires ${duration} ticks and Loop="${name !== "Play"}"`);
      }
    }
    for (const [index, frame] of track.children.entries()) {
      const { XCrop, YCrop, Width, Height } = frame.attrs;
      if (animated && frame.attrs.Delay !== String(delay)) {
        return fail("INVALID_TIMING", `${name} frame ${index} requires Delay="${delay}"`);
      }
      const cell = indices[index];
      const x = tear ? cell % 8 : cell;
      const y = tear ? Math.floor(cell / 8) : 0;
      if (frame.tag !== "Frame" || XCrop !== String(x * 32) || YCrop !== String(y * 32) ||
          Width !== "32" || Height !== "32") {
        return fail("INVALID_CROP", `${name} frame ${index} must crop atlas cell ${indices[index]}`);
      }
    }
  }
  return [];
}

// Used by both package validation and library previews. The XML never supplies a file to open.
export async function decodePartAtlas(asset, png, xml) {
  const image = sharp(png, { limitInputPixels: 1024 * 1024 });
  const { format, width, height } = await image.metadata();
  if (format !== "png" || width > 1024 || height > 1024) throw new Error("Expected a PNG atlas up to 1024x1024.");
  const parsed = parseXmlDocument(xml);
  if (!parsed.ok) throw new Error(parsed.error);
  const { root } = parsed;
  function single(parent, tag) {
    const matches = parent.children.filter(node => node.tag === tag);
    if (matches.length !== 1) throw new Error(`Expected one ${tag}.`);
    return matches[0];
  }
  const content = single(root, "Content");
  const sheet = single(single(content, "Spritesheets"), "Spritesheet");
  const layer = single(single(content, "Layers"), "Layer");
  if (root.tag !== "AnimatedActor" || single(root, "Info").attrs.Fps !== "30" ||
      sheet.attrs.Path !== `${asset.id}.png` || sheet.attrs.Id !== "0" ||
      layer.attrs.Id !== "0" || layer.attrs.SpritesheetId !== "0") {
    throw new Error("Expected a 30 fps actor with one layer referencing the adjacent atlas.");
  }
  const animations = single(root, "Animations");
  if (animations.attrs.DefaultAnimation !== asset.clips[0] || animations.children.length !== asset.clips.length) {
    throw new Error("Expected the declared animations and default clip.");
  }
  const cells = new Set();
  let geometry;
  const clips = asset.clips.map(name => {
    const clip = animations.children.find(node => node.tag === "Animation" && node.attrs.Name === name);
    if (!clip || !["true", "false"].includes(clip.attrs.Loop)) throw new Error(`Invalid clip ${name}.`);
    const track = single(single(clip, "LayerAnimations"), "LayerAnimation");
    if (track.attrs.LayerId !== "0" || !track.children.length || track.children.length > 32) {
      throw new Error(`Expected 1 to 32 layer frames for ${name}.`);
    }
    let ticks = 0;
    for (const { tag, attrs } of track.children) {
      const w = Number(attrs.Width), h = Number(attrs.Height);
      const x = Number(attrs.XCrop), y = Number(attrs.YCrop);
      const px = Number(attrs.XPivot), py = Number(attrs.YPivot);
      const delay = Number(attrs.Delay);
      const cell = `${x},${y}`;
      geometry ??= [w, h, px, py];
      if (tag !== "Frame" || !Number.isInteger(w) || w < 8 || w > 128 || !Number.isInteger(h) || h < 8 || h > 128 ||
          !(px >= 0 && px <= w && py >= 0 && py <= h) || geometry.some((n, i) => n !== [w, h, px, py][i]) ||
          width % w || height % h || !(x >= 0 && x % w === 0 && x + w <= width && y >= 0 && y % h === 0 && y + h <= height) ||
          cells.has(cell) || !Number.isInteger(delay) || delay < 1 || delay > 300) {
        throw new Error(`Invalid frame geometry, crop or delay in ${name}.`);
      }
      cells.add(cell);
      ticks += delay;
    }
    const rootTrack = single(clip, "RootAnimation");
    if (clip.attrs.FrameNum !== String(ticks) || rootTrack.children.length !== 1 ||
        single(rootTrack, "Frame").attrs.Delay !== String(ticks)) {
      throw new Error(`Invalid duration for ${name}.`);
    }
    return { name, loop: clip.attrs.Loop === "true", frames: track.children };
  });
  return { pixels: await image.ensureAlpha().raw().toBuffer(), width, clips };
}

async function validateEffectImages(dir, spec) {
  try {
    getDeclaredEffectAssetPaths(spec);
  } catch (error) {
    return [{ check: "images", code: "EFFECT_ASSETS_INVALID", message: error.message }];
  }
  const errors = [];
  for (const part of spec?.parts ?? []) {
    try {
      const png = await readFile(path.join(dir, part.atlas));
      const xml = await readFile(path.join(dir, part.anm2), "utf8");
      await decodePartAtlas(part, png, xml);
    } catch (error) {
      errors.push({ check: "images", code: "PART_ASSET_INVALID", message: `${part.id}: ${error.message}` });
    }
  }
  for (const asset of spec?.effectAssets ?? []) {
    const clips = EFFECT_CLIPS[asset.id];
    const animatedClips = ANIMATED_EFFECT_CLIPS[asset.id];
    const animatedWidth = Object.values(animatedClips).flat().length * 32;
    const atlas = await inspectPngDimensions(path.join(dir, asset.atlas), {
      expectedWidth: Object.values(clips).flat().length * 32,
      expectedHeight: 32,
      alternative: [animatedWidth, 32],
      label: asset.atlas,
      codePrefix: "EFFECT_ATLAS",
    });
    errors.push(...atlas.errors);
    try {
      const source = await readFile(path.join(dir, asset.anm2), "utf8");
      const animated = atlas.metadata?.width === animatedWidth;
      errors.push(...validateAtlasAnm2(source, asset, animated ? animatedClips : clips, animated));
    } catch (error) {
      errors.push({
        check: "images",
        code: error.code === "ENOENT" ? "EFFECT_ANM2_MISSING" : "EFFECT_ANM2_READ_ERROR",
        message: `Failed to read ${asset.anm2}: ${error.message}`,
      });
    }
  }
  return errors;
}

async function inspectPngDimensions(filePath, { expectedWidth, expectedHeight, alternative, label, codePrefix }) {
  const errors = [];
  if (!(await fileExists(filePath))) {
    errors.push({
      check: "images",
      code: `${codePrefix}_MISSING`,
      message: `Missing required image file: ${label}`,
    });
    return { metadata: null, errors };
  }

  let metadata;
  try {
    metadata = await sharp(filePath).metadata();
    // Decode pixels to catch truncated or corrupt PNG streams that still have a readable header.
    await sharp(filePath).raw().toBuffer();
  } catch (error) {
    errors.push({
      check: "images",
      code: `${codePrefix}_CORRUPT`,
      message: `${label} is corrupt or unreadable: ${error?.message || String(error)}`,
    });
    return { metadata: null, errors };
  }

  if (metadata.format !== "png") {
    errors.push({
      check: "images",
      code: `${codePrefix}_INVALID_FORMAT`,
      message: `${label} must be a PNG image, got ${JSON.stringify(metadata.format ?? "unknown")}`,
    });
  }

  const sizes = [[expectedWidth, expectedHeight]];
  if (alternative) sizes.push(alternative);
  if (!sizes.some(([w, h]) => metadata.width === w && metadata.height === h)) {
    errors.push({
      check: "images",
      code: `${codePrefix}_INVALID_DIMENSIONS`,
      message: `${label} must be ${sizes.map(size => size.join("x")).join(" or ")}, got ${metadata.width ?? "?"}x${metadata.height ?? "?"}`,
    });
  }

  return { metadata, errors };
}

export async function validatePackageImages(packageDir, spec = null) {
  const resolvedDir = path.resolve(packageDir);
  const errors = [];
  const warnings = [];

  const iconPath = path.join(resolvedDir, PACKAGE_FILES.ICON);
  const iconCheck = await inspectPngDimensions(iconPath, {
    expectedWidth: EXPECTED_ICON_WIDTH,
    expectedHeight: EXPECTED_ICON_HEIGHT,
    label: PACKAGE_FILES.ICON,
    codePrefix: "ICON",
  });
  errors.push(...iconCheck.errors);
  errors.push(...await validateEffectImages(resolvedDir, spec));

  const hasDeclaredTearAssets = Boolean(
    isPlainObject(spec?.tearAssets) &&
      (spec.tearAssets.atlas !== undefined || spec.tearAssets.anm2 !== undefined),
  );
  const shouldValidateTears = spec?.hasCustomTears === true || hasDeclaredTearAssets;

  let tearAtlasMetadata = null;
  if (shouldValidateTears) {
    let atlasRel = PACKAGE_FILES.TEAR_ATLAS;
    let anm2Rel = PACKAGE_FILES.TEAR_ANM2;

    if (spec?.tearAssets?.atlas !== undefined) {
      try {
        atlasRel = normalizeSafeRelativePath(spec.tearAssets.atlas, "spec.tearAssets.atlas");
      } catch (error) {
        errors.push({
          check: "images",
          code: "TEAR_ATLAS_INVALID_PATH",
          message: error.message,
        });
        atlasRel = null;
      }
    }

    if (spec?.tearAssets?.anm2 !== undefined) {
      try {
        anm2Rel = normalizeSafeRelativePath(spec.tearAssets.anm2, "spec.tearAssets.anm2");
      } catch (error) {
        errors.push({
          check: "images",
          code: "TEAR_ANM2_INVALID_PATH",
          message: error.message,
        });
        anm2Rel = null;
      }
    }

    if (atlasRel) {
      const atlasFullPath = path.resolve(resolvedDir, atlasRel);
      if (!isPathInside(resolvedDir, atlasFullPath)) {
        errors.push({
          check: "images",
          code: "TEAR_ATLAS_INVALID_PATH",
          message: `Tear atlas path escapes package directory: ${atlasRel}`,
        });
      } else {
        const tearCheck = await inspectPngDimensions(atlasFullPath, {
          expectedWidth: EXPECTED_TEAR_ATLAS_WIDTH,
          expectedHeight: EXPECTED_TEAR_ATLAS_HEIGHT,
          alternative: [256, 416],
          label: atlasRel,
          codePrefix: "TEAR_ATLAS",
        });
        tearAtlasMetadata = tearCheck.metadata;
        errors.push(...tearCheck.errors);
      }
    }

    if (anm2Rel) {
      const anm2FullPath = path.resolve(resolvedDir, anm2Rel);
      if (!isPathInside(resolvedDir, anm2FullPath)) {
        errors.push({
          check: "images",
          code: "TEAR_ANM2_INVALID_PATH",
          message: `Tear ANM2 path escapes package directory: ${anm2Rel}`,
        });
      } else if (!(await fileExists(anm2FullPath))) {
        errors.push({
          check: "images",
          code: "TEAR_ANM2_MISSING",
          message: `Missing required tear animation file: ${anm2Rel}`,
        });
      } else {
        try {
          const anm2Source = await readFile(anm2FullPath, "utf8");
          if (tearAtlasMetadata?.height === 416 && atlasRel) {
            errors.push(...validateAtlasAnm2(anm2Source, { id: "tear", atlas: atlasRel, anm2: anm2Rel }, animatedTearClips, true));
          } else {
            errors.push(...validateTearAnm2Xml(anm2Source, anm2Rel));
          }
        } catch (error) {
          errors.push({
            check: "images",
            code: "TEAR_ANM2_READ_ERROR",
            message: `Failed to read ${anm2Rel}: ${error?.message || String(error)}`,
          });
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    icon: iconCheck.metadata
      ? {
          format: iconCheck.metadata.format,
          width: iconCheck.metadata.width,
          height: iconCheck.metadata.height,
        }
      : null,
    tearAtlas: tearAtlasMetadata
      ? {
          format: tearAtlasMetadata.format,
          width: tearAtlasMetadata.width,
          height: tearAtlasMetadata.height,
        }
      : null,
    errors,
    warnings,
  };
}

function validateStringArrayField(value, fieldName, errors) {
  if (!Array.isArray(value)) {
    errors.push({
      check: "spec",
      code: "SPEC_INVALID_FIELD",
      message: `${fieldName} must be an array of strings`,
    });
    return;
  }
  const seen = new Set();
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length === 0) {
      errors.push({
        check: "spec",
        code: "SPEC_INVALID_FIELD",
        message: `${fieldName} entries must be non-empty strings`,
      });
      continue;
    }
    if (seen.has(entry)) {
      errors.push({
        check: "spec",
        code: "SPEC_DUPLICATE_ENTRY",
        message: `${fieldName} contains duplicate entry ${JSON.stringify(entry)}`,
      });
    }
    seen.add(entry);
  }
}

export function validateItemSpec(spec) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(spec)) {
    errors.push({
      check: "spec",
      code: "SPEC_INVALID_TYPE",
      message: "Item spec must be a JSON object",
    });
    return { valid: false, errors, warnings };
  }

  for (const key of Object.keys(spec)) {
    if (!ALLOWED_SPEC_KEYS.has(key)) {
      errors.push({
        check: "spec",
        code: "SPEC_UNKNOWN_PROPERTY",
        message: `Unexpected property spec.${key} is not allowed by item-spec.schema.json`,
      });
    }
  }

  if (spec.schemaVersion !== PACKAGE_SCHEMA_VERSION) {
    errors.push({
      check: "spec",
      code: "SPEC_SCHEMA_VERSION",
      message: `Unsupported spec.schemaVersion: expected ${PACKAGE_SCHEMA_VERSION}, got ${JSON.stringify(spec.schemaVersion)}`,
    });
  }

  if (typeof spec.itemId !== "string" || !ITEM_ID_PATTERN.test(spec.itemId)) {
    errors.push({
      check: "spec",
      code: "SPEC_INVALID_ITEM_ID",
      message: `Invalid itemId ${JSON.stringify(spec.itemId)}: must match ${ITEM_ID_PATTERN}`,
    });
  }

  for (const field of ["name", "description"]) {
    const val = spec[field];
    if (typeof val !== "string" || val.trim().length === 0) {
      errors.push({
        check: "spec",
        code: "SPEC_MISSING_FIELD",
        message: `spec.${field} must be a non-empty string`,
      });
    } else {
      const byteLength = Buffer.byteLength(val, "utf8");
      if (byteLength > MAX_TEXT_UTF8_BYTES) {
        errors.push({
          check: "spec",
          code: "SPEC_TEXT_TOO_LONG",
          message: `spec.${field} exceeds ${MAX_TEXT_UTF8_BYTES} UTF-8 bytes (got ${byteLength})`,
        });
      }
    }
  }

  if (!Number.isInteger(spec.quality) || spec.quality < 0 || spec.quality > 4) {
    errors.push({
      check: "spec",
      code: "SPEC_INVALID_QUALITY",
      message: `spec.quality must be an integer between 0 and 4, got ${JSON.stringify(spec.quality)}`,
    });
  }

  if (!VALID_ITEM_TYPES.includes(spec.itemType)) {
    errors.push({
      check: "spec",
      code: "SPEC_INVALID_ITEM_TYPE",
      message: `spec.itemType must be one of ${VALID_ITEM_TYPES.join(", ")}, got ${JSON.stringify(spec.itemType)}`,
    });
  }

  validateStringArrayField(spec.tags, "spec.tags", errors);

  if (typeof spec.hasCustomTears !== "boolean") {
    errors.push({
      check: "spec",
      code: "SPEC_INVALID_FIELD",
      message: "spec.hasCustomTears must be a boolean",
    });
  }

  validateStringArrayField(spec.callbacksNeeded, "spec.callbacksNeeded", errors);
  validateStringArrayField(spec.requiredApis, "spec.requiredApis", errors);

  if (typeof spec.gameplaySummary !== "string" || spec.gameplaySummary.trim().length === 0) {
    errors.push({
      check: "spec",
      code: "SPEC_MISSING_FIELD",
      message: "spec.gameplaySummary must be a non-empty string",
    });
  }

  if (!isPlainObject(spec.testScenario)) {
    errors.push({
      check: "spec",
      code: "SPEC_MISSING_FIELD",
      message: "spec.testScenario must be an object",
    });
  } else {
    for (const key of Object.keys(spec.testScenario)) {
      if (!ALLOWED_TEST_SCENARIO_KEYS.has(key)) {
        errors.push({
          check: "spec",
          code: "SPEC_UNKNOWN_PROPERTY",
          message: `Unexpected property spec.testScenario.${key}`,
        });
      }
    }
    for (const field of ["setup", "action", "expected"]) {
      if (typeof spec.testScenario[field] !== "string" || spec.testScenario[field].trim().length === 0) {
        errors.push({
          check: "spec",
          code: "SPEC_MISSING_FIELD",
          message: `spec.testScenario.${field} must be a non-empty string`,
        });
      }
    }
    if (
      spec.testScenario.continueCheck !== undefined &&
      (typeof spec.testScenario.continueCheck !== "string" ||
        spec.testScenario.continueCheck.trim().length === 0)
    ) {
      errors.push({
        check: "spec",
        code: "SPEC_INVALID_FIELD",
        message: "spec.testScenario.continueCheck must be a non-empty string when provided",
      });
    }
  }

  if (spec.maxCharges !== undefined) {
    if (!Number.isInteger(spec.maxCharges) || spec.maxCharges < 0 || spec.maxCharges > 12) {
      errors.push({
        check: "spec",
        code: "SPEC_INVALID_MAXCHARGES",
        message: "spec.maxCharges must be an integer between 0 and 12",
      });
    }
  }

  if (spec.cacheFlags !== undefined) {
    validateStringArrayField(spec.cacheFlags, "spec.cacheFlags", errors);
  }

  try {
    getDeclaredEffectAssetPaths(spec);
  } catch (error) {
    errors.push({ check: "spec", code: "SPEC_INVALID_FIELD", message: error.message });
  }

  if (spec.tearAssets !== undefined) {
    if (!isPlainObject(spec.tearAssets)) {
      errors.push({
        check: "spec",
        code: "SPEC_INVALID_FIELD",
        message: "spec.tearAssets must be an object when provided",
      });
    } else {
      for (const key of Object.keys(spec.tearAssets)) {
        if (!ALLOWED_TEAR_ASSET_KEYS.has(key)) {
          errors.push({
            check: "spec",
            code: "SPEC_UNKNOWN_PROPERTY",
            message: `Unsupported spec.tearAssets key ${JSON.stringify(key)}`,
          });
          continue;
        }
        try {
          const normalized = normalizeSafeRelativePath(spec.tearAssets[key], `spec.tearAssets.${key}`);
          if (normalized === PACKAGE_FILES.MANIFEST || CORE_FILE_SET.has(normalized)) {
            errors.push({
              check: "spec",
              code: "SPEC_INVALID_FIELD",
              message: `spec.tearAssets.${key} cannot reference core package file ${JSON.stringify(normalized)}`,
            });
          }
        } catch (error) {
          errors.push({
            check: "spec",
            code: "SPEC_INVALID_FIELD",
            message: error.message,
          });
        }
      }
    }
  }

  const callbacks = Array.isArray(spec.callbacksNeeded) ? spec.callbacksNeeded : [];
  if (spec.itemType === "active" && !callbacks.includes("MC_USE_ITEM")) {
    errors.push({
      check: "spec",
      code: "SPEC_ACTIVE_MISSING_CALLBACK",
      message: "Active items must declare MC_USE_ITEM in spec.callbacksNeeded",
    });
  }
  if (spec.hasCustomTears === true && !callbacks.includes("MC_POST_FIRE_TEAR")) {
    errors.push({
      check: "spec",
      code: "SPEC_TEARS_MISSING_CALLBACK",
      message: "Items with hasCustomTears=true must declare MC_POST_FIRE_TEAR in spec.callbacksNeeded",
    });
  }

  return { valid: errors.length === 0, errors, warnings };
}

function compareRecordedAndComputedManifest(recorded, computed) {
  if (!isPlainObject(recorded) || !Array.isArray(recorded.files)) {
    return {
      matches: false,
      mismatchedFiles: computed.files.map((entry) => entry.path),
      reason: "manifest.json must contain a files array",
    };
  }

  const mismatched = new Set();
  const recordedByPath = new Map();
  for (const entry of recorded.files) {
    if (!isPlainObject(entry) || typeof entry.path !== "string") {
      return {
        matches: false,
        mismatchedFiles: computed.files.map((item) => item.path),
        reason: "manifest.json contains an invalid file entry",
      };
    }
    recordedByPath.set(entry.path, entry);
  }

  for (const live of computed.files) {
    const prev = recordedByPath.get(live.path);
    if (!prev || prev.size !== live.size || prev.sha256 !== live.sha256) {
      mismatched.add(live.path);
    }
  }
  for (const prevPath of recordedByPath.keys()) {
    if (!computed.files.some((live) => live.path === prevPath)) {
      mismatched.add(prevPath);
    }
  }

  const metadataMatches =
    recorded.schemaVersion === computed.schemaVersion &&
    recorded.itemId === computed.itemId &&
    recorded.packageHash === computed.packageHash &&
    recorded.files.length === computed.files.length;

  const sortedMismatched = [...mismatched].sort();
  return {
    matches: metadataMatches && sortedMismatched.length === 0,
    mismatchedFiles: sortedMismatched,
    reason: !metadataMatches && sortedMismatched.length === 0
      ? "manifest.json metadata or packageHash does not match computed manifest"
      : null,
  };
}

export function formatTruncatedErrors(report, { maxChars = 1200, maxIssues = 12 } = {}) {
  const safeMaxChars = Number.isInteger(maxChars) && maxChars >= 0 ? maxChars : 1200;
  const safeMaxIssues = Number.isInteger(maxIssues) && maxIssues >= 1 ? maxIssues : 12;

  const errors = Array.isArray(report?.errors) ? report.errors : [];
  if (errors.length === 0) {
    const okText = "No validation errors.";
    if (safeMaxChars === 0) return "";
    return okText.length <= safeMaxChars ? okText : okText.slice(0, safeMaxChars);
  }

  const shown = errors.slice(0, safeMaxIssues);
  const omittedCount = errors.length - shown.length;

  const lines = [
    `Validation failed (${errors.length} error${errors.length === 1 ? "" : "s"}):`,
    ...shown.map((issue) => {
      const checkLabel = issue?.check || "validate";
      const codeLabel = issue?.code || "ERROR";
      const lineSuffix = Number.isInteger(issue?.line) ? ` (line ${issue.line})` : "";
      const message = String(issue?.message || "Unknown validation error").replace(/\r?\n/g, " ").trim();
      return `- [${checkLabel}/${codeLabel}]${lineSuffix} ${message}`;
    }),
  ];

  if (omittedCount > 0) {
    lines.push(
      `... [truncated: ${omittedCount} more issue${omittedCount === 1 ? "" : "s"} omitted]`,
    );
  }

  const fullText = lines.join("\n");
  if (fullText.length <= safeMaxChars) {
    return fullText;
  }

  const marker = "... [truncated]";
  if (safeMaxChars <= marker.length) {
    return marker.slice(0, safeMaxChars);
  }

  const withNewlineBudget = safeMaxChars - marker.length - 1;
  const prefix = fullText.slice(0, Math.max(0, withNewlineBudget)).trimEnd();
  if (prefix.length > 0 && prefix.length + 1 + marker.length <= safeMaxChars) {
    return `${prefix}\n${marker}`;
  }
  return `${fullText.slice(0, safeMaxChars - marker.length)}${marker}`;
}

export async function validateItemPackage(packageDir, options = {}) {
  const resolvedDir = path.resolve(packageDir);
  const checks = [];
  const errors = [];
  const warnings = [];

  let spec = null;
  let itemId = null;
  let luaValidator = {
    engine: LUA_VALIDATOR_ENGINE,
    luaVersion: LUA_VALIDATOR_VERSION,
    runtimeVersion: "Lua 5.4",
  };

  // 1. Required files check
  const missingRequired = [];
  for (const relPath of REQUIRED_PACKAGE_FILES) {
    const fullPath = path.join(resolvedDir, relPath);
    if (!(await fileExists(fullPath))) {
      missingRequired.push(relPath);
      errors.push({
        check: "required-files",
        code: "MISSING_REQUIRED_FILE",
        message: `Missing required package file: ${relPath}`,
      });
    }
  }
  checks.push({
    id: "required-files",
    status: missingRequired.length === 0 ? "pass" : "fail",
    message:
      missingRequired.length === 0
        ? `All ${REQUIRED_PACKAGE_FILES.length} required files present (${REQUIRED_PACKAGE_FILES.join(", ")})`
        : `Missing required files: ${missingRequired.join(", ")}`,
  });

  // 2. Spec schema & semantic check
  const specPath = path.join(resolvedDir, PACKAGE_FILES.SPEC);
  if (await fileExists(specPath)) {
    let rawSpec = null;
    try {
      rawSpec = await readFile(specPath, "utf8");
    } catch (error) {
      errors.push({
        check: "spec",
        code: "SPEC_READ_ERROR",
        message: `Failed to read ${PACKAGE_FILES.SPEC}: ${error?.message || String(error)}`,
      });
    }

    if (rawSpec !== null) {
      try {
        spec = JSON.parse(rawSpec);
      } catch (error) {
        errors.push({
          check: "spec",
          code: "SPEC_INVALID_JSON",
          message: `Failed to parse ${PACKAGE_FILES.SPEC}: ${error?.message || String(error)}`,
        });
      }
    }

    if (spec !== null) {
      if (typeof spec?.itemId === "string" && spec.itemId.length > 0) {
        itemId = spec.itemId;
      }
      const specResult = validateItemSpec(spec);
      errors.push(...specResult.errors);
      warnings.push(...specResult.warnings);
      checks.push({
        id: "spec",
        status: specResult.valid ? "pass" : "fail",
        message: specResult.valid
          ? `Spec valid (${spec.itemId}, Q${spec.quality} ${spec.itemType})`
          : `Spec failed with ${specResult.errors.length} error${specResult.errors.length === 1 ? "" : "s"}`,
      });
    } else {
      checks.push({
        id: "spec",
        status: "fail",
        message: "spec.json could not be parsed",
      });
    }
  } else {
    checks.push({
      id: "spec",
      status: "fail",
      message: "spec.json is missing",
    });
  }

  // 3. Manifest hash integrity check (when manifest.json is present)
  const manifestPath = path.join(resolvedDir, PACKAGE_FILES.MANIFEST);
  if (await fileExists(manifestPath)) {
    let recordedManifest = null;
    try {
      recordedManifest = JSON.parse(await readFile(manifestPath, "utf8"));
    } catch (error) {
      errors.push({
        check: "manifest",
        code: "MANIFEST_INVALID_JSON",
        message: `Failed to parse ${PACKAGE_FILES.MANIFEST}: ${error?.message || String(error)}`,
      });
    }

    if (recordedManifest !== null) {
      if (missingRequired.length > 0 || !spec || typeof spec.itemId !== "string" || !ITEM_ID_PATTERN.test(spec.itemId)) {
        checks.push({
          id: "manifest",
          status: "fail",
          message: "Cannot verify manifest hashes while required files or spec.itemId are invalid",
        });
      } else {
        try {
          const computed = await computePackageManifest(resolvedDir);
          const comparison = compareRecordedAndComputedManifest(recordedManifest, computed);
          if (comparison.matches) {
            checks.push({
              id: "manifest",
              status: "pass",
              message: `Manifest verified (${computed.files.length} files, hash ${computed.packageHash.slice(0, 12)})`,
            });
          } else {
            const detail =
              comparison.mismatchedFiles.length > 0
                ? `Mismatched files: ${comparison.mismatchedFiles.join(", ")}`
                : comparison.reason || "Manifest hash mismatch";
            errors.push({
              check: "manifest",
              code: "MANIFEST_HASH_MISMATCH",
              message: `manifest.json hash integrity check failed: ${detail}`,
            });
            checks.push({
              id: "manifest",
              status: "fail",
              message: detail,
            });
          }
        } catch (error) {
          errors.push({
            check: "manifest",
            code: "MANIFEST_VERIFY_ERROR",
            message: `Failed to compute package manifest: ${error?.message || String(error)}`,
          });
          checks.push({
            id: "manifest",
            status: "fail",
            message: error?.message || "Manifest verification error",
          });
        }
      }
    } else {
      checks.push({
        id: "manifest",
        status: "fail",
        message: "manifest.json is invalid JSON",
      });
    }
  } else {
    warnings.push({
      check: "manifest",
      code: "MANIFEST_MISSING",
      message: "manifest.json is not present (required before sync)",
    });
    checks.push({
      id: "manifest",
      status: "warn",
      message: "manifest.json not present (skipped hash integrity check)",
    });
  }

  // 4. XML well-formedness & identity check
  const xmlPath = path.join(resolvedDir, PACKAGE_FILES.XML);
  if (await fileExists(xmlPath)) {
    let xmlSource = null;
    try {
      xmlSource = await readFile(xmlPath, "utf8");
    } catch (error) {
      errors.push({
        check: "xml",
        code: "XML_READ_ERROR",
        message: `Failed to read ${PACKAGE_FILES.XML}: ${error?.message || String(error)}`,
      });
    }

    if (xmlSource !== null) {
      const xmlResult = validateItemXml(xmlSource, spec);
      errors.push(...xmlResult.errors);
      warnings.push(...xmlResult.warnings);
      checks.push({
        id: "xml",
        status: xmlResult.valid ? "pass" : "fail",
        message: xmlResult.valid
          ? `XML well-formed (<${xmlResult.element}> matches spec identity)`
          : `XML failed with ${xmlResult.errors.length} error${xmlResult.errors.length === 1 ? "" : "s"}`,
      });
    } else {
      checks.push({
        id: "xml",
        status: "fail",
        message: "item.xml could not be read",
      });
    }
  } else {
    checks.push({
      id: "xml",
      status: "fail",
      message: "item.xml is missing",
    });
  }

  // 5 & 6. Lua syntax (wasmoon compile-only) & static safety checks
  const luaPath = path.join(resolvedDir, PACKAGE_FILES.LUA);
  if (await fileExists(luaPath)) {
    let luaSource = null;
    try {
      luaSource = await readFile(luaPath, "utf8");
    } catch (error) {
      errors.push({
        check: "lua-syntax",
        code: "LUA_READ_ERROR",
        message: `Failed to read ${PACKAGE_FILES.LUA}: ${error?.message || String(error)}`,
      });
    }

    if (luaSource !== null) {
      const syntaxResult = await validateLuaSyntax(luaSource);
      luaValidator = {
        engine: LUA_VALIDATOR_ENGINE,
        luaVersion: syntaxResult.luaVersion,
        runtimeVersion: syntaxResult.runtimeVersion,
      };
      errors.push(...syntaxResult.errors);
      checks.push({
        id: "lua-syntax",
        status: syntaxResult.valid ? "pass" : "fail",
        message: syntaxResult.valid
          ? `Lua syntax valid (${syntaxResult.luaVersion})`
          : syntaxResult.errors[0]?.message || "Lua syntax error",
      });

      const safetyIssues = checkForbiddenLuaPatterns(luaSource);
      errors.push(...safetyIssues);
      checks.push({
        id: "lua-safety",
        status: safetyIssues.length === 0 ? "pass" : "fail",
        message:
          safetyIssues.length === 0
            ? "No forbidden Lua patterns detected"
            : `${safetyIssues.length} forbidden Lua pattern${safetyIssues.length === 1 ? "" : "s"} detected`,
      });
    } else {
      checks.push({
        id: "lua-syntax",
        status: "fail",
        message: "item.lua could not be read",
      });
      checks.push({
        id: "lua-safety",
        status: "fail",
        message: "item.lua could not be read",
      });
    }
  } else {
    checks.push({
      id: "lua-syntax",
      status: "fail",
      message: "item.lua is missing",
    });
    checks.push({
      id: "lua-safety",
      status: "fail",
      message: "item.lua is missing",
    });
  }

  // 7. Image and animation checks
  const imageResult = await validatePackageImages(resolvedDir, spec);
  errors.push(...imageResult.errors);
  warnings.push(...imageResult.warnings);
  checks.push({
    id: "images",
    status: imageResult.valid ? "pass" : "fail",
    message: imageResult.valid
      ? imageResult.tearAtlas
        ? `icon.png (${imageResult.icon.width}x${imageResult.icon.height}) & tear assets (${imageResult.tearAtlas.width}x${imageResult.tearAtlas.height} + ANM2) valid`
        : `icon.png (${imageResult.icon.width}x${imageResult.icon.height} PNG) valid`
      : `Image checks failed with ${imageResult.errors.length} error${imageResult.errors.length === 1 ? "" : "s"}`,
  });

  const report = {
    valid: errors.length === 0,
    packageDir: resolvedDir,
    itemId,
    luaValidator,
    checks,
    errors,
    warnings,
    truncatedSummary: "",
    validatedAt: new Date().toISOString(),
  };

  report.truncatedSummary = formatTruncatedErrors(report, options.truncate);
  return report;
}
