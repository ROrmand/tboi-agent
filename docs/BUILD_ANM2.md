# Build an atlas and ANM2 from PNG frames

Run from the repository root with Node.js 22.12+ and the project dependencies available.
This offline converter reads exported images. It requires no running ComfyUI server,
game, bridge, API key or installed mod. Use a scratch output directory.

New Workbench items automatically generate motion from one base image per visual.
The placeholder and Nebius paths work offline from ComfyUI. With ComfyUI selected,
set `COMFYUI_ANIMATION_REFINE=1` in the local configuration to render every guide
through image-to-image at 0.2 denoise. This adds one render per frame. If refinement
fails, the whole sequence uses the original guides. The default skips refinement.
Existing packages keep their original assets until rebuilt.

## Numbered frames

```powershell
node scripts/build-anm2.mjs --frames ./frames --asset projectile --out ./output --preview
```

Use one sequence per directory. Every PNG must end in a number, optionally followed
by an underscore, before the extension. Both `1.png` through `8.png` and
`ComfyUI_00007_.png` through `ComfyUI_00014_.png` work. The numbers may start
anywhere and must be consecutive and unique. Sorting is numeric. Non-PNG files
are ignored.

Add `--preview` to either command to export an animated WebP of the default
clip from the packed atlas and ANM2. Add `--key-background` for RGB output
with a solid background. The converter removes edge-connected pixels matching
the corner color. Check the preview for stray borders and lost highlights.

## Explicit order

```powershell
node scripts/build-anm2.mjs --manifest ./frames/animation.json --out ./output
```

Save this example as UTF-8 JSON beside the images. List local filenames in playback
order. Repeating a name reuses that frame. Subdirectories, absolute paths, symlinks,
extra keys and timing overrides are rejected. The manifest limit is 64 KiB.

```json
{
  "asset": "tear",
  "frames": [
    "a.png", "b.png", "c.png", "d.png",
    "e.png", "d.png", "c.png", "b.png"
  ]
}
```

## Fixed v2 layouts

Use one still PNG per frame, each at most 16 MiB and 16,777,216 pixels.
Keep the canvas dimensions and subject alignment consistent. Each image needs
both fully transparent background pixels and visible artwork after optional keying.

All cells are 32 x 32 pixels at 30 fps. Delays below are in animation ticks.

| Asset | Input frames | Atlas pixels | Playback |
| --- | ---: | --- | --- |
| tear | 8 | 256 x 416 | The same cycle at 13 sizes, one row each for RegularTear1 through RegularTear13. All loop with delay 2. |
| projectile | 8 | 256 x 32 | Idle loops with delay 2. |
| placed_object | 24 | 768 x 32 | First 12 Idle, then 12 Arm, on one row. Both loop with delay 2. |
| effect | 12 | 384 x 32 | Play runs once with delay 1. |

The command creates the output directory as needed and prints the output paths
as JSON. Keep `<asset>.png` and `<asset>.anm2` together, for example
`output/projectile.png` and `output/projectile.anm2`. The ANM2 references the
PNG by filename. Existing files are never overwritten. Choose a new output directory
for another build. Errors go to stderr and return a nonzero exit code.
