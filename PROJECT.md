# Aniframe project

## Goal

Make software where people can draw and animate by hand, with AI agents, or both together on the same frames.

Agents should be easy to connect through MCP. The person stays in charge: they guide the agent, correct it, and can undo anything it draws.

## Decided

- The name is Aniframe.
- It is built on Ink Studio's code, as our own separate version.
- It supports manual drawing and AI agents equally.
- Agents connect through the desktop app's local [MCP server](docs/mcp.md). Access is off by default. The artist can keep agents connected, which follows the open tab and survives restarts, or allow one document or one new canvas once. Kept connected, agents can also open recent projects and save copies and exports to `Documents/Aniframe`; they never overwrite or delete a file.
- It is free to download, and open source on GitHub.
- The licence is GPL-3.0, because Ink Studio's is.

## What Ink Studio gives us

Brushes, layers, selections, colour tools, PSD files, `.clip` import, a timeline with onion skin, video and GIF export, and live drawing with other people.

## What we need to add

- Ways to guide an agent on the canvas.

## Look

Ribbon is the Aniframe logo and desktop icon. Inky is the pencil-holding cat on the home screen, not a second app icon. Keep both off the artwork and exports. The look comes from paper animation: mid-grey panels so art colors stay true, and colored correction paper for drawings and notes. Yellow is the main accent. When there are several tracks, each gets its own paper color, so it is clear who drew what.

The sources are `design/brand/icon.svg` (Ribbon) and `design/brand/inky.svg` (Inky). After changing Ribbon, export `design/brand/icon.png` at 1024 px and run `npx tauri icon design/brand/icon.png`. Copy `src-tauri/icons/128x128@2x.png` to `public/app-icon.png` and `src-tauri/icons/icon.ico` to `public/favicon.ico`.

## Proposed design

Not decided yet. Change these freely.

- **One set of commands.** People and agents use the same drawing commands and share one undo history. Every stroke records who drew it.
- **Strokes stay editable.** Save each stroke as data (points, pressure, brush, name) as well as pixels, so "redo only the left arm" is possible.
- **Drawings and timing are separate.** Changing the timing never changes a drawing, and one drawing can appear on many frames.
- **Agents can see.** They can ask for a frame with a coordinate grid, the frames around it, or an overview of the whole clip.
- **People can guide.** Sketch over a frame, pin a note, lock a layer, or accept and reject an agent's strokes.
- **Local by default.** The MCP server accepts connections only from the same computer, and only after the user turns it on.

## Proposed order of work

1. **Our own base.** Done in 0.5.0: updates are signed with our own key.
2. **First agent drawing.** An agent can look at the canvas, draw a stroke that appears live, and undo it.
3. **Agent animation.** An agent can add frames, set timing, use onion skin, and review the clip.
4. **Guidance tools.** Notes, sketch-over, locked layers, and accept or reject.
5. **Several tracks and in-betweens.** Tracks are done in 0.3.0.
6. **First public release on GitHub.** 0.5.0, for Windows.

## Open questions

- What is the first clip we want to make with it?
- Which parts does the person draw, and which does the agent draw?
- Should project files keep Ink Studio's `.ink` ending, or get our own?

## Rules for using other projects

- **Ink Studio:** keep its copyright and licence notices, credit it, and state that our version is modified.
- **Clip Studio Paint:** use only its public manual and community file-format notes. Its licence forbids reverse engineering the program. Don't use its name, logo, icons, or bundled brushes as ours.
- **Other code:** check that its licence works with GPL-3.0 before copying it.

## Words we use

| Word | Meaning |
|---|---|
| Frame | One moment on the timeline |
| Cel | One drawing, shown for one or more frames |
| Track | A row of cels on the timeline, such as a character or background |
| Onion skin | Faint copies of nearby cels, shown while drawing |
| In-between | A drawing that fills the motion between two key poses |
| Stroke | One continuous line, from pen down to pen up |
| Agent | An AI assistant connected through MCP |
