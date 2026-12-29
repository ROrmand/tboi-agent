import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { buildItemXmlFromSpec } from "./item-author.mjs";
import { writeItemPackage } from "./item-package.mjs";
import { validateItemPackage } from "./item-validate.mjs";
import { packPart } from "./part-packer.mjs";
import { compilePlan } from "./plan-compiler.mjs";

function png(files, key) {
  if (!files[key]) throw new Error(`Missing ${key}. Import or generate the artwork first.`);
  return Buffer.from(files[key].split(",")[1], "base64");
}

// Called with a validated project. The library pointer is the only publication step.
export async function publishPlan({ project, rootDir, library, conversation }) {
  const { plan, files, itemId } = project;
  const { name, description, type, quality, charges } = plan.item;
  const handlers = Object.fromEntries(plan.effects.filter(effect => effect.kind === "custom_lua")
    .map(({ id }) => [id, files[`handlers/${id}.lua`]]));
  const { lua, callbacksNeeded, requiredApis, cacheFlags } = compilePlan(plan, { itemId, handlers });
  const parts = [];
  const extraFiles = {};
  for (const part of plan.parts) {
    const frames = Object.fromEntries(part.clips.map(clip => [clip.id, clip.frames.map(({ ref }) => {
      const key = `frames/${part.id}/${clip.id}/${ref}.png`;
      return png(files, files[key] ? key : `sources/${part.id}.png`);
    })]));
    const packed = await packPart({ itemId, part, frames });
    parts.push(packed.declaration);
    Object.assign(extraFiles, packed.extraFiles);
  }
  const spec = {
    schemaVersion: 1, itemId, name, description, itemType: type, quality,
    ...(type === "active" && { maxCharges: charges }),
    tags: ["editor"], hasCustomTears: false, callbacksNeeded, requiredApis, cacheFlags,
    ...(parts.length && { parts }), gameplaySummary: description,
    testScenario: {
      setup: `Acquire ${name}.`,
      action: plan.sequences.map(s => s.trigger).join(", "),
      expected: description,
    },
  };
  const temp = await mkdtemp(path.join(rootDir, "editor-build-"));
  try {
    const { manifest } = await writeItemPackage(temp, {
      spec, lua, xml: buildItemXmlFromSpec(spec), extraFiles, iconBuffer: png(files, "sources/icon.png"),
    });
    const report = await validateItemPackage(temp);
    if (!report.valid) throw new Error(report.truncatedSummary);
    return await library.put({
      itemId, packageDir: temp, conversationId: conversation?.conversationId,
      messages: conversation?.messages ?? [{ role: "assistant", content: description }],
      intent: { name, itemType: type, quality, gameplaySummary: description, editorHash: manifest.packageHash },
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
