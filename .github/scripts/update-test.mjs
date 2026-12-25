// Runs in update-test.yml on a clean Windows machine. Not for a PC with Aniframe installed: it
// replaces that copy and then uninstalls it.
import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

if (!process.env.GITHUB_ACTIONS) throw new Error('This test replaces the installed Aniframe. Run it in GitHub Actions.');

const [release, oldSetup] = process.argv.slice(2);
const home = join(process.env.LOCALAPPDATA, 'Aniframe');
const exe = join(home, 'aniframe.exe');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8' }).trim();
const installedVersion = () => (existsSync(exe) ? powershell(`(Get-Item '${exe}').VersionInfo.ProductVersion`) : '');
const running = () => powershell('@(Get-Process aniframe -ErrorAction SilentlyContinue).Count') !== '0';

async function until(what, seconds, check) {
  for (let i = 0; i < seconds; i++) {
    const value = await check();
    if (value) return value;
    await sleep(1000);
  }
  throw new Error(`Gave up after ${seconds} s: ${what}`);
}

// latest.json as released, except that the setup comes from this machine: a draft can't be downloaded.
const latest = JSON.parse(readFileSync(join(release, 'latest.json'), 'utf8'));
const setup = decodeURIComponent(latest.platforms['windows-x86_64'].url.split('/').pop());
latest.platforms['windows-x86_64'].url = `http://127.0.0.1:8123/${setup}`;
let tampered = true;
createServer((request, response) => {
  console.log('request', request.url);
  if (request.url === '/latest.json') response.end(JSON.stringify(latest));
  else if (request.url !== `/${setup}`) response.writeHead(404).end();
  else if (tampered) response.end(Buffer.concat([readFileSync(join(release, setup)), Buffer.from('x')]));
  else createReadStream(join(release, setup)).pipe(response);
}).listen(8123, '127.0.0.1');

execFileSync(oldSetup, ['/S']);
await until('the old version is installed', 60, () => installedVersion().startsWith('0.0.1'));
for (const file of ['dxcompiler.dll', 'dxil.dll', 'LICENSE', 'NOTICE.md', 'docs/mcp.md', 'licenses/ZenKakuGothicNew-OFL.txt']) {
  if (!existsSync(join(home, file))) throw new Error(`${file} is missing from the install folder`);
}

spawn(exe, { detached: true, stdio: 'ignore' }).unref();
mkdirSync('update-test', { recursive: true });

let seen = '';
const page = await until('the app window', 90, async () => {
  const pages = await fetch('http://127.0.0.1:9333/json').then((r) => r.json()).catch((e) => String(e.cause ?? e));
  seen = JSON.stringify(pages);
  return Array.isArray(pages) && pages.find((p) => p.url.startsWith('http://tauri.localhost') && !p.url.includes('splash'));
}).catch((error) => {
  console.log('Last seen on the debugging port:', seen);
  throw error;
});
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => Object.assign(socket, { onopen: resolve, onerror: reject }));
let id = 0;
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const mine = ++id;
    const listen = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== mine) return;
      socket.removeEventListener('message', listen);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    };
    socket.addEventListener('message', listen);
    socket.send(JSON.stringify({ id: mine, method, params }));
  });
const evaluate = async (expression) =>
  (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
const screenshot = async (name) => {
  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join('update-test', `${name}.png`), Buffer.from(data, 'base64'));
};
const bar = () => evaluate(`document.querySelector('[data-testid="welcome-update-bar"]')?.innerText ?? ''`);
const press = () => evaluate(`document.querySelector('[data-testid="welcome-update-btn"]').click()`);

try {
  await until('the update button', 90, async () => (await bar()).includes(latest.version));
  await screenshot('1-update-offered');
  console.log('Offered:', await bar());

  // First a setup that was changed after signing: it must be refused.
  await press();
  const refusal = await until('the changed setup is refused', 90, async () => {
    const text = await bar();
    return /signature|failed/i.test(text) && text;
  });
  await screenshot('2-changed-setup-refused');
  console.log('Refused:', refusal);
  if (!installedVersion().startsWith('0.0.1')) throw new Error('The changed setup was installed');

  tampered = false;
  await press();
} catch (error) {
  await screenshot('failure').catch(() => {});
  throw error;
}

await until(`version ${latest.version} is installed`, 180, () => installedVersion().startsWith(latest.version));
await until('Aniframe starts again', 60, running);
console.log('Installed and running:', installedVersion());

powershell('Stop-Process -Name aniframe -Force');
await sleep(2000);
execFileSync(join(home, 'uninstall.exe'), ['/S']);
await until('uninstall removes the app', 60, () => !existsSync(exe));
console.log('Uninstalled');
process.exit(0);
