// Positions are centers in a fixed drawing space, independent of the editor's CSS size.
export const sketchWidth = 960;
export const sketchHeight = 540;
export const labelLimit = 64;
export const pointLimit = 8192;
export const nodeKinds = ["trigger", "part", "effect"];

function check(condition, message) {
  if (!condition) throw new Error("Invalid sketch. " + message);
}

function record(value, fields) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)),
  "Expected an object with " + fields.join(", ") + ".");
}

function position(x, y) {
  check(Number.isFinite(x) && x >= 0 && x <= sketchWidth &&
    Number.isFinite(y) && y >= 0 && y <= sketchHeight, "Position outside the drawing area.");
}

export function assertSketch(sketch) {
  record(sketch, ["shapes", "connections"]);
  const { shapes, connections } = sketch;
  check(Array.isArray(shapes) && shapes.length <= 256, "Use at most 256 shapes.");
  check(Array.isArray(connections) && connections.length <= 256, "Use at most 256 connections.");
  const ids = new Set();
  const nodes = new Set();
  let points = 0;
  for (const shape of shapes) {
    const { id, kind } = shape ?? {};
    check(typeof id === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(id) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9]|constructor|prototype)$/.test(id), "Invalid shape ID.");
    check(!ids.has(id), "Duplicate shape ID.");
    ids.add(id);
    if (kind === "pen" || kind === "arrow") {
      record(shape, ["id", "kind", "points"]);
      check(Array.isArray(shape.points) && (kind === "arrow" ? shape.points.length === 2 : shape.points.length > 0),
        "Expected a pen stroke or two arrow endpoints.");
      points += shape.points.length;
      check(points <= pointLimit, "Too many drawing points. Remove a stroke first.");
      for (const point of shape.points) {
        check(Array.isArray(point) && point.length === 2, "Expected an [x, y] point.");
        position(...point);
      }
    } else {
      check(kind === "text" || nodeKinds.includes(kind), "Unknown shape kind.");
      record(shape, ["id", "kind", "x", "y", "label"]);
      position(shape.x, shape.y);
      check(typeof shape.label === "string" && shape.label.length <= labelLimit &&
        !/[\u0000-\u001f\u007f]/.test(shape.label) && (kind !== "text" || shape.label.trim()),
        "Use a single line of up to " + labelLimit + " characters.");
      if (kind !== "text") nodes.add(id);
    }
  }
  const links = new Set();
  for (const connection of connections) {
    record(connection, ["from", "to"]);
    const { from, to } = connection;
    check(nodes.has(from) && nodes.has(to), "Connect two existing triggers, parts or effects.");
    check(from !== to, "A shape cannot link to itself.");
    const pair = from + ":" + to;
    check(!links.has(pair), "These shapes are already connected.");
    links.add(pair);
  }
  return sketch;
}
