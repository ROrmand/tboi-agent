# Using the item editor

With Isaac closed, run `npm run workbench`. Choose **+ New item** for a conversation or select an item in the library. The four tabs share the same item.

## From an idea to a draft

In **Chatbot**, describe when the item activates and what should happen. For example, “Make an active item that spins a wheel. Red boosts damage for the room, black gives three coins and green heals one heart.” Ask questions to brainstorm or request a change to revise the draft.

By default, a design request saves a plan and explains the sequence. To build it immediately, check **Generate art** before pressing Enter. After a successful draft or revision, the editor generates sprites and required Lua handlers, validates the package and opens **Assets**. The checkbox applies to one send. Questions never trigger a build.

For a simple new item, the editor can fill in an omitted sequence, link an effect to a single cue or start an unused single-clip part. It validates the result and asks the model for one correction if needed. For a passive damage or speed bonus “while held”, the built-in boost refreshes on room entry. It may take until the next room to start.

Chat and generation can incur provider charges. The token limit applies to each model call, including repairs. Use **Review sequence** to see the draft, then adjust it on the canvas or describe a change in chat. Sending a message saves pending valid edits first.

## Revise artwork in chat

Name a part in the saved project, for example “Polish the wheel with a thin brass rim”, “Simplify the icon” or “Redesign all the assets”. The editor updates the requested visual descriptions, keeps locked sources and leaves gameplay unchanged. **Awaiting redraw** lists pending assets. The previous images stay visible until you choose **Generate assets** or send the request with **Generate art** checked. Use **Assets** to review the new description or regenerate one source.

Generated stills share the item's palette. ComfyUI uses shape guides for wheels, balls, roulette icons and bursts, and a soft centering guide for other subjects. The editor removes stray pixels, fits each sprite to its frame and checks for clipping, empty results and malformed circles. A failed quality check can request one additional image per asset, which can incur another provider charge. If both attempts fail, the previous source remains available. Imported and painted images bypass this cleanup.

## Connect the steps

In **Sequence**, choose **Start with a trigger** to draw a new item by hand, or work on the sequence from chat. Choose a box type and click the canvas to place it. Drag a box to rearrange it. Click a box to edit its properties. Choose **Arrow**, then connect a source box to a destination.

| Draw | What happens |
| --- | --- |
| Trigger → Part | Start a visual track for the part. |
| Trigger → Cue | Mark a moment in this sequence. |
| Cue → Effect | Apply gameplay at that moment. |
| Trigger → Effect | Create the cue automatically and bind the effect. |
| Cue → Part | Play a clip when the cue fires. |
| Decision → Cue | Limit a binding to an outcome. Decision weights must total 100. |
| Part → Part | Attach the second part to the first. |

Use **Play** to preview with placeholders. Select a part or cue and expand **Timing & motion** to adjust tracks, keyframes and cues. There are 30 ticks per second. The preview shows timing and artwork. It does not run Lua, calculate damage or simulate collisions.

## Try the casino wheel

1. Choose **Sequence** and **Load casino example**. This opens a separate unsaved draft. No model, image server or installation is needed.
2. Pick a payout and press **Play**. Jump to **Ball landed** at tick 60. Check that the ball sits on the chosen color and the matching path lights up. At tick 78 all parts disappear.
3. Select the coins effect and change the amount. Move the landing cue to change when the payout fires. To move the visual landing too, adjust the last rotation and orbit keyframes.
4. Choose **Save draft** to keep the example in the library. The editor retains the previous five saves in the project history. Undo and redo apply within the current editing session.

## Art and installation

- **Assets** shows the icon, parts and clip folders. Open a clip to inspect its frames and preview the animation. Use **+** to bring in production art or attach an image to the next chat message as a reference. A reference leaves production sprites untouched. Importing or painting production art locks it. Unlock it before regenerating. Regenerating an unlocked part replaces its source and frame overrides.
- **Advanced** contains the item name, pickup text, type, quality, charges, art direction and palette. It also shows session status, package inspection and validation, sync, logs, the REPENTOGON launcher and deletion.
- **Generate assets** uses the configured image backend, generates required handlers and validates the package. This can incur provider charges. Matching inputs reuse existing work. Retry failed nodes individually, then use **Generate assets** to assemble the package. With the placeholder backend, the wheel, ball, icon and flashes are drawn locally. Other backends may interpret slot positions differently. Preview all outcomes.
- **Custom Lua** takes a summary and declared APIs such as `EntityPlayer:AddCoins`. The permitted subset includes numeric locals, conditions, approved player calls and the visual helpers `play` and `spawn`. Callback registration, arbitrary sprite loading and loops are rejected. Generation never runs the returned Lua on the host.

A failed build leaves the last validated package intact. **Install** requires a current validated build and a closed game. Older chat packages still open in the library. Asking for a revision creates a separate editable draft and preserves the original package.

## Live checks still pending

Use **Install** with Isaac closed. Launch through REPENTOGON, enable the mod and personally select Save File 2 or 3 only. Never use Save File 1 for testing. Obtain the item in a test run using the game's debug console by collectible name. Close Isaac before changing, installing or removing a package.

- **Milestone 6**. Use Casino Wheel. Check that the overlay follows the player, the ball stays attached and exactly one payout occurs when the ball stops. Red gives +1.5 damage for the room, black gives three coins and green restores one red heart if space is available. Confirm cleanup after the flash. Leave the room during a spin and check that the default cancel rule prevents a late payout. Note rendering order, alignment and any Lua errors.
- **Milestone 14**. Draft another multi-part item from a description or the canvas. Change a cue, import a frame, generate and preview the result. Install and compare the actual playback and effects with the preview. Record the item name, trigger, expected and actual behavior, and relevant Lua errors.

Standalone sprites and keyframed projectile visuals are provisional until live testing. Impact cues use damage from an owned tear. The editor does not create new engine projectile types. Offline checks use a temporary mod directory and trusted fixtures with mocked game APIs.
