import http from 'node:http';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(root, 'data');
const dataFile = path.join(dataDir, 'game-data.json');
const port = Number(process.env.PORT || 3001);

await mkdir(dataDir, { recursive: true });

async function readData() {
  try {
    return JSON.parse(await readFile(dataFile, 'utf8'));
  } catch {
    return { profiles: {}, sessions: [] };
  }
}

async function writeData(data) {
  const temporary = `${dataFile}.tmp`;
  await writeFile(temporary, JSON.stringify(data, null, 2));
  await rename(temporary, dataFile);
}

function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS'
  });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (!body) return {};
  const parsed = JSON.parse(body);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed;
}

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase().slice(0, 32);
}

async function syncToGitHub(data) {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository) {
    return { synced: false, reason: 'Set GITHUB_TOKEN and GITHUB_REPOSITORY to enable GitHub sync' };
  }

  const branch = process.env.GITHUB_BRANCH || 'main';
  const file = process.env.GITHUB_DATA_FILE || 'data/leaderboard.json';
  const apiRoot = `https://api.github.com/repos/${repository}/contents/${file}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'holoverse-backend'
  };

  let sha;
  const existing = await fetch(`${apiRoot}?ref=${encodeURIComponent(branch)}`, { headers });
  if (existing.ok) sha = (await existing.json()).sha;
  else if (existing.status !== 404) throw new Error(`GitHub read failed: ${existing.status}`);

  const leaderboard = {};
  for (const session of data.sessions) {
    const key = session.gameId;
    if (!key) continue;
    leaderboard[key] ||= [];
    leaderboard[key].push({
      username: session.username,
      score: session.score,
      durationSeconds: session.durationSeconds,
      completedAt: session.completedAt
    });
  }
  for (const entries of Object.values(leaderboard)) {
    entries.sort((a, b) => b.score - a.score);
  }

  const content = Buffer.from(JSON.stringify({ leaderboard }, null, 2)).toString('base64');
  const response = await fetch(apiRoot, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: 'Update HOLOVERSE leaderboard',
      content,
      branch,
      ...(sha ? { sha } : {})
    })
  });
  if (!response.ok) throw new Error(`GitHub write failed: ${response.status}`);
  return { synced: true, repository, file, branch };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') return send(res, 204, {});

  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(res, 200, { ok: true, service: 'holoverse-backend' });
    }

    if (req.method === 'POST' && url.pathname === '/api/profiles') {
      const body = await readJson(req);
      const username = normalizeUsername(body.username);
      if (!username) return send(res, 400, { error: 'username is required' });
      const data = await readData();
      const existing = data.profiles[username] || { username, createdAt: new Date().toISOString() };
      const displayName = String(body.displayName || existing.displayName || username).trim().slice(0, 32);
      const accentColor = String(body.accentColor || existing.accentColor || '#1769e0');
      if (!/^#[0-9a-fA-F]{6}$/.test(accentColor)) return send(res, 400, { error: 'accentColor must be a six-digit hex color' });
      data.profiles[username] = { ...existing, username, displayName: displayName || username, accentColor };
      await writeData(data);
      return send(res, 201, data.profiles[username]);
    }

    const profileMatch = url.pathname.match(/^\/api\/profiles\/([a-z0-9_-]+)$/);
    if (req.method === 'GET' && profileMatch) {
      const data = await readData();
      const profile = data.profiles[decodeURIComponent(profileMatch[1])];
      if (!profile) return send(res, 404, { error: 'Profile not found' });
      const sessions = data.sessions.filter(session => session.username === profile.username);
      return send(res, 200, { profile, sessions });
    }

    if (req.method === 'POST' && url.pathname === '/api/sessions') {
      const body = await readJson(req);
      const username = normalizeUsername(body.username);
      const gameId = String(body.gameId || '').trim().slice(0, 32);
      const score = Number(body.score);
      const durationSeconds = Number(body.durationSeconds || 0);
      if (!username || !gameId || !Number.isFinite(score) || score < 0) {
        return send(res, 400, { error: 'username, gameId, and a non-negative score are required' });
      }
      const data = await readData();
      data.profiles[username] ||= { username, createdAt: new Date().toISOString(), displayName: username };
      const session = {
        id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`,
        username,
        gameId,
        score: Math.round(score),
        durationSeconds: Math.max(0, Math.round(durationSeconds)),
        completedAt: new Date().toISOString()
      };
      data.sessions.push(session);
      await writeData(data);
      return send(res, 201, session);
    }

    const leaderboardMatch = url.pathname.match(/^\/api\/leaderboard(?:\/([a-z0-9_-]+))?$/);
    if (req.method === 'GET' && leaderboardMatch) {
      const data = await readData();
      const gameId = leaderboardMatch[1];
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') || 20)));
      const sessions = data.sessions
        .filter(session => !gameId || session.gameId === gameId)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(session => ({
          ...session,
          displayName: data.profiles[session.username]?.displayName || session.username,
          accentColor: data.profiles[session.username]?.accentColor || '#1769e0'
        }));
      return send(res, 200, { gameId: gameId || null, leaderboard: sessions });
    }

    if (req.method === 'POST' && url.pathname === '/api/github-sync') {
      const data = await readData();
      return send(res, 200, await syncToGitHub(data));
    }

    return send(res, 404, { error: 'Not found' });
  } catch (error) {
    if (error instanceof SyntaxError) return send(res, 400, { error: 'Invalid JSON' });
    console.error(error);
    return send(res, 500, { error: 'Internal server error' });
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`HOLOVERSE backend listening on http://localhost:${port}`);
});
