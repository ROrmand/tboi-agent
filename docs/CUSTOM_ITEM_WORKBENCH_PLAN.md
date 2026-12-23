# Custom item workbench plan

This document is the build plan for the next phase of `tboi-agent`. It records
the decisions from the design thread that started as a runtime Lua harness and
ended as a load-time custom-item workflow with a desktop workbench.

Read this before implementation. Do not treat earlier chat proposals as the
current plan where they conflict with this file.

Status: planning only. No implementation has started from this document.

## 1. Purpose

Build a local desktop workbench that lets a developer design a fully custom
*Binding of Isaac: Repentance+* item, generate its files, validate them, sync
the mod, launch or reload Isaac, and test the item.

The product goal is original items, including mechanics that do not exist in
the current game or in this repository’s catalog. Examples from the thread
include a wall-breaking active, arched arrow shots, and a room-entry bungee.

The current system generates catalog-constrained JSON profiles and applies them
through fixed Lua handlers on predeclared shell items. That path remains for
existing saves and the current in-run generator until a later retirement
milestone. It is not the path for fully custom items.

## 2. Decisions

| Topic | Decision |
|---|---|
| Design surface | External workbench, not an in-game overlay. Keep a small in-game companion later if useful. |
| Client | Desktop application. A browser page is enough for design, and weaker for sync, reload, and launch. |
| Client stack | Electron. UI in HTML/CSS/browser ES modules. Main process in the existing Node.js stack. |
| Delivery | Author a real mod item, then load it. Runtime shell injection is not the first path for custom items. |
| Isaac window | Leave Isaac and the official REPENTOGON launcher as their own windows. Do not embed the launcher in the first version. |
| Launch | The workbench may start the installed REPENTOGON launcher. Save-slot selection stays with the user. |
| Validation | Offline tests first. Then one open Isaac session with Lua reload when possible. Full relaunch only when the engine requires it. |
| Novel mechanics | A new engine behavior is host Lua/XML/art written against the real Isaac APIs, then loaded. Generated recipes can reuse a proven host feature later. |
| Runtime injection | Later optional feature, only for behavior already present in the loaded mod. |
| Existing generator | Keep catalog generation, shell delivery, reservation ledgers, and save protections until a dedicated retirement milestone. |
| Safety | Save File 1 stays out of testing. Use Save File 2 or 3. Offline tests do not prove live acceptance. Do not read or request `NEBIUS_API_KEY`. |

## 3. Goals and non-goals

### Goals

- Design, revise, and save item drafts while Isaac is closed or open.
- Produce a real item package: Lua, XML, icon, item sprite and any needed animation files. 
- Support active and passive items, including mechanics the catalog cannot express.
- Validate offline before the game sees the files.
- Sync only the allowlisted mod files.
- Launch Isaac through the existing REPENTOGON launcher from the workbench.
- Keep one test session open across Lua revisions when `luamod` is sufficient.
- Show logs, validation errors, and live scenario results beside the item revision.
- Preserve current save identity, reservation ledgers, and delivery receipts.

### Non-goals for the first build

- Mid-run generation of brand-new collectible IDs.
- Embedding or replacing the official REPENTOGON launcher.
- Automatically selecting, restoring, or modifying saves.
- Unrestricted model-generated Lua with the full Isaac API and no review.
- Replacing the current in-run catalog generator in the first milestones.
- Special tear families such as fire, scythe, coin, or stone in the first art pipeline.
- Native runtime replacement, TCP transport, or release packaging.

## 4. Current system

These facts are the baseline the plan must not casually break.

- Node.js owns orchestration, setup, the bridge, generation, and filesystem I/O.
- Lua owns Isaac mod behavior. The production mod is `demo/live-sprite-swap`. update the mod to be called `demo/tboi-agent'
- `bridge/sync-mod.mjs` copies a fixed `MOD_FILES` allowlist. Do not copy the whole mod directory over an install.
- The bridge watches Isaac `log.txt` and publishes envelopes on the Windows named pipe `nebius_isaac_bridge_v1`.
- The native binding exposes `Poll()` and `Ack()`. `Ack()` means receipt or application, not a successful smoke test.
- Current generation never executes model-written Lua. Fixed handlers apply validated JSON.
- `content/items.xml` declares 128 passive shells, Generated Passive 00–127, and eight active shells, Generated Active 00–07, with six charges.
- Lua capacity is 128 passive and 8 active. `bridge/generate.mjs` still rejects artwork slots 64–127.
- Q0–Q4 power budgets are 4, 8, 12, 18, 24.
- Active generation is vaulted in the bridge (`ACTIVES_ENABLED = false`). The only catalog active effect is `radial_burst`.
- Rock breaking was investigated and left unimplemented. `Room:DestroyGrid` can affect rocks, poop, fire, and secret doors.
- Flight exists as a passive stat. Spectral exists as a tear flag. Neither opens a wall.
- Setup starts the bridge. The user currently launches Isaac through REPENTOGON. `start` does not control the launcher.
- Updating mod files while Isaac is open does not reload the running Lua. The current product path asks for a full restart after sync.
- REPENTOGON exposes a `luamod` console command that reloads Lua without quitting Isaac.
- `sharp` is the production image dependency. ComfyUI is optional. Placeholder and Nebius image paths must remain available.
- The checked-in REPENTOGON reference declares Lua 5.3.3. The live game’s Lua version still needs a runtime check.
- `release-manifest.json` currently has `"runtime": null`.

## 5. Target architecture

```text
Electron workbench
  design, drafts, preview, validation, logs, Sync / Reload / Launch
        |
        v
Node services already in this repo
  generation, art, validation, sync-mod, log watch, process launch
        |
        v
Installed mod files
  items.xml, Lua, PNG, ANM2
        |
        v
REPENTOGON launcher -> isaac-ng.exe
  user selects Save File 2 or 3
```

The workbench stays open while files change. Isaac stays a separate window.

### 5.1 Item package

A custom item is a versioned package, not a shell-slot profile. Minimum contents:

- Stable item id and display name.
- `items.xml` collectible entry: passive or active, quality, gfx, cache flags or charges.
- Lua module that registers the item’s callbacks through the production mod.
- Icon PNG.
- Optional tear or entity art and ANM2, when the item needs them.
- Spec JSON: intended behavior, quality, item type, required APIs, and test scenario.
- Validation report and content hashes.

The production mod loads authored items at startup. New collectible IDs require
a restart. Lua-only revisions may use `luamod` after sync.

### 5.2 Authoring pipeline

Each item revision moves through bounded phases. Later phases receive only the
artifacts they need.

1. **Spec.** The workbench records the user’s wish, quality, item type, and a
   strict JSON spec: name, description, quality, item type, tags, whether custom
   tears are needed, callbacks, required host APIs, and a gameplay summary.
2. **Art.** Generate one isolated icon. If custom tears are required, generate
   one centered base tear on a keyable background. Do not ask the image model
   for a multi-frame sheet. Pack the regular-tear template deterministically.
3. **Lua authoring.** Write the item module with the real APIs the spec needs. 
   A human can edit the Lua in the workbench. A model may draft it. Either way,
   the files are reviewable before sync.
4. **Offline validation.** Syntax, XML, item identity, forbidden or unsafe
   patterns, required files, image existence, and focused unit tests.
5. **Sync and load.** Copy allowlisted files. If Isaac is closed, launch. If
   Isaac is open and only Lua changed, reload. If XML or a new collectible ID
   changed, restart Isaac.
6. **Live scenario.** Give the item, run the declared test, read structured log
   events, and record pass, fail, or blocked.

Keep provider access behind a swappable interface. Keep step and token budgets.
Repair loops receive truncated errors, not an unbounded conversation.

### 5.3 Proposed spec shape

The earlier runtime spec remains a useful starting schema. For load-time custom
items it also needs required APIs and a live test scenario.

Required fields:

- `schemaVersion`
- `name`, `description` (also enforce the existing 64 UTF-8-byte limit)
- `quality` 0–4
- `itemType`: `passive` or `active`
- `tags`
- `hasCustomTears`
- `callbacksNeeded`
- `requiredApis`
- `gameplaySummary`
- `testScenario`

Active items must declare a use callback. Custom tears must declare a fire-tear
callback. Quality and item type come from trusted workbench controls.

Balance cannot be proven from prose plus a quality number. Novel behavior needs
an explicit review until a versioned pricing policy exists. A model-authored
cost is not enforcement.

### 5.4 Host features versus item recipes

A wall-breaking active is a host feature plus an item that calls it.

- Flight lets Isaac pass over pits and many rocks. It does not open a wall.
- Spectral tears pass through obstacles. Isaac still collides.
- Breaking a room wall changes collision, room topology, and possibly secrets.

Implement wall destruction once as reviewed host code with bounded arguments,
offline tests, and a live scenario. Later items can call that feature with
different names, art, charge rules, and drawbacks. Do not re-prove the native
mutation for every item that uses it.

The same split applies to other original mechanics: prove the host feature,
then author items that use it.

## 6. Desktop workbench

### 6.1 Window layout

- Left: drafts and revisions.
- Center: prompt, refinement, quality, item type, generation and validation status.
- Right: item card, icon, tear preview, Lua, XML summary, test scenario, log results.
- Status bar: bridge, Isaac process, mod sync state, whether reload or restart is required.
- Actions: Save draft, Generate, Validate, Sync, Reload, Launch, Open log.

The workbench can open with Isaac closed. Launch is an explicit action.

### 6.2 Launch, sync, and reload

| Situation | Action |
|---|---|
| Isaac closed, item ready | Sync allowlisted files, then launch REPENTOGON. |
| Isaac open, Lua-only change | Sync Lua, then reload with `luamod`. |
| Isaac open, `items.xml` or new collectible ID changed | Ask the user to close Isaac, then sync and launch. |
| Native runtime or setup files changed | Follow the existing setup approval and backup path. Do not do this from a casual item revision. |
| Save slot | User selects Save File 2 or 3 in game. The app does not choose a save. |

Do not embed the REPENTOGON launcher in the first version. After launch, play
happens in `isaac-ng.exe`. Side-by-side windows are the intended layout.
Launcher embedding can be reconsidered only after that layout is in real use.

Do not install Node, Steam DLC, or the official launcher from the workbench.
If the launcher is missing, report that prerequisite.

### 6.3 Why Electron

This repository already uses Node.js for the bridge, setup, sync, and tests.
Electron can host the workbench UI and reuse those services in the main
process. Tauri would add Rust. A C# desktop client would split orchestration
away from Node. A browser page can render the UI, but process launch, file
sync, and staying open as the daily workspace fit a desktop app better.

## 7. Validation workflow

Closing Isaac after every failed attempt is not the default loop.

### 7.1 Offline

Run before sync:

- Lua syntax check with a validator that matches the live runtime.
- XML and item-id checks.
- Required file and image checks.
- Unit tests for new host functions, using mocks.
- Deterministic art checks: dimensions, hashes, tear-grid fit.

For wall destruction, offline tests should prove cell selection, refusal of
invalid targets, charge spent only on success, and restore data for Continue.
Mocks cannot prove native side effects.

### 7.2 Open Isaac session

Keep one disposable Save File 2 or 3 session:

1. Sync changed Lua.
2. `luamod`.
3. Give the item with the debug console.
4. Run the scenario: for a wall breaker, face a wall and use the item.
5. Read structured log events in the workbench.
6. A human still watches collision, secrets, and visuals.

If Lua is wrong, fix, sync, `luamod`, and test again. Isaac stays open.

### 7.3 Full restart

Restart when the engine only reads the change at startup:

- New or changed `items.xml` collectibles.
- New item IDs.
- Some art or ANM2 changes, until live reload of those assets is proven.
- First enable of the mod.
- Native binding changes.

### 7.4 Live acceptance

Record game version, REPENTOGON version, save slot, item revision, scenario,
expected result, and observed result. A passing unit test is not live
acceptance. `Ack()` is not live acceptance.

## 8. Art pipeline

Reuse the existing ComfyUI / placeholder / Nebius image backends and `sharp`
background removal. Generate one icon and, when needed, one base tear.

The verified regular-tear template is `002.000_tear.anm2` with
`bulletatlas.png`. It is 13 size variants, not a 13-frame animation. Each
`RegularTear1`–`RegularTear13` holds one 32×32 crop for 15 frames. Default
animation is `RegularTear6`. Crops occupy a 256×64 region. Visible tear size
grows from about 6×6 to 26×25 inside those cells, so the packer must fit the
base sprite into the measured bounds rather than filling every cell.

Support only this regular-tear template in the first art milestone. Keep fire,
scythe, coin, stone, and the custom disc ANM2 files as later fixtures.

Hashed artifact names are useful for drafts. Load-time items may also use
stable mod-relative paths declared before launch, which avoids the unproven
runtime discovery of newly created texture names.

## 9. Safety and compatibility

- Keep Save File 1 out of testing. Never select or modify saves from the app.
- Do not operate setup or native replacement while Isaac is active.
- Sync only allowlisted files. Preserve installed art, save data, and ledgers.
- Keep native, bridge, and mod layers separate.
- Keep IPC contracts backward compatible unless a later specification changes them.
- Generated or drafted Lua can hang, corrupt a run, or crash a native call.
  Review, validate, and test on a disposable save.
- If a later runtime sandbox returns, keep `pcall()` plus an instruction limit.
  `pcall()` alone cannot stop an infinite loop.
- Verify the live Lua version before pinning a validator. Do not assume 5.4
  from the original request, or 5.3.3 from the checked-in header, without a
  runtime check.
- Preserve existing public formats unless a later approved specification
  changes them.
- Current in-run generated items must continue to restore from existing saves.

## 10. Implementation milestones

Each milestone should be independently testable. Use a separate worktree for
each implementation. Do not mix unrelated changes.

| Milestone | Work | Acceptance |
|---|---|---|
| **0. Freeze prerequisites** | Record this plan. Check live Lua `_VERSION`. Confirm `luamod` on the installed REPENTOGON. Confirm launcher path detection. | Written results. No item injection. No save changes. |
| **1. Electron shell** | Desktop window, draft list, connection and process status, empty and error states. No generation yet. | App opens with Isaac closed. Status distinguishes app, bridge, and Isaac. |
| **2. Persistent drafts** | Local draft store with immutable revisions, prompts, quality, item type, and notes. | Refresh and restart preserve drafts. Drafts consume no item IDs or art slots. |
| **3. Item package skeleton** | Create a hand-authored sample item package: spec, XML snippet, Lua stub, icon placeholder. | Package validates offline. Sync allowlist can include the new files without copying the whole mod. |
| **4. Offline validators** | Lua syntax, XML, identity, required files, image checks, truncated errors. | Invalid packages fail before sync. Valid sample package passes. |
| **5. Sync, launch, reload** | Workbench Sync / Launch / Reload actions. Detect Isaac process. Tell the user when restart is required. | Lua-only change can be synced for an open session. XML change requests a restart. App does not select a save. |
| **6. Art generation** | Icon generation through existing backends. Regular-tear packer from one base sprite. | Fixture tear produces identical pixels and hashes repeatedly. Placeholder and Nebius paths still work. |
| **7. Spec and Lua authoring** | Spec editor, optional model draft, human Lua review, revision history. | A reviewed sample item can be generated or edited, validated, and stored as a revision. |
| **8. First original feature** | Implement one host feature, starting with a narrowly specified wall-break or another chosen mechanic, plus one item that uses it. | Offline tests pass. Live Save File 2/3 scenario recorded. Continue behavior recorded. |
| **9. Log scenarios** | Structured log events, workbench scenario view, pass/fail/blocked. | A failed live test shows the truncated game error on the correct revision. |
| **10. Current generator coexistence** | Keep the existing in-run catalog path working. Do not route new custom items through shell delivery. | Existing generation tests still pass. Custom items load as real collectibles. |
| **11. Later runtime recipes** | Optional: after host features exist, allow in-run recipes that only call already loaded capabilities. | Runtime path cannot add a new collectible ID or unshipped API. |
| **12. Retire obsolete paths** | Only after custom items and saves are proven, remove unused catalog publication from the new path. | Existing-save fixtures still load. |

Start building at milestones 0–2: prerequisites, Electron shell, and drafts.
Do not begin with wall destruction, model Lua generation, or launcher embedding.

## 11. Proposed files

New files, names may be adjusted to local conventions:

- `desktop/` Electron main, preload, and window bootstrap.
- `workbench/index.html`, `styles.css`, `app.mjs`.
- `bridge/workbench-store.mjs` for drafts and revisions.
- `bridge/item-package.mjs` for package layout and hashes.
- `bridge/item-validate.mjs` for offline checks.
- `bridge/isaac-session.mjs` for process detection, launch, and reload guidance.
- `content-contract/item-spec.schema.json`.
- `content-contract/tear-template.json` from the verified regular-tear asset.
- Tests beside each new module.

Existing files to change narrowly when their milestone arrives:

- `package.json` for Electron and test scripts.
- `bridge/sync-mod.mjs` to allowlist new item files.
- `demo/live-sprite-swap/main.lua` and `content/items.xml` when real custom items load.
- `README.md` and setup docs after the launch path exists.
- `bridge/generate.mjs` only for coexistence or the known 64/128 artwork-slot mismatch, not as part of the first shell.

Keep job journals and reservation ledgers as the authorities for the current
runtime delivery path.

## 12. Risks and open questions

- Live Lua version is unverified. Pin the validator after the runtime check.
- `luamod` still needs a live check on the installed REPENTOGON build, including whether it is acceptable during a disposable run.
- XML, new item IDs, and some art still need a restart.
- Native `DestroyGrid` side effects remain unproven. Wall breaking cannot ship on documentation alone.
- Full Isaac API access is powerful and unsafe. The first custom items should be reviewed, small, and tested on Save File 2 or 3.
- Current architecture docs say model-generated Lua is never executed. This plan changes that product direction for authored items and must update those docs when implementation starts.
- Artwork slot rejection at 64 and the 128-slot runtime remain a current bug for the old generator.
- Co-op, Continue, item removal, and save migration need explicit cases for real custom collectibles.
- `release-manifest.json` still has no pinned public runtime.
- The workbench must not become a second installer. Setup, doctor, and native replacement stay on the existing CLI.

Open questions to settle before milestone 8, not before milestone 1:

- Exact first original feature: wall opening, rock breaking, or another mechanic.
- Whether the first custom items are developer-authored only, or model-drafted and then reviewed.
- Charge, quality, and item-pool rules for authored actives.
- How authored items appear in a run: starting inventory, console give, debug pedestal, or later item pools.

## 13. First build slice

The first implementation task after this plan is approved:

1. Confirm milestone 0 facts that can be checked without changing the game.
2. Add the Electron shell and status bar.
3. Add persistent drafts.
4. Leave generation, Lua authoring, sync, launch, and wall destruction for later milestones.

Completion for any later code milestone still requires the repository gates in
`AGENTS.md`: focused tests while iterating, then `npm test`. Setup, packaging,
or release changes also require `npm run test:setup`. Live acceptance remains a
user-controlled Save File 2 or 3 session.

## 14. What this plan replaces

This plan replaces, for new custom-item work:

- Runtime-first injection of generated Lua into shell slots.
- The browser-only workbench as the primary client.
- In-game prompt generation as the main design surface.
- The assumption that a fully custom item can be created without loading new mod files.

This plan keeps:

- The existing Node bridge, named-pipe delivery, and current catalog generator for current saves and in-run generation.
- The external design surface, draft review, and explicit test step.
- Deterministic icon and regular-tear packing.
- Offline validation, bounded repair, and live scenario evidence.
- Save safety, allowlisted sync, and the official REPENTOGON launcher as an external prerequisite.
