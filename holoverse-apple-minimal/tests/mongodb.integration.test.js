import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MongoClient } from 'mongodb';

const projectDir = fileURLToPath(new URL('..', import.meta.url));
const configuredUri = process.env.MONGODB_URI;

async function launchServer(extraEnv = {}) {
  const port = 32000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ['server.js'], { cwd: projectDir, env: { ...process.env, PORT: String(port), ...extraEnv }, stdio: 'inherit' });
  const baseUrl = `http://127.0.0.1:${port}`;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    child.kill();
    await Promise.race([once(child, 'exit').catch(() => {}), new Promise(resolve => setTimeout(resolve, 1500))]);
  }
  return { child, baseUrl, close };
}

async function waitForHealth(baseUrl, attempts = 35) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await fetch(`${baseUrl}/api/health`); }
    catch { await new Promise(resolve => setTimeout(resolve, 150)); }
  }
  throw new Error('Backend did not start');
}

test('MongoDB outage returns a safe service error', async t => {
  const app = await launchServer({ MONGODB_URI: 'mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=500', MONGODB_DB: 'holoverse_error_test' });
  t.after(app.close);
  const response = await waitForHealth(app.baseUrl);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Database operation failed. Please try again.' });
});

test('authenticated profile and leaderboard APIs return ranked best scores', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'holoverse-profile-'));
  const app = await launchServer({ MONGODB_URI: '', HOLOVERSE_DATA_FILE: path.join(directory, 'state.json'), ADMIN_USERNAME: 'holo-admin', ADMIN_PASSWORD: 'admin-password-test-456' });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const ready = await waitForHealth(app.baseUrl);
  assert.equal(ready.status, 200);
  const username = `profile${Date.now()}`;
  const register = await fetch(`${app.baseUrl}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: 'profile-test-password-123', displayName: 'Profile Test' }) });
  assert.equal(register.status, 201);
  const cookie = register.headers.get('set-cookie')?.match(/holo_session=([^;]+)/)?.[1];
  assert.ok(cookie);
  const headers = { 'Content-Type': 'application/json', Cookie: `holo_session=${cookie}` };
  const unauthenticated = await fetch(`${app.baseUrl}/api/leaderboard/fruit`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await fetch(`${app.baseUrl}/api/github-sync`, { method: 'POST' })).status, 401);
  const submit = payload => fetch(`${app.baseUrl}/api/me/scores`, { method: 'POST', headers, body: JSON.stringify(payload) });
  assert.equal((await submit({ gameId: 'fruit', score: 12, durationSeconds: 20 })).status, 201);
  assert.equal((await submit({ gameId: 'fruit', score: 28, durationSeconds: 25 })).status, 201);
  const leaderboard = await fetch(`${app.baseUrl}/api/leaderboard/fruit`, { headers }).then(response => response.json());
  assert.equal(leaderboard.leaderboard.length, 1);
  assert.equal(leaderboard.leaderboard[0].score, 28);
  assert.equal(leaderboard.leaderboard[0].rank, 1);
  const stats = await fetch(`${app.baseUrl}/api/me/stats`, { headers }).then(response => response.json());
  assert.equal(stats.gamesPlayed, 2);
  assert.equal(stats.bestScore, 28);
  const search = await fetch(`${app.baseUrl}/api/players/search?q=profile`, { headers }).then(response => response.json());
  assert.equal(search.players[0].rank, 1);
  assert.equal((await fetch(`${app.baseUrl}/api/admin/overview`, { headers })).status, 403);
  for (const route of ['/api/admin/auth/me', '/api/admin/overview', '/api/admin/players', '/api/admin/game-stats', '/api/admin/sessions']) {
    assert.equal((await fetch(`${app.baseUrl}${route}`, { headers })).status, 403, `player access to ${route} must be forbidden`);
  }
  assert.equal((await fetch(`${app.baseUrl}/api/admin/players/${username}/status`, { method: 'PATCH', headers, body: JSON.stringify({ status: 'disabled' }) })).status, 403);
  assert.equal((await fetch(`${app.baseUrl}/api/github-sync`, { method: 'POST', headers })).status, 403);
  const adminLogin = await fetch(`${app.baseUrl}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'holo-admin', password: 'admin-password-test-456' }) });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.headers.get('set-cookie')?.match(/holo_session=([^;]+)/)?.[1];
  const adminHeaders = { 'Content-Type': 'application/json', Cookie: `holo_session=${adminCookie}` };
  const overview = await fetch(`${app.baseUrl}/api/admin/overview`, { headers: adminHeaders }).then(response => response.json());
  assert.equal(overview.totalPlayers, 1);
  assert.equal(overview.totalSessions, 2);
  assert.equal(overview.mostPlayedGames[0].gameId, 'fruit');
  const players = await fetch(`${app.baseUrl}/api/admin/players?q=profile&status=active`, { headers: adminHeaders }).then(response => response.json());
  assert.equal(players.total, 1);
  assert.equal(players.players[0].gamesPlayed, 2);
  const gameStats = await fetch(`${app.baseUrl}/api/admin/game-stats?days=30`, { headers: adminHeaders }).then(response => response.json());
  assert.equal(gameStats.games[0].highestScore, 28);
  const retryPayload = { gameId: 'fruit', score: 7, durationSeconds: 13, clientRequestId: 'score-retry-test-0001' };
  const firstSave = await submit(retryPayload);
  assert.equal(firstSave.status, 201);
  const firstSession = await firstSave.json();
  const retrySave = await submit(retryPayload);
  assert.equal(retrySave.status, 200);
  assert.equal((await retrySave.json()).id, firstSession.id);
  assert.equal((await fetch(`${app.baseUrl}/api/me/stats`, { headers }).then(response => response.json())).gamesPlayed, 3);
  const gameRunResponse = await fetch(`${app.baseUrl}/api/game-runs`, { method: 'POST', headers, body: JSON.stringify({ gameId: 'fruit' }) });
  assert.equal(gameRunResponse.status, 201);
  const gameRun = await gameRunResponse.json();
  const verifiedSave = await submit({ gameId: 'fruit', score: 9, durationSeconds: 0, runId: gameRun.runId, clientRequestId: 'verified-run-test-0001' });
  assert.equal(verifiedSave.status, 201);
  assert.equal((await verifiedSave.json()).verifiedRun, true);
  assert.equal((await submit({ gameId: 'fruit', score: 9, durationSeconds: 0, runId: gameRun.runId, clientRequestId: 'verified-run-test-0002' })).status, 409);
  const managed = await fetch(`${app.baseUrl}/api/admin/players/${username}/status`, { method: 'PATCH', headers: adminHeaders, body: JSON.stringify({ status: 'disabled' }) });
  assert.equal(managed.status, 200);
  const disabledOverview = await fetch(`${app.baseUrl}/api/admin/overview`, { headers: adminHeaders }).then(response => response.json());
  assert.equal(disabledOverview.totalPlayers, 0);
  assert.equal(disabledOverview.topPlayers.length, 0);
  assert.equal((await fetch(`${app.baseUrl}/api/admin/sessions`, { headers: adminHeaders }).then(response => response.json())).sessions[0].verifiedRun, true);
  assert.equal((await fetch(`${app.baseUrl}/api/me/profile`, { headers })).status, 401);
});

test('Atlas persists accounts, sessions, scores, stats, and leaderboard indexes', { skip: !configuredUri }, async t => {
  const databaseName = `holoverse_test_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const app = await launchServer({ MONGODB_URI: configuredUri, MONGODB_DB: databaseName, ADMIN_USERNAME: 'atlas-admin', ADMIN_PASSWORD: 'atlas-admin-test-password-789' });
  const client = new MongoClient(configuredUri);
  t.after(async () => {
    await app.close();
    await client.connect();
    await client.db(databaseName).dropDatabase();
    await client.close();
  });

  const health = await waitForHealth(app.baseUrl);
  assert.equal(health.status, 200);
  const register = await fetch(`${app.baseUrl}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'atlas-test-player', password: 'a-safe-test-password-123', displayName: 'Atlas Test' }) });
  assert.equal(register.status, 201);
  const cookie = register.headers.get('set-cookie')?.match(/holo_session=([^;]+)/)?.[1];
  assert.ok(cookie, 'login cookie should be returned');
  const authHeaders = { 'Content-Type': 'application/json', Cookie: `holo_session=${cookie}` };

  const score = await fetch(`${app.baseUrl}/api/me/scores`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ gameId: 'fruit', score: 31, durationSeconds: 24 }) });
  assert.equal(score.status, 201);
  const history = await fetch(`${app.baseUrl}/api/me/history`, { headers: authHeaders }).then(response => response.json());
  assert.equal(history.total, 1);
  assert.equal(history.history[0].score, 31);
  const stats = await fetch(`${app.baseUrl}/api/me/stats`, { headers: authHeaders }).then(response => response.json());
  assert.equal(stats.gamesPlayed, 1);
  assert.equal(stats.bestScore, 31);
  assert.equal(stats.byGame.fruit.bestScore, 31);
  const leaderboard = await fetch(`${app.baseUrl}/api/leaderboard/fruit`, { headers: { Cookie: `holo_session=${cookie}` } }).then(response => response.json());
  assert.equal(leaderboard.leaderboard[0].score, 31);
  assert.equal(leaderboard.leaderboard[0].rank, 1);
  const search = await fetch(`${app.baseUrl}/api/players/search?q=atlas`, { headers: { Cookie: `holo_session=${cookie}` } }).then(response => response.json());
  assert.equal(search.players[0].rank, 1);
  const adminLogin = await fetch(`${app.baseUrl}/api/admin/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'atlas-admin', password: 'atlas-admin-test-password-789' }) });
  assert.equal(adminLogin.status, 200);
  const adminCookie = adminLogin.headers.get('set-cookie')?.match(/holo_session=([^;]+)/)?.[1];
  const admin = await fetch(`${app.baseUrl}/api/admin/overview`, { headers: { Cookie: `holo_session=${adminCookie}` } }).then(response => response.json());
  assert.deepEqual({ players: admin.players, sessions: admin.sessions, scores: admin.scores }, { players: 1, sessions: 1, scores: 1 });

  await client.connect();
  const db = client.db(databaseName);
  for (const name of ['users', 'gameScores', 'gameSessions', 'playerStats']) assert.equal(await db.collection(name).countDocuments(), 1, `${name} should contain one record`);
  const indexes = await db.collection('gameScores').listIndexes().toArray();
  assert.ok(indexes.some(index => index.name === 'scores_global_leaderboard'));
  assert.ok(indexes.some(index => index.name === 'scores_game_leaderboard'));
});
