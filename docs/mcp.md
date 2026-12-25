# Agent access (MCP)

Aniframe lets AI apps on your computer draw, colour and animate in it through the
[Model Context Protocol](https://modelcontextprotocol.io/). Everything is built into the desktop
app, including the Windows installer. No Aniframe account or separate server installation is
needed. Drawing by hand works without any of this.

There are two ways to allow it. Both are off until you turn them on, from the robot button in the
top bar on Home or in the workspace.

| | Keep agents connected | Allow access once |
| --- | --- | --- |
| Set up in the AI app | Once | Every time |
| Works after Aniframe restarts | Yes | No |
| What agents can use | Your tabs, recent drawings, new canvases and files in `Documents/Aniframe` | One new canvas, or one document you choose |
| Your References pictures | Only if you also turn on **Share References with agents** | The same |
| Ends | When you turn it off | When you stop it, switch tabs, close the document or quit |

## Keep agents connected

1. Click the robot button and turn on **Keep agents connected**.
2. Under **Your AI apps**, click **Connect** next to Devin, Claude Code or Codex.
3. Start a new chat in that app. Every chat in it, in any folder, now has Aniframe.

**Connect** runs the AI app's own command line tool, which adds an `aniframe` entry to your user
settings. Aniframe does not edit those settings itself. The list shows the apps whose command line
tool is found on your computer. **Connected** means the entry runs this Aniframe. **Update** means
there is an `aniframe` entry that does something else, such as an old address, a program that has
moved or an entry that is switched off. Clicking it replaces the entry.

The AI app now starts a small helper, `aniframe --mcp`, together with its other tools. The helper
stays connected when you close Aniframe and finds it again when you open it, so there is nothing
to reconnect. Several AI apps can be connected at the same time; their calls take turns.

While Aniframe is closed, its tools stay listed and answer that it is closed. The agent asks
you before opening it with `aniframe_open`. If you turned agent access off, it does not open it.

For any other app, or if **Connect** fails, open **Set up another app by hand**:

- **Copy for Devin**, **Copy for Claude Code** or **Copy for Codex**: paste the line in a terminal.
- **Copy MCP settings**: add the `aniframe` entry to the MCP settings of any app that can start a
  local (stdio) server.

**What this allows.** While it is on, connected agents can see and change whatever tab you have
open, and open new ones. When you switch tabs they follow, and edits meant for the previous tab are
refused. They can also switch between your open tabs, open drawings from your recent list and
projects in `Documents/Aniframe`, write copies and exports into that folder, and read a picture file
anywhere on this computer by its path to put it on a layer. They write only new files, adding a
number when a name is taken: nothing is overwritten or deleted, your own project included. Turn it
off, or use one-time access, when you open something they should not see.

**What is stored.** The entry in the AI app, and the setup you copy, contain no token. While
Aniframe runs, its address and a token that is new on every start are in `agent-link.json` in your
private Aniframe data folder
(`%LOCALAPPDATA%\io.github.tenzyz.aniframe` on Windows). They are removed when Aniframe closes or
you turn the connection off. Other programs running as you could read them, as they could read your
other files.

## Your References pictures

Agents cannot see the **References** panel until you turn on **Share References with agents** in the
robot panel. It is off at first, separate from file access, and covers both ways of connecting. While
it is on, agents can list the pictures, look at them, pick colours from them and bring one into your
work as a layer, into a drawing or as the tracing guide. **Every picture an agent looks at is sent to
your AI app's provider.** Turning it off takes effect at once, also for a call already running, and a
tracing guide made from a reference is no longer shown to agents. Agents never add, move, zoom or
remove anything in the panel.

A picture you brought into the artwork, as a layer or into a drawing, is part of the drawing from
then on and shows in previews like the rest of it.

## Allow access once

1. Choose **Allow one new canvas** to let the agent start from blank. It cannot see any of your
   existing tabs. To continue an open project instead, choose **Allow access to this document**
   after checking its name.
2. Click **Copy HTTP setup** and paste it into your AI app's **private MCP settings**, not a
   chat, a terminal prompt or a shared project. If the app has other servers, merge only the
   `aniframe` entry. Reload its tools or restart it if required. Keep Aniframe open.
3. Ask the agent to use Aniframe. Check **Agent activity** for calls and preview the result.
   Save the project yourself when ready.

Access covers only that document. Each time you allow it you get a new token, and the address may
change, so replace the entry each time. Do not run two clients against one grant.

This way uses Streamable HTTP. The app must reach this computer's `127.0.0.1` and send the token as
`Authorization: Bearer <token>`; a cloud-only agent cannot connect. If it has separate fields, choose
**HTTP**, enter the **Server address** and paste **Access token** into its bearer-token field. Include
the `Bearer ` prefix only when entering the raw header. **Copy HTTP setup** gives this JSON:

```json
{
  "mcpServers": {
    "aniframe": {
      "type": "http",
      "url": "<server address>",
      "headers": { "Authorization": "Bearer <access token>" }
    }
  }
}
```

## Privacy

The server listens on `127.0.0.1` only. Aniframe never sends your drawing anywhere, but **your MCP
client may send previews to its AI provider**, and nearly every action an agent takes now answers with
one. Only connect apps you trust, and keep tokens private.
Your Documents folder may be a synced one (OneDrive, iCloud), so saved copies and exports are then
uploaded by that service. The pictures in your References panel reach a client only while **Share
References with agents** is on.
Aniframe's tools work on the canvas and, with **Keep agents connected**, open, import and export
files as described above. To restrict a client's separate file, shell or desktop tools, disable
those in the client.

To check either connection, ask the agent to call `canvas_state` without changing anything. With no
canvas open it should report `needsCanvas: true`. If a write times out, check the canvas before
retrying.

## Troubleshooting

| Symptom | What to check |
|---|---|
| The agent says Aniframe is unavailable | Click the robot button, turn on **Keep agents connected** and check that your AI app says **Connected**. Then start a new chat. |
| Connected, but one project still tries an old address | An old one-time entry in that project hides the permanent one. In the project folder, run `devin mcp remove --scope local aniframe` or `claude mcp remove --scope local aniframe`. |
| Tools say Aniframe is closed, but it is open | Click the robot button and check that **Keep agents connected** is on. |
| The AI app cannot start the server | Aniframe was moved or uninstalled. Open the robot button and click **Update**, or copy a new setup. |
| The server stopped after an Aniframe update | The installer closes running helpers. Reconnect the server in the AI app, or start a new chat. The setup stays the same. |
| New tools are missing after an update | Start a new chat. Some clients read the tool list only once. |
| `aniframe` already exists | Remove the old entry first, for example with `claude mcp remove aniframe` or `codex mcp remove aniframe`. |
| Connection refused (HTTP setup) | Keep the app open and use the current server address, including the port and `/mcp`. The client must run on the same computer, not in a remote workspace. |
| Unauthorized or expired (HTTP setup) | Stop access, choose a new grant, then replace the old server entry with the new **Copy HTTP setup**. Never share the token in a screenshot. |
| PowerShell reports `Unexpected token ':'` | The clipboard contains settings, not a command. Use **Copy for Claude Code** or **Copy for Codex** in a terminal. |
| Client asks to trust a folder | This is the client's own workspace permission. Only trust workspaces you recognize. |
| No canvas appears | `canvas_state` only reports that a canvas is needed. Ask the agent to call `canvas_new` with the appropriate mode. |

## Timing and video export

Specify the frame count as well as the timeline FPS. For a two-second clip, use 60 frames
at 30 FPS or 120 at 60 FPS. Changing the timeline to 60 FPS while keeping just 60 frames
shortens it to one second. To keep playback speed, change FPS in **Export** instead.

An animation can have 480 frames, which is 20 seconds at 24 FPS. A project with more than 240 is
saved so that Aniframe 0.2.0 and older refuse to open it, with the message that it needs Aniframe 0.3
or newer: those versions would drop every drawing after frame 240. Shortening it to 240 frames or
fewer removes that requirement. Those versions also refuse projects with multiple animation tracks
or editable vector strokes.
A GIF holds every frame in memory, so a long one has to be smaller: 480 frames of
a 1920×1080 canvas fit at a longest side of 1280 px. MP4 and WebM have no such limit.

Save your editable `.ink` project first. In the timeline choose **Export**, **MP4 Video**
or **WebM Video**, select the resolution and FPS, then **Export Video**. FFmpeg is optional
and not bundled. For frame-accurate video, make sure it is on PATH before starting Aniframe.

A connected agent can export too, into `Documents/Aniframe`. It needs FFmpeg for MP4 and WebM.

## Try a prompt

Try one of these in your agent:

> Use Aniframe to draw a red kite above a hill, 1200 by 900. Check the preview.

> Draw a fox in Aniframe in full colour. Save its palette first, keep line art, flat colour and
> shading on separate layers, and shade with a clipped multiply layer.

> Use my storyboard to animate a bouncing ball at 12 fps for one second. Draw keys at
> frames 0, 4 and 8: high left, squashed on the ground, high right. Check each pose.
> Leave the holds for me to review before drawing in-betweens.

> Make a six-panel storyboard of a cat that knocks a cup off a table, with the camera and the
> action under each panel.

Describe your panels in chat or attach them to a client that can see images. The agent interprets
the request and chooses the mode; Aniframe does not run a model, read the chat or import the
storyboard automatically. For a static sheet of panels, ask for a **drawing**; for a timed
animatic, an **animation**. A client that cannot see image results cannot visually check its work.

The agent calls `canvas_state`, reads `aniframe_guide` and, when `needsCanvas` is true, calls
`canvas_new` once. For the ball example the arguments are `{"mode":"animation","fps":12,"frames":12}`.
The first cel holds for the whole clip. Draw on its layer, then use `cel_create` at frames 4 and 8
and draw each pose on the returned layer. The result is three four-frame holds. Split inside those
holds to draw additional poses; selecting a held frame alone does **not** make it independent.
Creating a cel at an existing start inserts a frame and can move later poses.

## Following the agent on the canvas

A blue pointer stays in the shared viewport between calls and frame changes. It follows
stroke paths, shape drags, fill seeds and layer translations. For actions without a click
location (such as selecting a cel or reading state), the badge names the action at the last
position. The frame number matches the editor's one-based display. The pointer stays at the
edge for offscreen work and is hidden during playback and after access ends. It never appears
in previews, saved artwork or exports. Batches paint atomically; tracing can finish afterwards.
Reduced motion shows endpoints only.

## Colour and brushes

Every paint tool takes a colour as `#RRGGBB`, or uses the editor's foreground colour when the agent
leaves it out. `color_set` changes the foreground and background colour for both of you, `color_pick`
is the eyedropper, and `palette_create` saves a palette in your **Color Sets** panel so a character
keeps the same colours in every frame.

Each item in `draw_strokes.strokes` can include a `tool`:

- `brush` (default): the pressure-sensitive round brush.
- `pencil`: graphite that catches on the paper, at 65% of the requested opacity.
- `pen`: a firmer round nib with effective pressure `0.7 + 0.3 * pressure`.
- `airbrush`: a soft edge that builds up slowly, for shading and glow.
- `eraser`: removes paint.

Or a `brushId` from `brush_list`, which covers the pens, pencils, chalks, markers and paint brushes in
your library and the ones you imported, with your own settings. Agent strokes use a brush's tip,
pressure, spacing, taper and paper grain. They do not have its dual brush, wet colour mixing or an
imported paper texture yet, so an oil or watercolour brush looks plainer than when you use it. The brush you have selected does not
change.

## Tools

Coordinates are full-resolution document pixels: `(0,0)` is the top left, `x` grows right, `y` grows
down. Frames are zero-based. Colours are `#RRGGBB`, pressure and opacity are `0..1`.

### What the agent sees

Every tool that does something answers with a picture of its result, so the agent can judge it and fix
it before the next action. Tools that only read, `checkpoint_create` and `document_save` send none.

- Drawing, colour and layer tools show the area that changed, at most 512 px on its longest side. A
  change over 60% of the canvas shows the whole frame at 768 px. On a cel, drawing tools also show the
  drawing before it in red and the one after it in blue.
- Frame and track tools show the affected frames before and after. Other tools show what they moved to,
  opened, set or wrote.
- A drawing on another cel is shown at that cel's own frame. Your playhead does not move.
- If nothing visible changed, the answer says so and sends no picture. A large fill warns that it may
  have leaked.
- A write refused because the drawing changed shows what changed, and the revision to use.
- A picture that fails, or comes too late for the call's time limit, never turns a finished action
  into an error.

Every action tool takes `look`: `auto` (default), `wide` for the whole frame, or `none` for no picture.
It goes on `batch_edit` itself, not on its steps; a batch sends one picture, or a sheet of up to six
changed frames.

| Tool | What it does |
| --- | --- |
| `aniframe_open` | Kept connected only: start Aniframe when it is closed, after you ask for it or agree |
| `aniframe_guide` | Built-in instructions for tools, colours, layers, key poses, timing and visual checks |
| `canvas_new` | `mode` is `drawing` or `animation`. Width and height 1–4096 px each (default 1920×1080); animation takes `fps` 1–60 and `frames` 1–480 (defaults 12 and 24). Returns state. One-time access allows it once, and only for a new-canvas grant. |
| `canvas_state` | Size, layers (top first) with blending and clipping, active layer, cel timing and the current `revision`. One answer lists 300 layers, with everything that is not a cel and the cels nearest the playhead first; `layersFrom` reads the rest |
| `canvas_preview` | PNG up to 1024 px of the current frame, another `frame`, or a `crop`, with how to map it back to document pixels. For another place or a closer look: actions already show their own result |
| `full_preview` | The canvas, a `frame`, or a single `layerId` at original size with transparency (up to 4096 px). `crop` for detail, `maxSize` for a smaller image, `paper: false` without the Background, `guide` to include the tracing guide. A clipped or hidden layer is shown by its own pixels, without mask, opacity or effects |
| `guide_set`, `guide_clear` | Place a picture from `data` or, when kept connected, a `path` over the canvas for tracing. Adjust `x`, `y`, `width`, `height`, `opacity` or `visible` without resending it. The guide is not a layer, is never saved or exported, and closes with its tab. You can hide or remove it with the buttons at the bottom left of the canvas |
| **References** (only while shared) | |
| `reference_list` | The pictures in the References panel: ID, name, size and which one is selected |
| `reference_view` | One picture, shrunk to `maxSize` (default 1024), or a `crop` in the picture's own pixels at full size |
| `reference_color` | The colour at `x`, `y` of a picture, averaged over `radius` (up to 16) |
| `reference_place` | Bring a picture in `as` a new `layer`, into the drawing at `frame` (`cel`) or as the tracing `guide`, with optional `crop`, `fit`, `x`, `y` and `opacity`. A layer or drawing is one undo step and needs `expectedRevision` |
| **Colour** | |
| `color_state` | Foreground, background and recent colours, and your palettes |
| `color_set`, `color_pick` | Choose the current colours; read the colour at a point |
| `palette_create` | Save a named palette to Color Sets |
| **Paint** | |
| `brush_list` | The brushes in your library |
| `raster_read` | One raster `layerId` as a PNG with transparency, without its opacity or mask: the painted part on the canvas, or a `crop`, up to 4096×4096 |
| `raster_write` | Replace pixels at `x`, `y` on `layerId` with a base64 PNG in `data`, transparency included, or erase with `clear: {width, height}`. A colour layer keeps the values exactly; grey and monochrome layers convert them |
| `ink_extract` | Turn scanned line art on a raster layer into soft-edged ink on transparency. `method` (`adaptive` for uneven paper, or `global`), `threshold`, `window`, `bias`, `softness`, `despeckle` and `color`. Without `softness` the scan sets it: line cores come out solid and edges partial |
| `draw_strokes` | Up to 64 pressure strokes (4096 points in total, 1–256 px brush) on one layer or any cel, as one undo step. Points can be `[x,y]` or `[x,y,pressure]`, and a shape written once in `geometry` can be placed with `geometryId`, `dx`, `dy`. Strokes may run off the canvas. `mirror` draws their reflections too |
| `draw_path` | One smooth Bézier curve or outline, stroked or filled |
| `vector_draw` | Add editable lines or filled paths to a vector `layerId` or a `newLayer` with a name and optional `aboveLayerId`. Returns stroke IDs. |
| `vector_list` | Find strokes by `ids` or `area`. Returns bounds, style and point count. Use `points: true` for geometry and `offset` for the next page. |
| `vector_edit` | Reshape, move, scale, rotate, restyle, reorder or delete strokes by ID in one undo step. An unknown ID cancels the whole edit. |
| `svg_import` | Give SVG XML as `data` or a local `.svg` `path` with file access. Choose `layerId` or `newLayer` as for `vector_draw`. Supports `contain` (default), `cover` or `original` fit, and optional top-left `x`, `y`. Check `skipped` for omissions and simplifications. |
| `line_trace` | Turn a raster `layerId` or a shared `reference` into editable strokes on a `newLayer` or an existing vector `targetLayerId`. Lines keep their changing width, and black areas become filled shapes. `crop`, `detail` (0 to 1), `minLength`, `maxLineWidth` and `color`; `fit`, `x`, `y` place a reference. Use `vector_list` for the stroke IDs, then `vector_edit` to change single lines |
| `draw_shape` | Line, rectangle, rounded rectangle, ellipse, triangle, polygon, star or arrow, solid or dashed |
| `fill_area`, `fill_polygon` | Paint-bucket fill at a point, optionally bounded by just the line art layer; flat colour inside an outline |
| `gradient_fill` | Linear, radial, conical or diamond gradient |
| `retouch_stroke` | Smudge, blur, dodge, burn, saturate or desaturate along a stroke |
| `region_edit` | Fill, clear, clear outside, or move an area to a new layer |
| `layer_copy_region` | Copy a `region` of `layerId`, or all of it, into `targetLayerId`, moved by `dx`, `dy`. Works between any layers and cels, shown or not. `mode` `over` paints on top, `replace` takes the area exactly, transparency included. Between two vector layers it copies whole strokes |
| `layer_adjust` | Brightness, contrast, hue, saturation, colour balance, levels, posterize, threshold, gradient map, invert, blur, motion blur, sharpen, grain |
| **Layers** | |
| `layer_create`, `layer_select` | Add a raster layer or folder; make one active |
| `layer_update` | Rename, show or hide, opacity, blend mode, transparency lock, clip to the layer below |
| `layer_transform` | Move, scale, stretch, rotate or flip a layer, an area of it, or everything in a folder together |
| `layer_duplicate`, `layer_move`, `layer_merge_down` | Copy, reorder or put in a folder, merge |
| `layer_clear`, `layer_delete` | Erase a layer's paint; delete a layer or folder |
| `text_add` | A text layer for titles, labels and dialogue, horizontal or vertical, which you can edit |
| **Effects and shaping** | |
| `layer_style` | Outline, drop shadow and outer glow on a layer, editable afterwards |
| `layer_mask` | Add a mask, show or hide a rectangle, polygon or the layer's own paint, enable, disable or remove it |
| `layer_tone` | Screentone a layer, or make a tone layer over an area: lines per inch, angle, dot shape, density |
| `adjustment_layer` | Create or change a curves, levels, colour balance or gradient map layer, optionally clipped to the layer below |
| `layer_color` | Tint a layer, or show it in colour, grey or monochrome, without changing its pixels |
| `layer_rasterize`, `text_update` | Rasterize text or a vector layer, or edit a text layer’s words or style |
| `layer_merge` | Merge a folder into one layer, or copy everything visible into a new one. Refused when blending or adjustment layers in a pass-through folder change the layers below |
| `liquify_stroke` | Push, expand, pinch, twirl and reconstruct on a layer or a whole folder |
| `layer_warp` | Perspective or free distort by four corners, or puppet warp by pins |
| `comic_panels` | A frame folder with rectangular or polygonal panels, and cuts that split them with gutters |
| `fill_enclosed` | Colour every closed area inside an outline at once, or brush over missed gaps, on any cel. Lines on drawings not shown on that frame do not count |
| **Animation** | |
| `frame_select` | Move the playhead; the cel shown there becomes active. Drawing tools do not need it |
| `cel_create`, `cel_duplicate`, `cel_delete` | New blank cel at a frame, an independent copy placed after it, or remove a cel. `track` picks the animation track; without it, the main one |
| `cel_hold`, `cel_move` | Retiming: hold length and cel start frame, on one `track`. `cel_move` with `toTrack` moves a drawing to another track |
| `track_create`, `track_update`, `track_delete` | Add a track above the others, rename or hide one, or delete one with its drawings. The main track (`main`) cannot be deleted |
| `timeline_set_fps`, `timeline_set_length` | Playback rate and number of frames |
| `onion_skin_set` | Show faint copies of nearby cels in the editor |
| **Storyboard and review** | |
| `storyboard_create` | Up to 24 panels with shot, camera, action, dialogue, sound and length. In a drawing: a storyboard page with a border and notes per panel and a folder with an empty layer to draw on. In an animation: an animatic with one cel per panel, held for its length (480 frames at most) |
| `animation_preview` | A contact sheet of up to 24 moments, labelled with frame and hold, or one frame with the drawings before and after it on one `track` as red and blue ghosts |
| **Canvas** | |
| `canvas_resize` | Add or trim space around the artwork, scale it, or crop, up to 8192 px a side |
| `canvas_setup` | Paper colour or transparency, paper texture, and the on-screen grid |
| `ruler_set` | Perspective ruler (1–3 vanishing points) and symmetry ruler. Agent strokes do not follow them; the tool returns their geometry to draw by. A ruler you have locked is not changed |
| **3D reference** | |
| `scene3d_open`, `scene3d_state` | Put the posable mannequin or a primitive (cube, sphere, capsule, cylinder, pyramid) over the canvas, or close it; read the model, camera, lights and joints |
| `scene3d_set` | Pose the mannequin (presets, joints, hand and foot reach), move and turn the model, frame the camera (yaw, pitch, distance, field of view), light and shade it, and match the perspective ruler, as one step in the 3D history. Takes `expectedRevision`; a ruler change can be taken back with `agent_undo`, and a locked ruler is left alone |
| `scene3d_preview` | PNG of the 3D view without grid or handles, alone or over the drawing |
| `scene3d_to_layer` | Turn the view (or the 3D Studio render) into a raster layer, or into line art with up to 4 tone layers |
| `studio3d_state`, `studio3d_set` | The 3D Studio panel's light studies: built-in shapes and uploaded models, lights and lighting presets, material and camera |
| **Documents and files** | |
| `document_list`, `document_open` | Kept connected only: the open tabs, recent documents and projects in `Documents/Aniframe`; switch to or open one, also from Home. Other tabs and unsaved work stay |
| `document_save` | Kept connected only: a copy of the current document as a new `.ink` or layered `.psd` in `Documents/Aniframe` |
| `checkpoint_create`, `checkpoint_list`, `checkpoint_restore` | Kept connected only: save a named `.ink` restore point with drawings and timing in `Documents/Aniframe` (a taken name gets a number), list them, or open one by `name` as a new copy in its own tab. The point and your current tab stay as they are |
| `image_import` | A picture on a new layer (contain, cover or original size, position, opacity, below another layer). Supply base64 `data` within the 12 MiB request limit including JSON, or, when kept connected, a local `path` to a PNG, JPEG, WebP, BMP or GIF up to 32 MB. |
| `cel_import` | Put `data` or a local `path` directly into the drawing at `frame` without moving the playhead. Choose `mode` (`over` or `replace`), `fit`, `x` and `y`. All frames in the hold share the edit. |
| `image_export` | Kept connected only: the picture, one frame or one layer as PNG, JPEG or WebP, optionally transparent, shrunk or cropped |
| `animation_export`, `export_status` | Kept connected only: MP4, WebM (both need FFmpeg), GIF or a folder of numbered PNGs, also transparent or one per drawing. It renders the document as it was when the export started; you see its progress and can cancel it |
| **Many edits at once** | |
| `batch_edit` | Up to 40 edits that need no judgement in one call, all or nothing unless `atomic` is false. `geometry` is shared by its `draw_strokes` steps. A step can name the layer it makes (`"as": "line"`) for later steps (`"layerId": "$line"`) |
| `agent_undo` | Take back the agent's own latest change, or its latest batch as a whole |

`gradient_fill`, `layer_adjust`, `layer_transform` and `region_edit` can work on a `region`: a rectangle,
a polygon, the area a magic wand finds, or everything painted on the layer, optionally grown,
feathered or inverted. The area is never left selected in the editor.

After creation, document edits need `expectedRevision` from your last read or write, and a target where applicable.
Each write returns the new revision. Aniframe refuses a write, and never moves it to another layer or
document, when:

- the revision is stale (call `canvas_state` again),
- the artist is drawing, transforming or has a selection, a dialog is open, the animation is playing,
  or a live collaboration session is running (the error says what to ask of you),
- the layer is locked (or in a locked folder), hidden, a folder or other non-raster layer, or the
  Background paper (except its colour in `canvas_setup`),
- an agent's animation export is running.

Drawing tools take any cel by its layer ID and leave your playhead and active layer alone. Merging,
lifting a region to a new layer and the effect tools still need the cel to be shown.

The artist can undo agent edits with **Undo**, as far back as the undo history goes. A batch
of only paint steps is one step there; in other batches each edit is its own step. The history keeps 50 steps unless you raise it in **Settings**, so save
your project before a long agent session. `agent_undo` only works while the agent's own change
is the latest one, so an agent cannot roll back the artist's work. Saving a palette or choosing a
colour is not a document edit and is not in the undo history. Agent edits mark the document unsaved and are kept in crash
recovery, including a checkpoint when Aniframe loses focus.

## Example: from a reference picture to an animation

Attach a reference picture to your client and ask it to draw it in Aniframe. A good session looks like
this:

1. Use an existing animation with a one-frame first cel. `canvas_state` → note `width`, `height`, `revision`, and the cel at frame 0.
2. `canvas_preview` with `maxSize: 512` to see the blank canvas and its scale.
3. `layer_create` with `name: "Rough"` and `aboveLayerId: null`, or draw on the frame 0 cel. An agent
   that has the picture as a file can also put it on its own layer with `image_import`.
4. The client finds landmarks in the reference (head, shoulders, hips, feet), scales them into
   document pixels, and sends a rough silhouette through those points:

   ```json
   {
     "expectedRevision": "r1a2b3c4d",
     "layerId": "<layer id>",
     "strokes": [
       {
         "tool": "pencil",
         "color": "#2B2B2B",
         "size": 6,
         "points": [
           { "x": 410, "y": 120, "pressure": 0.3 },
           { "x": 452, "y": 180, "pressure": 0.8 },
           { "x": 440, "y": 300, "pressure": 1 },
           { "x": 430, "y": 420, "pressure": 0.4 }
         ]
       }
     ]
   }
   ```

5. The reply shows the strokes. Compare them with the reference and correct them before drawing more.
   Add colour with `fill_area` or wide strokes on a layer below the line art.
6. `cel_hold` with `frame: 0, duration: 2` to hold the pose, then `cel_duplicate` with `frame: 0` to
   copy it into frame 2 as an independent drawing.
7. Draw on the copy's layer ID to make the next key pose, and preview frames 0 and 2.

The client interprets the reference. Aniframe does not supply a vision model or promise a faithful
likeness; it gives the agent a canvas, eyes and the same tools as the artist.

## Limits

- Up to 32 animation tracks share the frame rate, length and playhead. Holds repeat a drawing; they are not tweening.
- `canvas_state` lists `animation.cels` with one track, and `animation.tracks`, each with its `cels`, with more.
- An animation has at most 480 frames. Aniframe 0.2.0 and older cannot open one longer than 240.
- A vector layer holds up to 5,000 strokes and 200,000 points. Stroke IDs are stable within a layer. Rasterize before using pixel tools.
- SVG imports are limited to 8 MB, with at most 128 KB and 2,000 rules of CSS. Paths and basic shapes become strokes. Gradients use a single colour. Text, images, filters, scripts and external references are omitted.
- Previews never show the grid or rulers.
- Rulers, the grid and symmetry are guides for the artist's hand. Undo does not cover the grid or
  symmetry, and perspective rulers stay where a canvas resize moved them.
- An animatic's notes, when drawn on the cels, are pixels, not editable text.
- `layer_merge` of a folder refuses one with panels, screentone, layer styles or hidden layers, which
  merging would drop. A masked area made with `layer_mask` cannot follow a magic wand selection.
- Two edits take two presses of **Undo**: a new mask limited to an area and a new tone layer.
  `agent_undo` takes each back at once.
- Agents cannot import 3D model files.
- Calls run one at a time. A call that times out in the server is not run later.
- An agent's export shows the animation as it was when it started. Animated PNG is only in the Export
  menu.
- Agents cannot close tabs, delete or rename files, write outside `Documents/Aniframe`, or open a
  document that is not in your recent list or that folder.
- Agents cannot lock or unlock layers, paint on the Background paper, use the clipboard, run code or
  reach the network through Aniframe.
