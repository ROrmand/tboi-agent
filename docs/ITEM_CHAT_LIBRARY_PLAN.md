# Item chat and library

Approved desktop update, December 2026. This replaces the player-facing layout in sections 6 and 7 of the custom item workbench plan. The in-run generator stays separate.

## Player flow

The launcher opens to **Chatbot** with the item library on the left. **+ New item** starts a conversation. Selecting an item resumes its conversation. The shared header provides **Save draft**, **Generate assets** and **Install**.

A design request drafts and saves the item plan. The response summarizes its trigger, visual parts, cues and effects. Follow-ups revise that plan. **Sequence** shows editable boxes, connections and placeholder playback. **Assets** groups stills and animation frames by part and clip. **Advanced** holds item details, session diagnostics and package tools. See [Using the item editor](ITEM_EDITOR.md) for the connection rules and casino walkthrough.

Generation is explicit. Validate the assembled package before making it eligible for installation. Retain the previous package on failure. Keep older chat items openable and preserve their packages when a revision creates a new editor draft.

### Reference pictures

Attach, drop or paste up to four still PNG, JPEG or WebP pictures alongside a written request. Each picture can be up to 5 MiB and 25 megapixels. Describe the effect in words and say which details to borrow from the pictures.

On Send, the app removes metadata and resizes each picture to fit within 1024 pixels. A vision model receives the resized pictures. Text-only models receive a small grid of colors and a palette, which can lose fine details. Set `WORKBENCH_VISION_MODEL` to a compatible model ID on the configured authoring endpoint to select a vision model for picture requests. The plan records the art direction for later asset generation. Placeholder art remains a stand-in.

The library keeps thumbnails and the inferred art direction. Follow-ups reuse the description. Attach the picture again to have the model inspect it again.

## Implementation and acceptance

| Milestone | Acceptance |
| --- | --- |
| A — Library | Import the latest packaged revision of each draft once. Skip unpackaged edits. Preserve legacy folders and reservation data. Reopening shows one current item and its chat. |
| B — Launcher | Library, New item, conversation, composer and Send work with Isaac closed. |
| C — Draft | A design request saves a valid plan and explains the sequence without rendering art or writing a package. |
| D — Build | Generate requested assets and handlers, then validate the package before promotion. Keep the last working package on failure. |
| E — Install | Install only on request with Isaac closed. Block installation of a stale draft. Remove owned files safely on deletion. |
| F — Preview | Draw connections directly on the canvas, preview with placeholders and browse clip folders. Offline checks cannot establish gameplay. |
| G — Advanced | Remove draft and revision navigation, quality and type forms, and manual pipeline operations from the primary view. Check the renderer and desktop IPC. |
| H — Live acceptance | A player chooses Save File 2 or 3, confirms one chat-built collectible appears and exercises its stated trigger and payoff. Record observed behavior and any Lua errors. |

## Boundaries

Keep install and game state distinct. A successful sync establishes only that files were installed. Never select or edit a save. Preserve the existing registry, file allowlist, native setup safeguards and configured art backends. Keep templates for offline testing. Unsupported mechanics must fail clearly. New reusable gameplay recipes, the sketch board, native runtime changes and distribution are separate work.
