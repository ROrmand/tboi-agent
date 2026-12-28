# Item editor plan

This plan covers a desktop item editor where a player drafts how an item works before any art or Lua is generated. Art, animation, and mechanics are then produced from that one draft and can be edited separately.

The desktop editor is implemented for offline testing. Milestones 6 and 14 still require player confirmation in Isaac. See [Using the item editor](ITEM_EDITOR.md) for the walkthrough and live checks. [Module interfaces](ITEM_EDITOR_INTERFACES.md) records the shared data format.

## 1. Goal

Let a player design a detailed, multi-part item, see how its art and effects connect, preview the result in the Workbench, and install it into Isaac.

The reference item for this plan is a casino active item. Using it shows a roulette wheel above the player. The wheel and ball spin and slow down, the ball lands on a slot, and the matching payout is applied.

## 2. Decisions

| Topic | Decision |
| --- | --- |
| Source of truth | One versioned item plan in JSON. The connection map, timeline, preview, art files, and Lua are all derived from it. |
| Order of work | Draft the plan, review it, preview with placeholders, then generate art and mechanics. |
| Assets | Named parts with a separate role. Several parts may share a role. |
| Art and code link | Named clips and cues. Editor-generated playback code plays clips and fires cues. Mechanics attach to cues. |
| Mechanics | Built-in effect blocks first. Custom Lua handlers are allowed later and stay statically checked. |
| Connection view | A structured diagram generated from the plan. A freeform sketch is a separate input mode. |
| UI stack | Plain browser ES modules, canvas, and SVG, matching the current Workbench. No bundler or UI framework. |
| Compatibility | The existing chat flow and v1/v2 packages keep working. The editor is an additional path. |
| Installation | Unchanged. Install only with Isaac closed, through the existing validation and sync. |

## 3. Non-goals

- Mid-run installation of editor items.
- Changes to the native runtime, the in-run Creator, reservation ledgers, or saves.
- Costumes, familiars, sounds, and special tear families.
- Connections or synergies between different library items.
- A general-purpose node programming language.
- Running model-authored Lua on the host.
- Release packaging of the editor.

## 4. Baseline before the editor

- `desktop/item-chat.mjs` infers an intent and immediately builds Lua and art.
- `bridge/effect-art.mjs` accepts only `projectile`, `placed_object`, and `effect`, one of each. `bridge/item-intent.mjs` folds unknown art requests into `artDirection`.
- `bridge/asset-templates.mjs` fixes 32×32 cells, clip names, frame counts, and delays.
- `bridge/asset-packer.mjs` writes one layer with no transforms or events.
- `bridge/animation-motion.mjs` animates one still image. The fuse, blast, puddle, and splash motions keep only its color.
- `bridge/item-package.mjs` and `bridge/item-validate.mjs` accept only the fixed effect IDs. Sync maps declared effect files to `resources/gfx/effects/custom/{itemId}/`.
- `bridge/item-custom-effect.mjs` checks a restricted Lua subset and requires literal sprite paths and clip names.
- `bridge/item-library.mjs` stores one package per item and deletes the previous one on replacement.
- `bridge/asset-preview.mjs` renders each clip as a separate animated WebP.

## 5. Architecture

```text
Chat or sketch
      |
      v
Item plan (plan.json)  <----  map, timeline, art editor
      |
      +--> preview evaluator --> canvas preview
      |
      +--> part packer -------> PNG + ANM2
      |
      +--> Lua compiler ------> item.lua
      |
      v
Validated item package --> existing Install
```

### 5.1 Project storage

Store editor work in a project directory beside the library, outside the installable package:

```text
<root>/projects/{itemId}/
  plan.json
  sketch.json            optional freeform sketch
  sources/{partId}.png   imported or generated source image
  frames/{partId}/{clip}/{n}.png
  handlers/{effectId}.lua
  history/               bounded snapshots
```

The package remains the compiled output. Saving a project must be atomic, and a failed compile must leave the last good package in place. Deleting an item also deletes its project.

### 5.2 Item plan

`content-contract/item-plan.schema.json` describes the format and `bridge/item-plan.mjs` validates it.

| Field | Contents |
| --- | --- |
| `schemaVersion` | `1` |
| `item` | Name, description, type, quality, charges. |
| `style` | Shared palette and a short style description. |
| `parts` | Named art parts. |
| `sequences` | Timelines started by a trigger. |
| `effects` | Gameplay effects. |
| `layout` | Map positions for the editor only. Ignored by the compiler. |

**Part**

- `id`: lowercase identifier, unique in the plan.
- `role`: `overlay`, `attached`, `world`, `projectile`, or `burst`.
- `parent`: optional part ID for `attached`.
- `size`: width and height in pixels. `pivot`: x and y.
- `description`: the visual brief used for generation.
- `clips`: named clips with `loop` and a list of frames, each with a frame reference and a delay in ticks.
- `source`: `placeholder`, `generated`, or `imported`.
- `locked`: true once the player has edited or imported it.

**Sequence**

- `trigger`: `on_use`, `on_fire`, `on_hit`, `on_kill`, `on_room_enter`, or `on_room_clear`.
- `duration`: total ticks.
- `tracks`: which part plays which clip, starting at which tick, with optional keyframes for offset, rotation, scale, and opacity.
- `cues`: named moments at a tick, or on an event such as `impact`.
- `decisions`: weighted outcomes chosen when the sequence starts.
- `bindings`: cue to effect or to a follow-up clip, optionally limited to one outcome.
- `onInterrupt`: `cancel` or `finish_now` when the player leaves the room.

**Effect**

- `id`, `kind`, and parameters.
- Initial kinds: `stat_boost`, `heal`, `give_pickup`, `damage_radius`, `status_radius`.
- Later: `custom_lua`, with a summary and declared APIs.

All times are integer game ticks at 30 per second.

### 5.3 Limits

These are starting values. Adjust them after the live check.

| Limit | Value |
| --- | --- |
| Parts per item | 8 |
| Part size | 8 to 128 pixels per side |
| Clips per part | 6 |
| Frames per clip | 32 |
| Atlas size | 1024×1024 |
| Sequences per item | 4 |
| Sequence duration | 300 ticks |
| Cues per sequence | 16 |
| Effects per item | 16 |
| Concurrent sequences in game | 8 per item |

### 5.4 Plan validation

Reject a plan when:

- An ID is duplicated or a reference points to something missing.
- A cue falls outside its sequence.
- A track uses a clip the part does not have.
- Decision weights are not positive or do not total 100.
- A part's parent chain loops.
- An effect is not bound to any cue.
- A trigger does not fit the item type, such as `on_use` on a passive item.
- Any limit is exceeded.

Warnings, such as an unused part or a cue with no binding, are shown on the map without blocking.

## 6. Connecting art and code

### 6.1 Package changes

Add an optional `spec.parts` array. Each entry has `id`, `atlas`, `anm2`, and the declared clip names. Files live at `parts/{id}.png` and `parts/{id}.anm2` and install to `resources/gfx/effects/custom/{itemId}/parts/{id}.png` and `.anm2`.

A package uses either `effectAssets` or `parts`, never both. Existing packages validate exactly as before.

Update every consumer of declared effect paths: manifest hashing, extra-file checks, sync targets, image validation, library previews, and uninstall. Part IDs must not contain `save`, because sync rejects targets with that text. Reinstalling an item after removing a part should also remove that part's previously installed files.

### 6.2 Packing

`bridge/part-packer.mjs` packs a part's frames into one atlas and writes an ANM2 with the declared clips. It does not crop or rescale frames that already match the part size. Transforms stay in the plan and are applied by playback code, so the preview and the game share one source.

### 6.3 Playback

`bridge/plan-timeline.mjs` is a pure module with no Node imports. Given a plan and a tick, it returns the visible parts, their frames and transforms, and the cues fired on that tick. The preview uses it directly. The Lua compiler emits the equivalent logic.

`bridge/plan-compiler.mjs` writes a self-contained `item.lua` that keeps the existing `Item.register(mod, collectibleId)` shape. The generated code:

- Registers the trigger callback and guards it with the collectible ID.
- Chooses decision outcomes at the start using the item's RNG.
- Advances sequences in `MC_POST_UPDATE`.
- Draws parts with standalone `Sprite` objects in `MC_POST_RENDER`, using `Isaac.WorldToScreen`.
- Fires each cue once.
- Clears sequences on `MC_POST_NEW_ROOM` according to `onInterrupt`.

Confirm the rendering approach in a live test before building on it. If standalone sprites draw incorrectly, fall back to owned `EntityEffect` entities.

### 6.4 Outcome-driven motion

A track can target an outcome. For the roulette wheel, the part records an angle for each slot, and the compiler eases the wheel's rotation so the chosen slot ends under the ball. The outcome is always chosen before the animation starts.

### 6.5 Custom Lua handlers

A handler is a function body that receives a fixed context: `player`, `position`, `rng`, and `outcome`. It may call editor-provided helpers such as `play(part, clip)` and `spawn(part, position)`.

Validate each handler on its own with the rules in `bridge/item-custom-effect.mjs`, adapted for a function body. Handlers cannot register callbacks or load sprite paths. The compiler inserts validated handlers into the generated module. The compiler's own output is trusted and tested with fixtures.

## 7. Editor views

### 7.1 Connection map

An SVG diagram generated from the plan. Node kinds are trigger, part, cue, decision, and effect. Part nodes show thumbnails and effect nodes show their values. Selecting a node opens its settings. During preview, the active path is highlighted.

Editing on the map changes the plan: add or remove nodes, reconnect cues to effects, and edit parameters.

### 7.2 Preview stage

A canvas showing a mock room with a player marker and a target dummy. Controls are play, pause, scrub, step, and an outcome picker. Fired cues appear as labels. Parts without art are drawn as labeled placeholder shapes.

The stage shows visuals and event order only. It does not simulate damage or collisions.

### 7.3 Timeline

One row per track. The player can move and resize clips, drag cues, and edit keyframes. Changes update the preview immediately.

### 7.4 Art editor

- Import a PNG for the icon or any part, with background removal, crop, and fit controls.
- Import a sprite sheet or a set of frames for a clip.
- Edit frames with pencil, eraser, fill, and eyedropper, using the shared palette and onion skinning.
- Reorder, duplicate, delete, and retime frames.
- Regenerate one part. Locked parts are skipped unless the player unlocks them.

### 7.5 Sketch

A freeform canvas with pen, text, arrows, and typed shapes for trigger, part, and effect. Typed shapes and their connections are sent to the agent as structured data. The freehand drawing is sent as a reference image through the existing picture path.

## 8. Generation flow

1. The player describes or sketches the item.
2. `bridge/plan-draft.mjs` asks the model for a plan and validates it. No art or Lua is generated.
3. The player reviews the map and the placeholder preview. Chat follow-ups revise the plan.
4. **Generate** fills each unlocked part and any custom handlers. Each node reports its own status and can be retried alone.
5. The compiler builds the package, and validation runs.
6. The player previews the result and installs.

An auto-generate option skips the review step.

After generation, each part and handler stores a hash of the inputs it was built from. Only entries whose inputs changed are regenerated. Locked entries are kept and marked as out of date if their inputs changed.

## 9. Reference item: casino wheel

| Part | Role | Size | Clips |
| --- | --- | --- | --- |
| `wheel` | overlay | 64×64 | `idle`, `spin` |
| `ball` | attached to `wheel` | 16×16 | `idle` |
| `payout_flash` | burst | 48×48 | `red`, `black`, `green` |

| Tick | Cue | Result |
| --- | --- | --- |
| 0 | `spin_start` | Outcome chosen. Wheel spins and ball orbits. |
| 60 | `ball_landed` | Wheel and ball stop on the chosen slot. Payout applies. |
| 78 | `finished` | Parts are removed. |

| Outcome | Weight | Effect |
| --- | --- | --- |
| Red | 50 | Temporary damage boost |
| Black | 40 | Coins |
| Green | 10 | Heal |

Check this in as `content-contract/plans/casino-wheel.json`, and use it in tests with placeholder art.

## 10. Milestones

Implement each milestone in its own worktree. Run the focused tests while working and `npm test` before finishing.

| # | Milestone | Main files | Acceptance |
| --- | --- | --- | --- |
| 1 | Plan schema and validation | `content-contract/item-plan.schema.json`, `bridge/item-plan.mjs`, casino sample | The sample validates. Each rejection rule has a test. |
| 2 | Timeline evaluator | `bridge/plan-timeline.mjs` | Given the sample, fixed ticks return expected frames, transforms, and cues. Each cue fires once. |
| 3 | Preview stage and read-only map | `workbench/editor/stage.mjs`, `workbench/editor/map.mjs` | The sample plays with placeholders. Scrubbing and outcome selection work. The map highlights the active path. |
| 4 | Named parts in packages | `bridge/part-packer.mjs`, `bridge/item-package.mjs`, `bridge/item-validate.mjs`, `bridge/item-install.mjs`, `bridge/asset-preview.mjs` | A multi-part package validates, installs, and uninstalls only its own files. Existing package tests pass unchanged. |
| 5 | Lua compiler and built-in effects | `bridge/plan-compiler.mjs`, `bridge/plan-effects.mjs` | The sample compiles to valid Lua. A trusted fixture run in wasmoon with mocked APIs fires cues on the same ticks as the evaluator and cleans up on room change. |
| 6 | Live check of the sample | none | On Save File 2 or 3, the wheel and ball appear, land on the chosen slot, pay out, and clean up. Record Lua errors. |
| 7 | Project storage and IPC | `bridge/item-project.mjs`, `desktop/main.mjs`, `desktop/preload.cjs` | Projects save, reopen, and delete. A failed compile keeps the previous package. IPC inputs are validated. |
| 8 | Draft-first chat | `bridge/plan-draft.mjs`, `desktop/item-editor.mjs` | A description produces a plan without calling art or Lua generation. Follow-ups revise the plan. |
| 9 | Editable map and timeline | `workbench/editor/` | Edits update the plan and preview. Invalid edits are shown on the affected node. Undo works. |
| 10 | Per-part generation | `bridge/part-art.mjs` | Each part generates independently with placeholder, ComfyUI, or Nebius. Changing one effect does not regenerate art. Locked parts are preserved. |
| 11 | PNG import and frame editor | `bridge/part-import.mjs`, `workbench/editor/art.mjs` | Imported images are size-checked and re-encoded. Edited frames appear in the preview and the compiled package. |
| 12 | Custom Lua handlers | `bridge/plan-handlers.mjs` | Valid handlers compile. Forbidden APIs, callback registration, and sprite path loads are rejected. |
| 13 | Sketch input | `workbench/editor/sketch.mjs` | Typed shapes and connections reach the draft request. The sketch is saved with the project. |
| 14 | End-to-end live acceptance | none | A player drafts, edits, generates, and installs a new multi-part item and confirms its behavior in game. |

Milestones 1 to 6 prove the core design. Reassess the rest of the plan after milestone 6.

## 11. Invariants

- Keep `sharp` as the image library and keep ComfyUI optional.
- Validate all data crossing IPC and all model output.
- Bound imported image size and dimensions, and re-encode imports.
- Never execute model-authored Lua on the host. Only trusted fixtures run in tests.
- Keep install and game state distinct. Never select or modify a save.
- Do not read or print API keys.
- Keep the existing chat flow and package formats working.

## 12. Open questions

1. Should the editor be a separate mode in the Workbench, or replace the chat flow once it is stable? This plan assumes a separate mode.
2. Is standalone `Sprite` rendering acceptable for overlays, or should parts be entities so they sort correctly with the room? Milestone 6 decides this.
3. Which built-in effects are needed beyond the initial five?
4. Should projectiles be simulated by the playback code, or use engine tears and projectiles with custom sprites?
5. How many history snapshots should a project keep?
6. Is a built-in sketch canvas enough, or is embedding Excalidraw worth adding a bundler and React?
