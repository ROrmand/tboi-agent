# Item chat and library

Approved desktop update, December 2026. This replaces the player-facing layout in sections 6 and 7 of the custom item workbench plan. The in-run generator stays separate.

## Player flow

Open the launcher to a paper item library and a conversation. Use hand-inked borders, framed item icons, selection corners and a dark heading band inspired by the player’s reference. Keep keyboard navigation and readable text. New item clears the conversation. Selecting a library entry resumes it.

Send is the primary action. A wish supplies the idea. The application infers type, quality, charges, effects and required artwork. Show short progress in the thread, then an item card describing the effect, quality and how to try it. A follow-up updates the same item even if the name changes. Keep the conversation and one current package. Hide developer inspection, diagnostics and manual actions under Advanced.

### Reference pictures

Attach, drop or paste up to four still PNG, JPEG or WebP pictures alongside a written request. Each picture can be up to 5 MiB and 25 megapixels. Describe the effect in words and say which details to borrow from the pictures.

On Send, the app removes metadata and resizes each picture to fit within 1024 pixels. A vision model receives the resized pictures. Text-only models receive a small grid of colors and a palette, which can lose fine details. Set `WORKBENCH_VISION_MODEL` to a compatible model ID on the configured authoring endpoint to select a vision model for picture requests. The icon and tear generators use the resulting art description. Placeholder art remains a stand-in.

The library keeps thumbnails and the inferred art direction. Follow-ups reuse the description. Attach the picture again to have the model inspect it again.

## Implementation and acceptance

| Milestone | Acceptance |
| --- | --- |
| A — Library | Import the latest packaged revision of each draft once. Skip unpackaged edits. Preserve legacy folders and reservation data. Reopening shows one current item and its chat. |
| B — Launcher | Library, New item, conversation, composer and Send work with Isaac closed. |
| C — Intent | Infer a planted charge as an active with fuse, pulse and self-risk. Arched shots require an arc. Wall sparks require wall impact. Price power using quality budgets where supported and cap unproven effects conservatively. |
| D — Build | Stage model-authored Lua, XML, icon and supported art. Validate the package before promotion. Keep the last working item on generation or validation failure. |
| E — Install | Automatically sync only validated items with Isaac closed. Explain restart requirements in the thread. Remove owned files safely on deletion. |
| F — Effect check | Reject art-only substitutes and missing mechanics before install. Explain unsupported behavior. Offline checks cannot establish gameplay. |
| G — Advanced | Remove draft and revision navigation, quality and type forms, and manual pipeline operations from the primary view. Check the renderer and desktop IPC. |
| H — Live acceptance | A player chooses Save File 2 or 3, confirms one chat-built collectible appears and exercises its stated trigger and payoff. Record observed behavior and any Lua errors. |

## Boundaries

Keep install and game state distinct. A successful sync establishes only that files were installed. Never select or edit a save. Preserve the existing registry, file allowlist, native setup safeguards and configured art backends. Keep templates for offline testing. Unsupported mechanics must fail clearly. New reusable gameplay recipes, the sketch board, native runtime changes and distribution are separate work.
