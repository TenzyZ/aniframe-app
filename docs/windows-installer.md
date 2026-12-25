# Windows installer and releases

For a regular install see [Install on Windows](../README.md#install-on-windows). To connect
a local AI client after installing, see [MCP setup](mcp.md).

## Release a new version

Installed copies of Aniframe read `latest.json` from the newest published release. Publishing a
release is what makes **Download update** appear on their home screen.

1. Set the new version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`. Run `npm install` and `cargo check -p aniframe` so both lock files follow.
2. Add a `## v<version>` entry at the top of `CHANGELOG.md`. People see this text in the update window.
3. Merge to `main` and wait for **CI** to pass.
4. Tag that commit and push the tag:

   ```bash
   git tag v<version>
   git push origin v<version>
   ```

5. The **Release** workflow builds the setup, signs it and makes a **draft** release. Nobody is offered it yet.
6. Run **Actions > Update test** with the ID of that Release run. On a clean Windows machine it installs an older build, presses **Download update** and checks that the new version is installed.
7. Go through the checks below, then open the draft on GitHub and choose **Publish release**.

To take back a bad release, publish a fixed one with a higher version. Aniframe never installs a lower version.

### The signing key

Aniframe installs an update only if it was signed with our private key. The matching public key is in
`src-tauri/tauri.conf.json`. The private key and its password are the repository secrets
`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, which can't be read back from GitHub.

Keep a copy of both somewhere safe outside GitHub. If they are lost, installed copies can't update
themselves any more and everyone has to install a new setup by hand. If they leak, someone else can sign
an update, so replace the key at once.

## Build a setup on your own PC

With the [build prerequisites](../README.md#build-from-source), run in PowerShell from the repository root:

```powershell
npm ci
npm run build:windows
```

The setup is written to `target/release/bundle/nsis/Aniframe_<version>_x64-setup.exe`. It works like a
release but carries no update signature, so it can't be offered as an update.

## What it is

A per-user NSIS setup for Windows x64. It installs without administrator rights, adds a Start menu shortcut with the Ribbon icon, and shows the GPL-3.0 licence during setup. The DirectX shader compiler (`dxcompiler.dll`, `dxil.dll`) is copied next to `Aniframe.exe`. An offline copy of the MCP guide is in `docs/mcp.md` inside the install folder.

Current limits:

- **No Windows code-signing certificate.** Windows SmartScreen and some antivirus tools may warn about it. Don't tell people to turn these off. A certificate is the fix. The update signature above is separate and doesn't remove this warning.
- **WebView2.** Windows 11 includes it. On Windows 10 without it, setup downloads it, so that first install needs internet.

## Check a setup before sharing it

Use a clean Windows 10 or 11 x64 virtual machine with no developer tools. Take a snapshot first so you can repeat the test.

**Install**

- [ ] Copy the setup into the VM and double-click it. No administrator prompt appears.
- [ ] Setup shows the Ribbon icon and the GPL-3.0 licence, and finishes.
- [ ] Aniframe appears in the Start menu with the Ribbon icon.

**Launch and draw** (disconnect the VM's network for these steps, unless WebView2 had to be downloaded)

- [ ] Aniframe opens to the home screen with Inky.
- [ ] **New drawing**: draw strokes, undo and redo, and save as `.ink`.
- [ ] Close Aniframe and double-click the `.ink` file. It opens in Aniframe.
- [ ] **New animation**: follow the four-frame hold in the README. Playback and onion skin work.
- [ ] Export a GIF and open it.
- [ ] With FFmpeg on PATH, export a 60-frame, 30 FPS timeline as 1080p MP4 at 60 FPS. Verify it contains 120 frames and lasts two seconds.
- [ ] Agent access is off on startup. Check that `docs/mcp.md` is installed. Allow one new canvas and connect a local HTTP client. Verify `canvas_state` reports `needsCanvas` without exposing existing artwork, then stop access and confirm that the old connection no longer works.
- [ ] Turn on **Keep agents connected** and add the copied setup to a local AI app. `canvas_state` works; after closing Aniframe it answers that Aniframe is closed, and after reopening it works again without touching the AI app.
- [ ] **About** shows the Ink Studio copyright and the GPL-3.0 licence. The install folder contains `NOTICE.md` and the Zen Kaku Gothic New font licence (`ZenKakuGothicNew-OFL.txt`).
- [ ] **Settings** and **About** can check for updates.

**Uninstall**

- [ ] Settings › Apps › Installed apps › Aniframe › Uninstall finishes with no administrator prompt.
- [ ] The Start menu shortcut and the install folder (`%LOCALAPPDATA%\Aniframe`) are gone.
- [ ] Saved `.ink` files are still there. Note whether app settings remain, and say so in the release notes.
