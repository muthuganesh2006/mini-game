import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectDir = fileURLToPath(new URL('..', import.meta.url));

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitFor(url, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try { const response = await fetch(url); if (response.ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function chromePath() {
  if (process.env.HOLOVERSE_CHROME_PATH) return process.env.HOLOVERSE_CHROME_PATH;
  const candidates = process.platform === 'win32'
    ? [path.join(process.env.PROGRAMFILES || 'C:/Program Files', 'Google/Chrome/Application/chrome.exe'), path.join(process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe')]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const candidate of candidates) { try { await access(candidate); return candidate; } catch {} }
  return null;
}

test('browser smoke: account flow, game navigation, admin, and responsive layout', async t => {
  const browser = await chromePath();
  if (!browser) return t.skip('Set HOLOVERSE_CHROME_PATH or install Chrome/Chromium to run browser tests');

  const temporary = await mkdtemp(path.join(os.tmpdir(), 'holoverse-browser-'));
  const apiPort = await freePort();
  const webPort = await freePort();
  const apiBase = `http://127.0.0.1:${apiPort}`;
  const webBase = `http://127.0.0.1:${webPort}`;
  const children = [];
  let chrome;
  let devtools;
  const start = (command, args, env = {}) => {
    const child = spawn(command, args, { cwd: projectDir, env: { ...process.env, ...env }, stdio: 'inherit' });
    children.push(child);
    return child;
  };
  const stop = async child => {
    if (!child || child.exitCode !== null) return;
    child.kill();
    await Promise.race([once(child, 'exit').catch(() => {}), new Promise(resolve => setTimeout(resolve, 1500))]);
  };
  t.after(async () => {
    devtools?.close();
    await Promise.all(children.map(stop));
    await rm(temporary, { recursive: true, force: true });
  });

  start(process.execPath, ['server.js'], { PORT: String(apiPort), MONGODB_URI: '', HOLOVERSE_DATA_FILE: path.join(temporary, 'data.json'), CORS_ORIGINS: webBase, ADMIN_USERNAME: 'browser-admin', ADMIN_PASSWORD: 'browser-test-password-123' });
  start(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], { HOLOVERSE_API_TARGET: apiBase });
  await waitFor(`${apiBase}/api/health`);
  await waitFor(webBase);

  const profileDir = path.join(temporary, 'chrome-profile');
  chrome = spawn(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'], { stdio: 'ignore' });
  children.push(chrome);
  let debuggingPort;
  for (let i = 0; i < 60 && !debuggingPort; i++) {
    try { debuggingPort = Number((await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8')).split(/\s+/)[0]); } catch {}
    if (!debuggingPort) await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.ok(debuggingPort, 'Chrome DevTools endpoint should start');
  const targets = await fetch(`http://127.0.0.1:${debuggingPort}/json/list`).then(response => response.json());
  const page = targets.find(item => item.type === 'page');
  assert.ok(page?.webSocketDebuggerUrl, 'Chrome should expose a page target');
  devtools = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { devtools.addEventListener('open', resolve, { once: true }); devtools.addEventListener('error', reject, { once: true }); });
  let commandId = 0;
  const pending = new Map();
  devtools.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) { const { resolve, reject } = pending.get(message.id); pending.delete(message.id); message.error ? reject(new Error(message.error.message)) : resolve(message.result); }
  });
  const command = (method, params = {}) => new Promise((resolve, reject) => { const id = ++commandId; pending.set(id, { resolve, reject }); devtools.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => {
    const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Browser expression failed');
    return result.result.value;
  };
  await command('Page.enable');
  await command('Runtime.enable');
  await command('Page.navigate', { url: webBase });
  for (let i = 0; i < 80; i++) {
    if (await evaluate("document.querySelectorAll('.game-card').length").catch(() => 0) === 10) break;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  assert.equal(await evaluate("document.querySelectorAll('.game-card').length"), 10, 'all ten game cards should render');

  await evaluate("document.querySelector('#open-profile').click()");
  assert.equal(await evaluate("!document.querySelector('#profile-modal').classList.contains('hidden')"), true);
  await evaluate("document.querySelector('#show-register').click()");
  assert.equal(await evaluate("!document.querySelector('#register-form').classList.contains('hidden')"), true);
  await evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  assert.equal(await evaluate("document.activeElement.id"), 'open-profile', 'closing the profile should restore focus');

  await evaluate("document.querySelector('.game-card').click()");
  assert.equal(await evaluate("!document.querySelector('#game-modal').classList.contains('hidden')"), true);
  await evaluate("document.querySelector('#close-game').click()");
  assert.equal(await evaluate("document.querySelector('#game-modal').classList.contains('hidden')"), true);

  const username = `browser${Date.now()}`;
  await evaluate(`(() => { document.querySelector('#open-profile').click(); document.querySelector('#show-register').click(); const form=document.querySelector('#register-form'); form.username.value=${JSON.stringify(username)}; form.password.value='browser-test-password-123'; form.displayName.value='Browser Test'; form.requestSubmit(); })()`);
  for (let i = 0; i < 80; i++) {
    if (await evaluate("document.querySelector('#open-profile').textContent").then(value => value.includes('Browser Test')).catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  assert.match(await evaluate("document.querySelector('#open-profile').textContent"), /Browser Test/, `registration should complete against the local backend (${await evaluate("document.querySelector('#register-status').textContent")})`);
  await evaluate("document.querySelector('#logout-button').click()");
  for (let i = 0; i < 80; i++) {
    if (await evaluate("document.querySelector('#open-profile').textContent").then(value => value.includes('Sign in')).catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  await evaluate("document.querySelector('#open-profile').click(); document.querySelector('#show-login').click()");
  await evaluate(`(() => { document.querySelector('#login-username').value=${JSON.stringify(username)}; document.querySelector('#login-password').value='browser-test-password-123'; document.querySelector('#login-form button[type=submit]').click(); })()`);
  for (let i = 0; i < 80; i++) {
    if (await evaluate("document.querySelector('#open-profile').textContent").then(value => value.includes('Browser Test')).catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  assert.match(await evaluate("document.querySelector('#open-profile').textContent"), /Browser Test/, 'player login should restore the registered account');

  await command('Page.navigate', { url: `${webBase}/admin.html` });
  for (let i = 0; i < 80; i++) {
    if (await evaluate("Boolean(document.querySelector('#admin-login-form'))").catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  await new Promise(resolve => setTimeout(resolve, 500));
  const adminApiLogin = await evaluate("fetch('/api/admin/auth/login',{method:'POST',credentials:'include',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'browser-admin',password:'browser-test-password-123'})}).then(async response=>({status:response.status,body:await response.json()}))");
  assert.equal(adminApiLogin.status, 200, `isolated admin login should succeed (${adminApiLogin.body.error || ''})`);
  await command('Page.navigate', { url: `${webBase}/admin.html` });
  for (let i = 0; i < 80; i++) {
    if (await evaluate("!document.querySelector('#admin-dashboard').classList.contains('hidden')").catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  assert.equal(await evaluate("!document.querySelector('#admin-dashboard').classList.contains('hidden')"), true, `admin login should open the dashboard (${await evaluate("document.querySelector('#admin-login-status').textContent || document.querySelector('#dashboard-status').textContent")})`);
  await command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  assert.equal(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'), true, 'admin dashboard should fit a mobile viewport');
});
