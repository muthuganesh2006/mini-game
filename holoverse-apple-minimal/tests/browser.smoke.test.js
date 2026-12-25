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
  // Keep the browser test in the same local port range as the API tests.
  for (let attempt = 0; attempt < 40; attempt++) {
    const port = 32000 + Math.floor(Math.random() * 18000);
    const server = net.createServer();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      return port;
    } catch (error) {
      await new Promise(resolve => server.close(() => resolve()));
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('Could not reserve an available local test port after 40 attempts');
}

function childDetails(child) {
  const state = child.spawnError ? `spawn error: ${child.spawnError.message}` : `exit code ${child.exitCode ?? 'running'}${child.signalCode ? `, signal ${child.signalCode}` : ''}`;
  const output = child.output?.trim();
  return `${state}${output ? `\nRecent process output:\n${output}` : '\nNo process output was captured.'}`;
}

async function waitForReady(url, child, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let lastFailure = 'no response yet';
  while (Date.now() < deadline) {
    if (child.spawnError || child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${label} exited before becoming ready at ${url}. ${childDetails(child)}`);
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(500) });
      if (response.ok) return response;
      const body = await response.text().catch(() => '');
      lastFailure = `HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}`;
    } catch (error) {
      lastFailure = `${error.cause?.code || error.name}: ${error.message}`;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(150, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(`${label} did not become ready at ${url} within ${timeoutMs}ms (last check: ${lastFailure}). ${childDetails(child)}`);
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
  const start = (command, args, env = {}, capture = true) => {
    const child = spawn(command, args, {
      cwd: projectDir,
      env: { ...process.env, ...env },
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
      windowsHide: true
    });
    child.output = '';
    child.spawnError = null;
    const collect = chunk => { child.output = `${child.output}${chunk}`.slice(-8000); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('error', error => { child.spawnError = error; });
    children.push(child);
    return child;
  };
  const waitForExit = (child, timeoutMs) => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => { clearTimeout(timer); resolve(true); });
  });
  const stop = async child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill(); } catch {}
    if (await waitForExit(child, 1200)) return;
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      await Promise.race([once(killer, 'exit').catch(() => {}), new Promise(resolve => setTimeout(resolve, 1500))]);
    } else if (child.pid) {
      try { process.kill(child.pid, 'SIGKILL'); } catch {}
    }
    await waitForExit(child, 2000);
  };
  t.after(async () => {
    devtools?.close();
    await Promise.all(children.map(stop));
    await rm(temporary, { recursive: true, force: true });
  });

  const api = start(process.execPath, ['server.js'], { PORT: String(apiPort), MONGODB_URI: '', HOLOVERSE_DATA_FILE: path.join(temporary, 'data.json'), CORS_ORIGINS: webBase, ADMIN_USERNAME: 'browser-admin', ADMIN_PASSWORD: 'browser-test-password-123' });
  await waitForReady(`${apiBase}/api/health`, api, 'HOLOVERSE API');
  const web = start(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], { HOLOVERSE_API_TARGET: apiBase });
  await waitForReady(webBase, web, 'Vite frontend');

  const profileDir = path.join(temporary, 'chrome-profile');
  chrome = start(browser, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank'], {}, false);
  let debuggingPort;
  for (let i = 0; i < 60 && !debuggingPort; i++) {
    try { debuggingPort = Number((await readFile(path.join(profileDir, 'DevToolsActivePort'), 'utf8')).split(/\s+/)[0]); } catch {}
    if (!debuggingPort) await new Promise(resolve => setTimeout(resolve, 150));
  }
  assert.ok(debuggingPort, `Chrome DevTools endpoint should start. ${childDetails(chrome)}`);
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
