# Novel item art and ANM2 stitching

Approved for implementation, December 2026. This extends the custom-item art pipeline so chat-built items can carry icons, projectiles, placed objects, and multi-frame effects. It keeps the current ComfyUI, placeholder, and Nebius still-image backends. Novel Lua mechanics stay a later specification.

## Launcher and activity

When ComfyUI is configured, warm the local server in the background while the launcher opens. Reuse an existing server and share readiness across requests. Never start a local server for a remote endpoint. Keep the interface responsive and show actionable startup errors. During Send, show a chronological activity list with safe operation descriptions, frame counts, validation, retries and installation results. Keep secrets, raw commands, private prompts and base64 data out of the list.

## Integration contract

- Templates use fixed grids for this release. Asset IDs match their classes. Use projectile (1 frame, Idle), placed_object (2 frames, Idle and Arm), effect (4 frames, Play). All cells are 32 by 32 in a single row. Each template has templateId, assetClass, columns, rows, cellWidth, cellHeight, pivotX, pivotY, fitWidth, fitHeight, fps, defaultAnimation, animations (array of {name, loop, frames: [{index, delay}]}). Every cell is used.
- A exports loadAssetTemplate(assetClass) async and validateAssetTemplate(template) throwing on invalid input from bridge/asset-templates.mjs. B exports async packAssetFrames({template, frames, id}) from bridge/asset-packer.mjs returning {atlasBuffer, anm2Xml, hashes}. Frames are raw still image buffers. The packer keys the background.
- C exports async generateAssetFrames({assetClass, count, prompt, seed, backend, onProgress, options}) returning an array of raw still image buffers from bridge/asset-frames.mjs. Progress is a safe display string before each frame.
- D accepts spec.effectAssets entries {id, atlas, anm2} and extraFiles keyed by effects/{id}.png and effects/{id}.anm2. Install to gfx/effects/custom/{itemId}/{id}.anm2 with the PNG beside it. Use id as the class for template validation.
- E exports normalizeArtNeeds(intent) returning an array of {assetClass, prompt} for additional assets only and async buildEffectArt({assets, backend, seed, onProgress}) returning {effectAssets, extraFiles} from bridge/effect-art.mjs. F exports buildAssetNotes(itemId, assets) returning a string from bridge/asset-notes.mjs. The parent connects these to chat, authoring, and package creation.

## Purpose

A wish such as a planted charge, a thrown potion, or a wall spark needs pictures the engine can play: a spritesheet plus an ANM2 file with named animations and frame timing. The current path generates one still icon and, optionally, one still tear. The tear atlas is 13 size crops, not a 13-frame animation.

ComfyUI still draws one isolated still per request. The harness then keys, crops, fits, stitches those stills into an atlas, and writes ANM2 from a template. The image model never draws a spritesheet and never writes ANM2 XML.

The local checkpoint already used for icons and tears remains the still-image model. Placeholder and Nebius stay available when ComfyUI is absent. A pixel-art LoRA, IP-Adapter, or animation model is optional later if live stills fail consistency or pixel style after packing.

## Contract

Each generated visual is one of these asset classes:

| Class | Frames | Typical animations | Engine use |
| --- | --- | --- | --- |
| `icon` | 1 still | none | collectible PNG, 32×32 |
| `tear` | 1 still packed into 13 size variants | `RegularTear1`–`RegularTear13` | existing custom tear path |
| `projectile` | 1–4 stills | `Idle` or four directions | potions, arrows, non-tear shots |
| `placed_object` | 2–6 stills | `Idle`, `Arm` | planted charges, floor devices |
| `effect` | 4–8 stills | `Play` one-shot | pulse, explosion, splash, spark |

Tears keep `regular_tear_v1` unchanged. Other classes use new templates with a cell grid, pivot, fit bounds, animation names, loop flags, and frame delays.

ANM2 output is XML the existing tear writer already emits, extended to multiple layer frames per animation:

- root `<AnimatedActor>`
- one spritesheet path relative to the ANM2 file
- one layer
- each animation lists the stitched frames in order, with `XCrop`/`YCrop`/`Width`/`Height` pointing at atlas cells
- `DefaultAnimation` and `Loop` come from the template
- FPS stays 30, matching Isaac ANM2

Lua plays a packed clip with `sprite:Load(...)` and `sprite:Play(name, true)`. The art pipeline owns the files. Authoring owns the load paths and animation names.

## Frame generation

Generate each frame as its own 512×512 still. Prompts stay strict: one centered object, pixel art, dark outline, solid white background, no sheet, no grid, no text.

Use a shared seed for all frames of one asset so palette and silhouette stay close. Frame prompts differ only by pose: fuse unlit, fuse lit, pulse core, pulse ring, pulse fade. Current `generateComfyImage` randomizes seed on every call; the art generator must pass the shared seed through.

After download:

1. Key the white background with the existing flood-fill.
2. Crop to opaque bounds.
3. Fit into the template cell with nearest-neighbor.
4. Reject an empty frame.

Placeholder fixtures supply deterministic colored frames so tests never need ComfyUI. Nebius uses the same still request path as icons, one request per frame.

If live frames drift in identity after this first pass, add image-to-image from frame 1 as a later ComfyUI workflow. Do not require that workflow for the first stitching milestone.

## Stitching into ANM2

The packer is deterministic:

1. Allocate an atlas whose size is `columns * cellWidth` by `rows * cellHeight`.
2. Place frame `i` in cell `i`, centered, after fit.
3. Write the PNG with the existing deterministic encoder.
4. Emit ANM2 whose crops match those cells exactly.
5. Hash pixels, PNG, and XML.

A 4-frame 32×32 effect is a 128×32 atlas. A 8-frame effect is 256×32 or 128×64. Templates declare the layout. Validation checks PNG dimensions against the template and checks that every ANM2 crop lands inside the atlas.

Offline fixture: four known 32×32 frames pack to identical pixels, crops, and hashes on every run. Tear packing tests stay green.

## Package, validation, and install

Today extra package files are allowed only as tear atlas/ANM2, and sync copies those extras to `resources/gfx/tears/custom/{itemId}/`. Effect and object art needs its own declaration and install root.

Add `spec.effectAssets` as an array of `{ id, atlas, anm2 }` with safe relative paths such as `effects/pulse.png` and `effects/pulse.anm2`. Schema, spec allowlists, extra-file rules, and manifests must accept those paths without treating them as tears.

Sync maps:

- icon → `resources/gfx/items/collectibles/custom/{itemId}.png` (unchanged)
- tear files → `resources/gfx/tears/custom/{itemId}/...` (unchanged)
- effect files → `resources/gfx/effects/custom/{itemId}/...`

Tear ANM2 validation keeps requiring `RegularTear1`–`RegularTear13`. Effect ANM2 validation checks well-formed `AnimatedActor`, template animation names, and in-bounds crops. Do not reuse the tear validator for effect files.

Package allowlisting, deletion of owned files, and Isaac-closed sync stay in force. New collectible art still needs a full restart. Never select or edit a save.

## Chat and intent

Intent already lists `artNeeds` such as `planted device` and `effect animation`, and `item-build.mjs` currently rejects anything except icon and tears. After this plan, chat builds accept the asset classes above, generate them, and pass load paths into authoring notes.

Normalize `artNeeds` to the class names. Keep free-text needs only as generation prompts. The item card should preview the icon and a strip of packed effect frames when those files exist.

This plan stops at playable art files plus Lua load-path instructions. It does not widen the mechanic whitelist, replace the effect checker, or author novel potion/planted Lua. Those wishes become possible only after art install works and a separate mechanics specification is approved.

## Milestones

Use a separate worktree for each milestone. Run the narrowest tests while iterating, then `npm test`.

| Milestone | Work | Acceptance |
| --- | --- | --- |
| A — Templates | Add `placed_object_v1`, `effect_burst_v1`, and `projectile_v1` JSON next to the tear template. | Validators reject bad grids, pivots, and animation lists. Tear template tests unchanged. |
| B — Stitcher | Pack N keyed frames into an atlas and write multi-frame ANM2. | Fixture frames produce identical PNG/ANM2 hashes. Crops match cells. Empty frames fail. |
| C — Frame generation | Generate or fixture each still. Share seed. Keep placeholder/Nebius/ComfyUI. | Offline placeholder frames pack without ComfyUI. ComfyUI path requests one still per frame. |
| D — Package | Declare effect assets, validate them, sync to the effects gfx root. | Ember Charm and tear packages still validate and sync. A fixture effect package installs and uninstalls owned files only. |
| E — Chat art | Accept normalized `artNeeds`, generate the declared classes, preview frames. | Planted-device and effect-animation needs no longer fail `UNSUPPORTED_ART`. Tear-only chat builds still work. |
| F — Load contract | Authoring notes give Lua the ANM2 path and animation names for declared assets. | Generated Lua can `Load` and `Play` the packed clip. Mechanics whitelist unchanged. |
| G — Live art check | Isaac closed for install. User picks Save File 2 or 3. | One item shows the generated icon and plays a packed multi-frame effect in game. Record Lua errors. Offline tests are not this check. |

## Boundaries

Keep `sharp` as the production image library. Keep ComfyUI optional. Do not print or request API keys. Do not operate while Isaac is active. Do not mix this art work with novel-mechanic authoring on the same branch. Costume sheets, character ANM2, fire/scythe/coin tear families, and video models stay out of this plan.
