# Privacy Policy

Aniframe is designed to work locally on your device. **Aniframe does not collect, store, or transmit personal data, usage analytics, telemetry, or artwork contents to its developers or any third-party analytics service.**

## Local Data

All data created or managed by Aniframe stays on your computer, including:

- Native project files (`.ink`) and exported artwork
- Application settings, custom shortcuts, brush presets, and workspace layouts
- Temporary LZ4-compressed scratch disk files and write-ahead log (WAL) crash recovery data

If you have allowed Aniframe to read the clipboard (Windows asks the first time you paste a picture),
it also looks there for a drawing-session invite when you return to its window. What it reads stays
on your computer.

Your Documents folder may be a synced one (OneDrive, iCloud), so copies and exports saved to
`Documents/Aniframe` are then uploaded by that service.

No user account or registration is required to use Aniframe.

## Network Access

Drawing works offline. Aniframe only makes network connections in the following cases:

| Feature | Destination | Purpose | When It Runs |
| --- | --- | --- | --- |
| **Update check** | `github.com/TenzyZ/aniframe-app/releases` | Asks GitHub for the newest version number and release notes. Nothing about you or your drawings is sent; GitHub sees your IP address, as with any download. | Once each time Aniframe starts, and when you choose Check for Updates. Turn the automatic check off in Settings |
| **Update download** | `github.com/TenzyZ/aniframe-app/releases` | Downloads the new version and installs it only if its signature is ours | Only when you choose to download the update |
| **LAN Collaboration** | Local network (`localhost` / LAN IP) | Hosts or joins a local WebSocket drawing session directly between peers | Only when explicitly started by the user |
| **P2P room: finding each other** | `broker.emqx.io`, `broker.hivemq.com`, `test.mosquitto.org`, or your own signaling server | Passes the short messages that let two computers connect. They are encrypted with a key made from the join code, so the relay can't read them. It sees your IP address and when messages are sent. No drawing goes through it | Only when you host or join a P2P room |
| **P2P room: connection** | `stun.l.google.com`, `stun1.l.google.com`, `stun.cloudflare.com`, or your own TURN server | Tells your computer its public address, then drawings go directly and encrypted to the other people in the room, who can see your IP address. A TURN server you set up passes them on | Only when you host or join a P2P room |
| **Public Collaboration Tunnel** | `trycloudflare.com` (Cloudflare) | Exposes your local collaboration session via a temporary invite link for remote peers | Only when explicitly enabled by the user |
| **Cloudflare Tunnel Binary Download** | `github.com/cloudflare/cloudflared` | Downloads an official, SHA-256-verified `cloudflared` binary if it is not already installed | Only when explicitly confirmed by the user |
| **Agent access (MCP)** | This computer only (`127.0.0.1`) | Lets AI apps on your computer read the layers and previews of a canvas and draw on it. With **Keep agents connected** that is whichever tab you have open; otherwise it is one new canvas or one document you share. They can also read and set your current colors, read your palettes and brush names, and save palettes. With **Keep agents connected** they can also see the names of your recent documents, open them and projects in `Documents/Aniframe`, write copies and exports into that folder, and read picture files (PNG, JPEG, WebP, BMP, GIF) on this computer by path to place them on a layer. They never overwrite or delete a file. The pictures in your **References** panel are reached only while you also turn on **Share References with agents**, with either kind of access; an agent that looks at one sends it to its AI provider. Aniframe sends nothing off your computer, but nearly every agent action now returns a small picture of the canvas to the client, which may send it to its AI provider. | Off until you turn it on. **Keep agents connected** stays on, also after a restart, until you turn it off. One-time access ends when you stop it, switch tabs, close the document or quit |

### Third-Party Services

- **GitHub**: Checking for updates or downloading releases and `cloudflared` involves standard HTTP requests to GitHub, subject to the [GitHub Privacy Statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).
- **AI providers**: Aniframe does not contact any AI service. If you connect an MCP client, that client decides where your previews go. With **Keep agents connected**, the setup you copy holds no token; Aniframe keeps a token that is new on every start in its private data folder while it runs. With one-time access, the token stays in memory and changes every time, but copying the setup puts it on your clipboard and your client may save it. Keep those settings private and remove expired entries. Your References pictures go to that provider only while **Share References with agents** is on, which is off until you turn it on.
- **Cloudflare**: If you opt in to public collaboration links, encrypted session traffic is routed through Cloudflare Quick Tunnels (`trycloudflare.com`), subject to the [Cloudflare Privacy Policy](https://www.cloudflare.com/privacypolicy/). Aniframe does not operate any relay servers and never receives your session traffic or drawings.

## Data Sharing & Tracking

- No telemetry or usage tracking
- No advertising or third-party trackers
- No automatic crash-report uploads
- No background data collection

## Changes & Contact

Because Aniframe is open-source software under the [GNU General Public License v3.0](./LICENSE), all network behavior can be audited directly in the [source repository](https://github.com/TenzyZ/aniframe-app).

If you have questions or privacy concerns, please open an issue on [GitHub Issues](https://github.com/TenzyZ/aniframe-app/issues).
