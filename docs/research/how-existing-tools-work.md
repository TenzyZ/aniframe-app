# How existing drawing and animation tools work

Research for Aniframe, 20 December 2026. This is background, not a design.

**How each one was studied**

| App | Method |
|---|---|
| Krita, OpenToonz, Blender, Ink Studio | Read selected source files at the commits listed below. Not built or run, except Blender |
| Blender 5.2.2 (installed here) | Also ran a headless script that drew and rendered frames |
| Clip Studio Paint | Official manual only. Not decompiled: its licence (section 5, iv) forbids analysing the program by reverse engineering |

"Ink Studio" is taken to mean [praisesora/inkstudio](https://github.com/praisesora/inkstudio), not the unrelated Shapeshift Labs toolkit of the same name.

## The short version

| | Clip Studio | Krita | OpenToonz | Grease Pencil | Ink Studio |
|---|---|---|---|---|---|
| A drawing is | Layer or folder ("cel") | Pixels in 64 px tiles | Vector or raster frame in a "level" | List of strokes | Layer, pixels in 256 px tiles |
| Timeline stores | Cel **name** per frame | Time → frame ID | Grid of (level, frame ID) cells | Frame → drawing index | Frame → layer ID, **one track** |
| Reuse one drawing at several times | Yes | Yes (clone frames) | Yes | Yes (index) | Yes (same ID) |
| Edit a stroke after drawing it | Vector layers | No, on paint layers | Yes, vector levels | Yes | Vector layers |
| Automatic in-betweens | Not covered in the pages read | None seen in the files read | Yes | Yes | None seen |
| Can a program draw in it? | No API found in the pages read | Python | Limited script API, no stroke call seen | Python, full stroke access | No API |
| Licence | Proprietary | GPL | BSD 3-clause | GPL | GPL-3.0 |

## What each one teaches

### Clip Studio Paint
- An animation folder is a track. Every layer or subfolder in it is one cel, and the timeline refers to cels by name.
- A folder can be one cel, so line art, colour and shadow stay separate within a single drawing.
- Cels not assigned to a frame still exist, but can't be drawn on while the timeline is enabled.
- The light table shows any chosen reference while drawing, either for one cel or for all. Onion skin shows only neighbours.
- `.clip` files: community projects describe a chunked container with an SQLite database inside. See [clip-d](https://github.com/Inochi2D/clip-d/blob/main/SPEC.md) and [clipfile-rs](https://github.com/Aodaruma/clipfile-rs).

### Krita
- A keyframe is a handle to a stored frame, so clone frames share pixels until "made unique".
- Onion skin walks outward keyframe by keyframe, tints each one, and draws it *behind* the current drawing, with an opacity per step.
- `Node.paintPolylineStroke` takes points with pressure, tilt, rotation, time and speed, and records one undoable stroke. This is a good model for an agent's "draw stroke" call.

### OpenToonz
- Drawings (levels) and timing (the xsheet) are separate. Retiming never touches a drawing.
- Onion skin has two kinds of reference: relative ("one back") and fixed ("always show frame 1").
- In-betweening matches corners between two strokes, then solves rotation, scale and movement.

### Blender Grease Pencil
- A layer maps frame numbers to drawings. A drawing holds until the next key, or for a fixed length.
- In-betweening pairs strokes **by their order in the list**, and leftovers are ignored. If the order differs between two keys, the wrong lines get matched.
- Tested here: a script created three keyed drawings with per-point width in 18 ms. Frames 1, 3, 5, 8, 9 and 12 showed drawings 1, 1, 5, 5, 9 and 9, so holds work as the source says.

### Ink Studio
- Closest existing project to Aniframe: Tauri, React and a Rust/wgpu engine, with brushes, layers, selections, PSD, `.clip` import, timeline, onion skin and video export.
- It already displays a remote person's stroke live (start, add points, finish) with a name and colour. An agent could appear the same way. However, those live strokes are only previews: finished pixels are sent separately by the author's copy.
- Gaps for Aniframe: one animation track, no MCP or scripting, no light table seen.
- The README advertises "no AI features", so MCP work may not be welcome upstream.

## Agents that already draw

- [opentoonz-mcp](https://pypi.org/project/opentoonz-mcp/1.0.0/) (MIT): shared "ink layers", reads your strokes and adds its own without replacing them. Live drawing needs a plugin compiled for the exact OpenToonz build.
- [krita-mcp](https://github.com/markswansonasher-svg/krita-mcp) (MIT): pressure strokes, a `look` tool with a coordinate grid, one undo per call. Its README does not list timeline tools in the part read.
- These descriptions come from the projects' own pages. Neither was tested.

Research findings that matter:

- [SketchAgent](https://openaccess.thecvf.com/content/CVPR2025/papers/Vinker_SketchAgent_Language-Driven_Sequential_Sketch_Generation_CVPR_2025_paper.pdf) (CVPR 2025): models place strokes better with a numbered grid, and by naming points the line passes *through* rather than curve handles. Human figures came out simple and amateurish.
- [How Far Can Coding Agents Go in Visual Generation?](https://arxiv.org/abs/2610.19025) (October 2026): agents are good at structure and weaker at visual richness. Seeing the canvas raised structural accuracy only from 83.0% to 85.6%.

So an agent alone will probably not produce strong character animation. Human key poses and corrections matter most.

## What this suggests for Aniframe

These are proposals, not decisions.

1. Keep drawings separate from timing, with several tracks, and let a cel be a folder.
2. Keep every stroke as data (points, pressure, brush, author, and a name such as "left arm") as well as pixels. That makes "redo the left arm" possible, and lets in-betweens match by name instead of order.
3. Put human and agent through the same commands and the same undo history, with each stroke tagged by author.
4. Give the agent eyes: the frame with a grid, its neighbours as onion skin, and a contact sheet of the clip.
5. Let the human guide on the canvas with rough sketches, arrows, notes pinned to a frame, locked layers, and accept or reject per stroke.
6. Read `.clip` files using the community documentation, never Clip Studio's own code.

## Source commits

- krita: `d372602ce2d5`
- opentoonz: `c09fc4483c18`
- blender: `ebe40534b222`
- inkstudio: `0457ef170023`

Clip Studio manual pages: [animation folders and cels](https://help.clip-studio.com/en-us/manual_en/600_animation/Animation_folders_and_cels.htm), [assigning cels](https://help.clip-studio.com/en-us/manual_en/600_animation/Assigning_cels_to_the_timeline.htm), [onion skin](https://help.clip-studio.com/en-us/manual_en/600_animation/Onion_skin.htm), [animation cels palette](https://help.clip-studio.com/en-us/manual_en/600_animation/Animation_Cels_palette.htm). Licence: [EULA (PDF, 2020)](https://vd.clipstudio.net/clipcontent/paint/eula/20201210_PAINT_EULA_EN.pdf).
