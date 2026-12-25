// Writes latest.json (what installed copies of Aniframe read to find an update), the installer's
// SHA-256 and the release notes into the folder that holds the signed installer.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dir, repo] = process.argv.slice(2);
const { version } = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
const installer = `Aniframe_${version}_x64-setup.exe`;

const changelog = readFileSync('CHANGELOG.md', 'utf8').replace(/\r\n/g, '\n');
const entry = changelog.split(/^## /m).find((part) => part.split('\n')[0].trim() === `v${version}`);
if (!entry) throw new Error(`CHANGELOG.md has no entry for v${version}`);
const notes = entry.split('\n').slice(1).join('\n').trim();

const signature = readFileSync(join(dir, `${installer}.sig`), 'utf8').trim();
const sha256 = createHash('sha256').update(readFileSync(join(dir, installer))).digest('hex');

const latest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': {
      signature,
      url: `https://github.com/${repo}/releases/download/v${version}/${installer}`,
    },
  },
};
writeFileSync(join(dir, 'latest.json'), JSON.stringify(latest, null, 2));
writeFileSync(join(dir, `${installer}.sha256`), `${sha256}  ${installer}\n`);
writeFileSync(
  join(dir, 'notes.md'),
  `**Windows 10 or 11 (x64):** download \`${installer}\` below and run it. Already have Aniframe? ` +
    `Use **Download update** on the home screen.\n\n${notes}\n\n` +
    `The installer has no Windows code-signing certificate yet, so SmartScreen may warn about it. ` +
    `SHA-256: \`${sha256}\`\n`
);
