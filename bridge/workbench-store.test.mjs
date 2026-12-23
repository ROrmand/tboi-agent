import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import {
  WorkbenchStoreError,
  computeRevisionContentHash,
  createWorkbenchStore,
} from "./workbench-store.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function makeTempDir(prefix = "tboi-workbench-store-") {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function sha256Buffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function snapshotPathState(targetPath) {
  if (!existsSync(targetPath)) {
    return { exists: false, entries: [] };
  }
  const info = await stat(targetPath);
  if (!info.isDirectory()) {
    return {
      exists: true,
      isDir: false,
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  }
  const entries = (await readdir(targetPath)).sort();
  return {
    exists: true,
    isDir: true,
    entries,
  };
}

test("createDraft writes immutable rev-0001 and persists across fresh store instances", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  let tick = Date.parse("2026-12-20T18:00:00.000Z");
  const clock = () => {
    const current = new Date(tick);
    tick += 1000;
    return current;
  };

  const storeA = createWorkbenchStore({ baseDir: dir, now: clock });
  assert.deepEqual(await storeA.listDrafts(), []);

  const created = await storeA.createDraft({
    title: "Breach Hammer",
    prompt: "Active item that cracks an interior room wall.",
    refinement: "6 charges; refuses outer perimeter walls.",
    quality: 4,
    itemType: "active",
    notes: "Verify Continue restore on Save File 2.",
  });

  assert.equal(created.revision.schemaVersion, 1);
  assert.equal(created.revision.draftId, created.draft.draftId);
  assert.equal(created.revision.revisionId, "rev-0001");
  assert.equal(created.revision.revisionNumber, 1);
  assert.equal(created.revision.parentRevisionId, null);
  assert.equal(created.revision.title, "Breach Hammer");
  assert.equal(created.revision.quality, 4);
  assert.equal(created.revision.itemType, "active");
  assert.match(created.revision.contentHash, /^[a-f0-9]{64}$/);
  assert.equal(created.draft.title, "Breach Hammer");
  assert.equal(created.draft.latestRevisionNumber, 1);
  assert.equal(created.draft.latestRevisionId, "rev-0001");
  assert.equal(created.draft.revisionCount, 1);

  // Simulate full process restart with a brand new store instance.
  const storeB = createWorkbenchStore({ baseDir: dir });
  const listed = await storeB.listDrafts();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.draft.draftId);
  assert.equal(listed[0].draftId, created.draft.draftId);
  assert.equal(listed[0].title, "Breach Hammer");
  assert.equal(listed[0].revisionCount, 1);
  assert.equal(listed[0].latestRevision.quality, 4);
  assert.equal(listed[0].latestRevision.itemType, "active");

  const loaded = await storeB.getDraft(created.draft.draftId);
  assert.equal(loaded.draft.draftId, created.draft.draftId);
  assert.equal(loaded.revisions.length, 1);
  assert.deepEqual(loaded.revisions[0], created.revision);

  const single = await storeB.getRevision(created.draft.draftId, "rev-0001");
  assert.deepEqual(single, created.revision);
});

test("saveRevision appends immutable revisions without mutating prior revision files byte-for-byte", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  let tick = Date.parse("2026-12-20T19:00:00.000Z");
  const store = createWorkbenchStore({
    baseDir: dir,
    now: () => {
      const value = new Date(tick);
      tick += 5000;
      return value;
    },
  });

  const first = await store.createDraft({
    title: "",
    prompt: "Arched arrow shots that lob over rocks.",
    refinement: "Passive tear arc with small damage bonus.",
    quality: 2,
    itemType: "passive",
    notes: "Initial concept.",
  });

  assert.equal(first.draft.title, "Arched arrow shots that lob over rocks.");
  const draftId = first.draft.draftId;
  const rev1Path = path.join(dir, draftId, "revisions", "rev-0001.json");
  const rev1BytesBefore = await readFile(rev1Path);
  const rev1HashBefore = sha256Buffer(rev1BytesBefore);
  const rev1StatBefore = await stat(rev1Path);

  const second = await store.saveRevision(draftId, {
    title: "Longbow Quiver",
    prompt: "Arched arrow shots that lob over rocks and pierce one enemy.",
    refinement: "Passive tear arc; -0.15 tear rate drawback.",
    quality: 3,
    itemType: "passive",
    notes: "Tuned to Q3.",
  });

  assert.equal(second.revision.revisionId, "rev-0002");
  assert.equal(second.revision.revisionNumber, 2);
  assert.equal(second.revision.parentRevisionId, "rev-0001");
  assert.equal(second.draft.title, "Longbow Quiver");
  assert.equal(second.draft.latestRevisionNumber, 2);
  assert.equal(second.draft.latestRevisionId, "rev-0002");
  assert.equal(second.draft.revisionCount, 2);

  const rev2Path = path.join(dir, draftId, "revisions", "rev-0002.json");
  const rev2BytesBefore = await readFile(rev2Path);
  const rev2HashBefore = sha256Buffer(rev2BytesBefore);
  const rev2StatBefore = await stat(rev2Path);

  // Branch rev 3 from historical rev-0001.
  const third = await store.saveRevision(draftId, {
    title: "Longbow Quiver (Active Variant)",
    prompt: "Fires a volley of arched arrows over rocks.",
    refinement: "3 room charges.",
    quality: 3,
    itemType: "active",
    notes: "Exploring active alternative from rev-0001.",
    parentRevisionId: "rev-0001",
    packagePath: "work/items/longbow-quiver",
    validationReport: { passed: true, checks: ["xml", "lua"] },
  });

  assert.equal(third.revision.revisionId, "rev-0003");
  assert.equal(third.revision.revisionNumber, 3);
  assert.equal(third.revision.parentRevisionId, "rev-0001");
  assert.equal(third.revision.packagePath, "work/items/longbow-quiver");
  assert.deepEqual(third.revision.validationReport, { passed: true, checks: ["xml", "lua"] });

  // Verify rev-0001 and rev-0002 files were NEVER overwritten or touched.
  const rev1BytesAfter = await readFile(rev1Path);
  const rev1StatAfter = await stat(rev1Path);
  assert.equal(sha256Buffer(rev1BytesAfter), rev1HashBefore);
  assert.equal(Buffer.compare(rev1BytesAfter, rev1BytesBefore), 0);
  assert.equal(rev1StatAfter.mtimeMs, rev1StatBefore.mtimeMs);

  const rev2BytesAfter = await readFile(rev2Path);
  const rev2StatAfter = await stat(rev2Path);
  assert.equal(sha256Buffer(rev2BytesAfter), rev2HashBefore);
  assert.equal(Buffer.compare(rev2BytesAfter, rev2BytesBefore), 0);
  assert.equal(rev2StatAfter.mtimeMs, rev2StatBefore.mtimeMs);

  // Verify chronological ordering in getDraft().
  const freshStore = createWorkbenchStore({ baseDir: dir });
  const loaded = await freshStore.getDraft(draftId);
  assert.deepEqual(
    loaded.revisions.map((r) => r.revisionId),
    ["rev-0001", "rev-0002", "rev-0003"],
  );
  assert.equal(loaded.revisions[0].parentRevisionId, null);
  assert.equal(loaded.revisions[1].parentRevisionId, "rev-0001");
  assert.equal(loaded.revisions[2].parentRevisionId, "rev-0001");
});

test("listDrafts returns summaries sorted newest-first by updatedAt", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  let tick = Date.parse("2026-12-20T20:00:00.000Z");
  const store = createWorkbenchStore({
    baseDir: dir,
    now: () => {
      const value = new Date(tick);
      tick += 60_000;
      return value;
    },
  });

  const draftA = await store.createDraft({
    title: "Draft A",
    prompt: "First draft",
    quality: 1,
    itemType: "passive",
  });
  const draftB = await store.createDraft({
    title: "Draft B",
    prompt: "Second draft",
    quality: 2,
    itemType: "active",
  });

  let listed = await store.listDrafts();
  assert.deepEqual(
    listed.map((d) => d.draftId),
    [draftB.draft.draftId, draftA.draft.draftId],
  );

  // Updating Draft A moves it to the top.
  await store.saveRevision(draftA.draft.draftId, {
    title: "Draft A v2",
    prompt: "Updated first draft",
    quality: 3,
    itemType: "passive",
  });

  listed = await store.listDrafts();
  assert.deepEqual(
    listed.map((d) => d.draftId),
    [draftA.draft.draftId, draftB.draft.draftId],
  );
  assert.equal(listed[0].revisionCount, 2);
});

test("validates quality (0-4), itemType, string fields, and rejects path traversal", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = createWorkbenchStore({ baseDir: dir });

  for (const badQuality of [-1, 5, 2.5, "3", NaN, null, undefined, Infinity]) {
    await assert.rejects(
      () =>
        store.createDraft({
          title: "Bad Q",
          prompt: "test",
          quality: badQuality,
          itemType: "passive",
        }),
      (error) => error instanceof WorkbenchStoreError && error.code === "INVALID_INPUT",
      `Expected quality=${String(badQuality)} to be rejected`,
    );
  }

  // Valid qualities 0..4 succeed.
  for (const validQuality of [0, 1, 2, 3, 4]) {
    const res = await store.createDraft({
      title: `Q${validQuality} Item`,
      prompt: "valid quality check",
      quality: validQuality,
      itemType: validQuality % 2 === 0 ? "passive" : "active",
    });
    assert.equal(res.revision.quality, validQuality);
  }

  for (const badType of ["trinket", "ACTIVE", "", null, 1, undefined]) {
    await assert.rejects(
      () =>
        store.createDraft({
          title: "Bad Type",
          prompt: "test",
          quality: 2,
          itemType: badType,
        }),
      (error) => error instanceof WorkbenchStoreError && error.code === "INVALID_INPUT",
      `Expected itemType=${String(badType)} to be rejected`,
    );
  }

  for (const field of ["title", "prompt", "refinement", "notes"]) {
    await assert.rejects(
      () =>
        store.createDraft({
          title: "Valid",
          prompt: "Valid",
          refinement: "",
          notes: "",
          quality: 2,
          itemType: "passive",
          [field]: 12345,
        }),
      (error) => error instanceof WorkbenchStoreError && error.code === "INVALID_INPUT",
      `Expected non-string ${field} to be rejected`,
    );
  }

  for (const badId of [
    "../outside",
    "..\\outside",
    "foo/bar",
    "foo\\bar",
    "..",
    ".",
    "",
    "draft\0id",
    "draft with spaces",
  ]) {
    await assert.rejects(
      () => store.getDraft(badId),
      (error) => error instanceof WorkbenchStoreError && error.code === "INVALID_DRAFT_ID",
      `Expected getDraft(${JSON.stringify(badId)}) to reject`,
    );
    await assert.rejects(
      () =>
        store.saveRevision(badId, {
          title: "x",
          prompt: "y",
          quality: 1,
          itemType: "passive",
        }),
      (error) => error instanceof WorkbenchStoreError && error.code === "INVALID_DRAFT_ID",
      `Expected saveRevision(${JSON.stringify(badId)}) to reject`,
    );
  }

  const valid = await store.createDraft({
    title: "Traversal Target",
    prompt: "Safe draft",
    quality: 1,
    itemType: "passive",
  });

  for (const badRev of ["../rev-0001", "rev-1", "rev-0001.json", "", "rev-0001/../../x"]) {
    await assert.rejects(
      () => store.getRevision(valid.draft.draftId, badRev),
      (error) => error instanceof WorkbenchStoreError && error.code === "INVALID_REVISION_ID",
      `Expected getRevision(${JSON.stringify(badRev)}) to reject`,
    );
  }

  await assert.rejects(
    () =>
      store.saveRevision(valid.draft.draftId, {
        title: "Missing parent",
        prompt: "p",
        quality: 1,
        itemType: "passive",
        parentRevisionId: "rev-9999",
      }),
    (error) => error instanceof WorkbenchStoreError && error.code === "REVISION_NOT_FOUND",
  );
});

test("handles missing index recovery, corrupt index, tampered revisions, and missing records gracefully", async (t) => {
  const dir = await makeTempDir();
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = createWorkbenchStore({ baseDir: dir });
  const created = await store.createDraft({
    title: "Resilient Draft",
    prompt: "Survives missing index",
    quality: 2,
    itemType: "passive",
    notes: "Note",
  });

  // Missing index.json recovers by scanning draft directories.
  await unlink(path.join(dir, "index.json"));
  const recovered = await store.listDrafts();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].draftId, created.draft.draftId);

  // Corrupt index.json throws clear structured CORRUPT_STORE error.
  await writeFile(path.join(dir, "index.json"), "{ not valid json", "utf8");
  await assert.rejects(
    () => store.listDrafts(),
    (error) => error instanceof WorkbenchStoreError && error.code === "CORRUPT_STORE",
  );

  // Restore index via removing corrupt file, then tamper with rev-0001 content hash.
  await unlink(path.join(dir, "index.json"));
  const revPath = path.join(dir, created.draft.draftId, "revisions", "rev-0001.json");
  const parsedRev = JSON.parse(await readFile(revPath, "utf8"));
  parsedRev.prompt = "Tampered prompt without updating hash";
  await writeFile(revPath, JSON.stringify(parsedRev, null, 2), "utf8");

  await assert.rejects(
    () => store.getRevision(created.draft.draftId, "rev-0001"),
    (error) => error instanceof WorkbenchStoreError && error.code === "CORRUPT_DRAFT",
  );
  await assert.rejects(
    () => store.getDraft(created.draft.draftId),
    (error) => error instanceof WorkbenchStoreError && error.code === "CORRUPT_DRAFT",
  );

  // Nonexistent draft & revision errors.
  await assert.rejects(
    () => store.getDraft("draft-nonexistent-0000"),
    (error) => error instanceof WorkbenchStoreError && error.code === "DRAFT_NOT_FOUND",
  );
  await assert.rejects(
    () => store.getRevision(created.draft.draftId, "rev-0099"),
    (error) => error instanceof WorkbenchStoreError && error.code === "REVISION_NOT_FOUND",
  );
});

test("computeRevisionContentHash is deterministic regardless of nested key order", () => {
  const hashA = computeRevisionContentHash({
    title: "Item",
    prompt: "Prompt",
    refinement: "Ref",
    quality: 3,
    itemType: "passive",
    notes: "Notes",
    validationReport: { b: 2, a: { z: true, m: false } },
  });
  const hashB = computeRevisionContentHash({
    title: "Item",
    prompt: "Prompt",
    refinement: "Ref",
    quality: 3,
    itemType: "passive",
    notes: "Notes",
    validationReport: { a: { m: false, z: true }, b: 2 },
  });
  assert.equal(hashA, hashB);
  assert.match(hashA, /^[a-f0-9]{64}$/);
});

test("supports WORKBENCH_DRAFTS_DIR env override and has zero side effects on mod files, generated runtime, or ledgers", async (t) => {
  const dir = await makeTempDir();
  const previousEnv = process.env.WORKBENCH_DRAFTS_DIR;
  t.after(async () => {
    if (previousEnv === undefined) delete process.env.WORKBENCH_DRAFTS_DIR;
    else process.env.WORKBENCH_DRAFTS_DIR = previousEnv;
    await rm(dir, { recursive: true, force: true });
  });

  const guardedPaths = [
    path.join(REPO_ROOT, "demo", "live-sprite-swap"),
    path.join(REPO_ROOT, "demo", "live-sprite-swap", "art-reservations.json"),
    path.join(REPO_ROOT, "runtime", "generated"),
  ];
  const beforeSnapshots = await Promise.all(guardedPaths.map(snapshotPathState));

  process.env.WORKBENCH_DRAFTS_DIR = dir;
  const store = createWorkbenchStore();
  assert.equal(store.baseDir, path.resolve(dir));

  const created = await store.createDraft({
    title: "Zero Side Effects Item",
    prompt: "Must not consume any collectible IDs or art slots.",
    refinement: "Pure draft storage.",
    quality: 3,
    itemType: "passive",
    notes: "Verified offline.",
  });
  await store.saveRevision(created.draft.draftId, {
    title: "Zero Side Effects Item v2",
    prompt: "Still pure draft storage.",
    refinement: "No mod sync or reservation ledger mutations.",
    quality: 4,
    itemType: "active",
    notes: "Rev 2.",
  });

  const afterSnapshots = await Promise.all(guardedPaths.map(snapshotPathState));
  assert.deepEqual(afterSnapshots, beforeSnapshots);
});
