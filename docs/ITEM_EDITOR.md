# Using the item editor

With Isaac closed, run `npm run workbench` and select **Item editor**. The regular chat remains available when you close the editor.

## Try the casino wheel

1. Open **Load casino example** if another project is selected. Press **Play** and choose a payout. You can preview the example without a model, an image server, or installation.
2. Jump to **Ball landed** at tick 60. Check that the ball sits on the chosen color and the map highlights the matching effect. At tick 78 all parts disappear. The stage shows timing and artwork. It does not run Lua, calculate damage, or simulate collisions.
3. Select **Coins** on the map and change the amount under **Settings**. Drag the landing cue to change when its bindings fire. To also move the visual landing, change the last rotation and orbit keyframes in **Timing & motion**. Each second contains 30 ticks.
4. Select **Save draft**. Use the project picker to reopen drafts. The editor retains the previous five saves in the project's history directory. Undo and redo apply to the current editing session.
5. **Generate** builds the item and validates the package. The configured image backend is used. The placeholder backend draws the wheel, ball, icon and payout flashes locally. Generative image services may interpret slot positions differently, so preview all outcomes before installing.

## Make a new item

Choose **+ New** to start with a simple heal. Edit it directly or describe a different item and choose **Draft with AI**. **Sketch** lets you label triggers, parts and effects, connect them with arrows, and add freehand notes. Drafting sends the request, plan when revising, structured drawing and a picture of any sketch to the configured model. The chat token limit also applies to editor model requests. Drafting and generation can incur provider charges. Leave **Auto-generate** off to review the map before requesting sprites or Lua handlers.

- **Design** shows the active sequence. Drag nodes to arrange them. Select a node and edit its connections or add a new sequence. A cue can activate gameplay effects and start clips. Decision weights must total 100. Choose a preview outcome to inspect its path.
- **Art & frames** accepts PNGs for the icon, base images and individual frames. Choose a clip for sprite sheets or frame sets. Painting or importing locks that art. Unlock before regenerating it. Regenerating an unlocked part replaces its source and frame overrides. Matching inputs reuse previous builds. Failed nodes can be retried individually. Choose **Generate** after single-part changes to assemble the package.
- **Item & style** sets name, description, type, quality, charges and palette. Removing a project here also removes its installed item through the existing uninstall flow.
- **Custom Lua** takes a summary and declared APIs such as `EntityPlayer:AddCoins`. The permitted subset includes numeric locals, conditions, approved player calls, and the visual helpers `play` and `spawn`. Callback registration, arbitrary sprite loading and loops are rejected. Generation never runs the returned Lua on the host.

The package and draft are separate. A failed compile leaves the last validated build in the library. Editing a project does not change Isaac until you generate and install. The library's Install action uses the last published package. Choose **Item editor** while that item is selected to reopen its project.

## Live checks still pending

Use **Install** with Isaac closed. Launch through REPENTOGON, enable the mod and personally select Save File 2 or 3 only. Never use Save File 1 for testing. Obtain the item in a test run using the game's debug console by collectible name. Close Isaac before changing, installing or removing a package.

- **Milestone 6**. Use Casino Wheel. Check that the overlay follows the player, the ball stays attached and exactly one payout occurs when the ball stops. Red gives +1.5 damage for the room, black gives three coins and green restores one red heart if space is available. Confirm cleanup after the flash. Leave the room during a spin and check that the default cancel rule prevents a late payout. Note rendering order, alignment and any Lua errors.
- **Milestone 14**. Draft another multi-part item from a description or sketch. Change a cue, import a frame, generate and preview the result. Install and compare the actual playback and effects with the preview. Record the item name, trigger, expected and actual behavior, and relevant Lua errors.

Standalone sprites and keyframed projectile visuals are provisional until live testing. Impact cues use damage from an owned tear. The editor does not create new engine projectile types. Offline checks use a temporary mod directory and trusted fixtures with mocked game APIs.
