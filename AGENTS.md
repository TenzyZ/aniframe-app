# Aniframe

Aniframe is a free, open-source desktop app for drawing and frame-by-frame animation, where people draw by hand and AI agents draw on the same canvas through MCP.

It is built on [Ink Studio](https://github.com/praisesora/inkstudio): React and TypeScript for the interface, Tauri for the desktop shell, and a Rust/wgpu drawing engine.

## Commands

- Run the app: `npm run tauri dev`
- Typecheck and build the interface: `npm run build`
- Test: `npm test` and `cargo test --workspace`

## On every task

- Manual drawing must work fully with no agent connected.
- Keep Ink Studio's copyright and GPL-3.0 notices in `NOTICE.md`, About and the installer details. The GPL requires them. The README and splash screen don't need the credit.
- Interface text is translated. Add new strings to the Spanish and Japanese dictionaries too.
- Pass `-R TenzyZ/aniframe-app` to `gh`.
- This repository is public. Never commit keys, personal files or local paths.

## Read when relevant

- Planning or changing a feature: [PROJECT.md](PROJECT.md)
- Making a release: [Windows installer and releases](docs/windows-installer.md)
- Timeline, strokes, onion skin or agent drawing: [how existing tools work](docs/research/how-existing-tools-work.md)
