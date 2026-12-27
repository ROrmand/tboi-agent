# Custom mechanics in item chat

Describe what should happen in the room. The workbench infers the trigger, target, payoff, quality, charge cost and visual assets. Attach a reference if the shape or movement matters. A follow-up edits the same item. The chat keeps the conversation and one current package.

## What to expect

Chat and library saves keep every message and your reference images. Each conversation keeps the three most recent distinct sets of assistant previews. When a reply repeats the same images with the same asset IDs in the same order, only the latest reply keeps those previews. Older replies keep their text. This limit leaves the current item's artwork and package intact.

The model should first try to deliver the complete wish using combinations of Isaac and REPENTOGON operations. It can write new Lua. The five original effects remain compatibility examples. They do not define the range of model-authored items.

| Result | What it means |
| --- | --- |
| Exact | The proposed implementation covers the requested behavior. Test it in game before relying on it. |
| Lookalike | A specific part could not be represented reliably. The reply describes the working substitute and explains the difference. |
| Blocked | The request requires forbidden access or has no credible implementation. The draft remains editable. |

An unknown API name means the workbench cannot verify that operation. It does not establish that the engine lacks the capability. The model should use another supported combination before proposing a substitute. A substitute must preserve the central interaction. A flask that only grants a damage bonus does not satisfy a request to throw a flask.

## Reviewing motion

Open a newly generated animated item and choose **Play sequence**. The storyboard lists what starts and ends each stage. The preview shows one cycle per stage at 30 fps, then clears the image. Gameplay can keep a loop running longer. Choose **Edit in chat** to request a change before installation.

For a thrown bomb, request a lit fuse during flight, a flash on impact, and a bubbling pool that dries at expiry. The generator packs the flash as a 12-tick one-shot. The pool uses `Idle` while bubbling and switches to `Arm` for its final 24 ticks. Lua must remove the pool before the drying clip repeats. The same sprite slot can serve a planted device in another item, where `Arm` still means armed.

The preview history supports visual comparison. Only the current package can be installed from the library. Intermediate animation frames stay in memory during normal generation.

## Development contract

Model-backed chat carries a custom intent alongside the existing package. It records the wish, the behavior to deliver, any gap and a composition of triggers, callbacks, API names, actions and asset classes. The library preserves this information for follow-ups. Legacy named records and imported drafts remain readable.

Use the checked-in engine vocabulary when proposing and checking compositions. Keep API and callback additions traceable to the installed edition's documentation or working mod code. Extend the vocabulary with reusable operations instead of encoding each new player idea. The workbench owns file paths, XML identity, sprite packing, validation and installation.

The checker uses static evidence in Lua and the package. It cannot prove that every code path runs, verify balance or establish that generated code is safe in every game state. Offline tests execute only trusted test fixtures. Never run model-authored Lua on the host to check its behavior.

## Live acceptance

1. With Isaac closed, send a novel wish such as “Throw a flask that poisons enemies in the splash and restores half a red heart to its owner if they are inside.” Record the promised trigger, target, duration and artwork.
2. Pick a second request that results in a disclosed lookalike. Record the exact limitation. Try a follow-up and check that the library still has one item and the reply describes the current limitation.
3. After installation, the tester starts Isaac through REPENTOGON and chooses a disposable Save File 2 or 3. Never select or modify a save programmatically.
4. Exercise each promised trigger and a negative case. For the flask, compare the owner inside and outside the splash and enemies inside and outside its radius. Verify the packed art actually plays. Check room transitions, repeated use and Continue for lingering state or errors.
5. Record game version, item, expected and observed behavior, visual result and Lua errors. A passing install or static check alone is insufficient for live acceptance.
