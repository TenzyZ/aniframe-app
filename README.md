<p align="center">
  <img src="design/brand/icon.svg" alt="Aniframe Ribbon logo" width="128" height="128">
</p>

<h1 align="center">Aniframe</h1>

<p align="center">
  Free, open-source drawing and frame-by-frame animation for the desktop.<br>
  Draw offline with a pen or mouse. No account or AI assistant required.
</p>

<p align="center">
  <strong><a href="#install-on-windows">Install on Windows</a></strong> &middot;
  <a href="#connect-an-agent">MCP setup</a> &middot;
  <a href="#animate-a-blink">Animate a blink</a> &middot;
  <a href="#build-from-source">Build from source</a>
</p>

## Install on Windows

**Windows 10 or 11 (x64)** · **[Download the latest version](https://github.com/TenzyZ/aniframe-app/releases/latest)**

1. Under **Assets**, download `Aniframe_<version>_x64-setup.exe`.
2. Run it. No administrator rights are needed.
3. Open **Aniframe** from the Start menu.

The installer has no Windows code-signing certificate yet, so SmartScreen may warn that the publisher is unknown. Only run a setup from the page above; each release lists its SHA-256 so you can check the file.

**Updates:** when a new version is out, the home screen shows **Download update**. Aniframe installs it only if it carries our signature, and asks first if you have unsaved work. If you have 0.4.0 or older, install the new setup once by hand.

Setup may need internet to install WebView2. Drawing and animation work offline without Node.js or an AI client.

## Connect an agent

Agents draw through the Model Context Protocol (MCP). It is built into Aniframe: no account or separate server is needed. Set it up once and it stays connected, even after you close and reopen Aniframe.

1. Click the robot icon (**Agent access**) and turn on **Keep agents connected**.
2. Click **Copy for Claude Code** or **Copy for Codex** and paste the line in a terminal. For another desktop AI app, use **Copy MCP settings**.
3. Start a new chat and ask: **"Use Aniframe to call `canvas_state` without changing anything."** Check **Agent activity** in Aniframe.

While this is on, connected agents can see and draw in the tab you have open. To share just one document or one new canvas instead, use the one-time options in the same panel.

Try: *"Use only Aniframe tools to animate a bouncing red ball at 1920×1080. Make 60 frames at 30 FPS for two seconds. Draw the key poses first, then the in-betweens. Check the previews and leave the animation open for me."*

[All agent tools, troubleshooting and examples](docs/mcp.md) · [Privacy and preview sharing](PRIVACY.md)

## Animate a blink

Choose **New drawing** for a still image, or try **New animation** to draw a blink with just two cels. A cel is one drawing that stays on screen for one or more frames.

1. Draw a face with open eyes. Select its cel on the timeline and set **Frames** to `4`.
2. Open the arrow beside **Add Cel** and choose **Duplicate split halfway**. Each copy now lasts two frames.
3. Select the second cel. Turn on **Onion Skin** to see the first pose, then redraw the eyes closed.
4. Press `Alt+Space` to play or pause. To slow the blink down, drag the right edge of a cel to hold it longer.

Save your project as `.ink` to keep editing. In the timeline, choose **Export → MP4 Video** or **WebM Video**, select a size and frame rate, then **Export Video** to choose the file. Install FFmpeg on your PATH for frame-accurate encoding (libx264 for MP4, libvpx-vp9 for WebM). Without FFmpeg, available formats and recording timing depend on the system WebView.

For detailed fast motion, start at 1920×1080 and draw the poses at 30 or 60 FPS. A two-second clip needs 60 or 120 frames respectively. Exporting a 720p, 12 FPS project at a higher setting scales the artwork and repeats frames; it doesn't create new detail or in-betweens.

## Drawing and animation tools

- **Animate** frame by frame, with a timeline, onion skin, and export to GIF, APNG, WebM, MP4 or PNG images.
- **Draw** with 50 pressure-sensitive brushes, or import Clip Studio `.sut` brushes.
- **Edit** with layers, selections, transforms, liquify, rulers, vector layers and filters.
- **Open** `.ink`, `.psd`, `.psb`, `.clip` and common image files. **Save** as `.ink`, `.psd`, `.psb`, `.png`, `.jpg` or `.webp`.
- **Draw together** with other people on the same canvas.

## Build from source

On Windows or Linux, install [Node.js 22 or newer](https://nodejs.org/), [Rust](https://www.rust-lang.org/tools/install) and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/). On Windows, include Windows SDK 10.0.26100 or newer for the DirectX shader compiler.

From the repository root, install dependencies and start Aniframe:

```bash
npm ci
npm run tauri dev
```

To build a Windows installer instead, run `npm ci` and then:

```bash
npm run build:windows
```

Double-click the setup file in `target/release/bundle/nsis/`.

To run the tests, build the frontend first so the desktop app can embed it:

```bash
npm run build
npm test
cargo test --workspace
```

## Security

Please report a security problem privately: see [SECURITY.md](SECURITY.md).

## Licence

Aniframe is free software under the [GNU GPL v3.0](LICENSE). See [copyright and third-party notices](NOTICE.md).
