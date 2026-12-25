# Changelog

Aniframe started from Ink Studio 2.2.0. Versions 0.1 to 0.4 were private test versions. Earlier notes are in [docs/ink-studio-changelog.md](docs/ink-studio-changelog.md).

## v1.0.0

The first public release, for Windows 10 and 11.

### What you can do
- Draw with 50 pressure-sensitive brushes, layers, selections, rulers, filters and vector strokes.
- Animate frame by frame with several tracks, onion skin and holds, then export to MP4, WebM, GIF, APNG or PNG images.
- Connect Claude Code, Codex, Devin or another AI app with one click in `Agent access`. Agents draw on the same canvas as you, and you can undo what they do.
- Open Photoshop and Clip Studio files, and pose a mannequin or light simple shapes in 3D.
- Draw together with other people. P2P rooms are encrypted, and only someone with the join code can join.
- Get new versions from the home screen: `Download update` appears when one is out. Aniframe checks that it is genuine and asks first if you have unsaved work.

### Changed since 0.4.0
- 3D Studio has an egg, sphere, cube, cylinder and cone in place of the two sculpted heads, whose licence was unclear.
- Fixed security problems in P2P rooms, worldwide drawing sessions and the parts that read Clip Studio files.

## v0.4.0

### New
- Agents see the result of every action: an edit answers with a picture of what changed, so they can fix it before drawing on.
- Changes to frames and tracks show the frames before and after, and point out where a track is empty.
- If you change the drawing while an agent works, its refused edit shows what you changed.

## v0.3.0

### New
- Click `Connect` in `Agent access` to set up Devin, Claude Code or Codex.
- Agents can make storyboards and animatics, comic panels, and set up rulers and the canvas size.
- Agents can use masks, layer styles, screentones, adjustment layers, liquify and warp.
- Agents can use 3D: pose the mannequin and primitives, and light head studies.
- Agents can import pictures, open recent projects, and save copies and exports to `Documents/Aniframe`.
- Turn on `Share References with agents` and agents can look at your References pictures, pick colours from them and bring them into your work. It is off until you turn it on.
- Animations can be 480 frames long, 20 seconds at 24 fps. Aniframe 0.2.0 refuses to open a project longer than 240 frames instead of dropping drawings.
- Animations can have several tracks, so a mouth moves without retiming the face. Add, rename, hide and delete them in the timeline; agents can use them too.
- Moving the playhead in a long animation is quicker.
- Draw on vector layers and edit individual strokes with the pen. Agents can draw and edit strokes by ID.
- Choose File → Import SVG or drop an SVG onto the canvas to edit its shapes. Aniframe lists any details it simplified or skipped.
- Agents can read and replace pixels, put pictures into a drawing, turn scanned line art into ink, and look at full size with transparency.
- Agents can trace a reference or a scan into editable lines, then correct a single strand.
- Agents can copy part of a drawing into any other layer or drawing of an animation.
- Agents can show a tracing guide over the canvas, which you can hide or remove.
- Agents can make named restore points and open them again as copies.
- An agent can draw on any drawing of an animation while you look at another frame or layer.
- A group of agent edits that fails takes itself back, so no half-finished drawing stays.
- Agents can send large drawings in a compact form and reuse a shape on many drawings.
- A `Mannequin` button in the 3D tool puts a posable figure on the canvas.

### Fixes
- Crash recovery keeps the timing of an animation.
- One press of Undo takes back a text edit, a new or divided frame folder, a rasterized layer or a storyboard, with its pictures.
- Undo after turning on Screentone or Layer Tint turns it off again and keeps your last drawing.
- Merge Folder asks first when it cannot keep screentone, layer styles, grey display or panels.
- Resizing the canvas moves panels and text with the drawing.
- Turning agent access off stops a running batch at once, and an agent can only undo its own work.
- An agent's export shows the animation as it was when it started, and you can cancel it.
- Agents ask before opening a closed app, and leave locked rulers alone.

## v0.2.0

### New
- Turn on `Keep agents connected` in `Agent access` and set up your AI app once. It reconnects by itself every time you open Aniframe.
- Agents can work in color: pick and set colors, save palettes, fill, paint gradients and adjust layers.
- Agents can use your brushes with real pencil grain, an eraser, smooth paths and retouching, add text, and organize layers with folders, blend modes and clipping.
- Agents can send many edits in one call, so a full drawing takes seconds instead of minutes.

## v0.1.0

### New
- Choose `New animation` on the home screen to start with the timeline open.
- Aniframe Desk keeps tools on the left and color and layers on the right.
- Switch between Drawings and Timing to find a cel or adjust how long it stays on screen.
- Use `Agent access` to connect a local MCP client to one new canvas or the current document over HTTP.
- Export MP4 or WebM video with a separate output size and frame rate up to 60 FPS.

### Other
- Aniframe keeps its own settings and recovery files. Collaboration room codes start with `ANI-`.
