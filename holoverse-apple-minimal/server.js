import express from 'express';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { createDataStore } from './backend/repositories/data-store.js';
import { gameIds, normalizeUsername, validAccent, validClientRequestId, validGameRunId, validUsername, validatePassword, validateScorePayload } from './backend/validation.js';
import { cookieOptions, cookieToken, hashPassword, hashToken, passwordMatches, publicProfile, sessionCookie, sessionLifetimeMs, tokenMatches } from './backend/security.js';
import { createSessionMiddleware, requireAdmin, requireAuth } from './backend/middleware/authentication.js';
import { createCorsMiddleware } from './backend/middleware/cors.js';
import { createErrorHandler, notFoundHandler } from './backend/middleware/errors.js';
import { createAuthRateLimiter } from './backend/middleware/rate-limit.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const dataFile = process.env.HOLOVERSE_DATA_FILE || path.join(root, 'data', 'game-data.json');
const port = Number(process.env.PORT || 3001);
const mongoUri = process.env.MONGODB_URI;
if (process.env.NODE_ENV === 'production' && !mongoUri) throw new Error('MONGODB_URI is required in production');
const mongoClient = mongoUri ? new MongoClient(mongoUri) : null;
const mongoDatabaseName = process.env.MONGODB_DB || 'holoverse';
const configuredAdminUsername = normalizeUsername(process.env.ADMIN_USERNAME || '');
const configuredAdminPassword = process.env.ADMIN_PASSWORD || '';
const configuredAdminPasswordHash = configuredAdminPassword ? hashPassword(configuredAdminPassword) : Promise.resolve(null);
const store = createDataStore({ mongoClient, mongoDatabaseName, dataFile, publicProfile });
const { readData, writeData, ensureMongoReady, getMongoCollections } = store;

function profileFor(data, username) {
  return data.profiles[username] || { username, createdAt: new Date().toISOString(), displayName: username, accentColor: '#1769e0' };
}
function sessionResponse(item) {
  const { _id, sessionId, ...session } = item;
  return { ...session, id: sessionId || item.id };
}
function sameClientSubmission(existing, { username, gameId, score, durationSeconds }) {
  return existing.username === username && existing.gameId === gameId && existing.score === score && existing.durationSeconds === Math.round(durationSeconds);
}
async function syncToGitHub(data) {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository) return { synced: false, reason: 'Set GITHUB_TOKEN and GITHUB_REPOSITORY to enable GitHub sync' };
  const branch = process.env.GITHUB_BRANCH || 'main';
  const file = process.env.GITHUB_DATA_FILE || 'data/leaderboard.json';
  const apiRoot = `https://api.github.com/repos/${repository}/contents/${file}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'holoverse-backend' };
  let sha;
  const existing = await fetch(`${apiRoot}?ref=${encodeURIComponent(branch)}`, { headers });
  if (existing.ok) sha = (await existing.json()).sha;
  else if (existing.status !== 404) throw new Error(`GitHub read failed: ${existing.status}`);
  const leaderboard = {};
  for (const session of data.sessions) {
    if (!session.gameId) continue;
    leaderboard[session.gameId] ||= [];
    leaderboard[session.gameId].push({ username: session.username, score: session.score, durationSeconds: session.durationSeconds, completedAt: session.completedAt });
  }
  for (const entries of Object.values(leaderboard)) entries.sort((a, b) => b.score - a.score);
  const content = Buffer.from(JSON.stringify({ leaderboard }, null, 2)).toString('base64');
  const response = await fetch(apiRoot, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'Update HOLOVERSE leaderboard', content, branch, ...(sha ? { sha } : {}) }) });
  if (!response.ok) throw new Error(`GitHub write failed: ${response.status}`);
  return { synced: true, repository, file, branch };
}

const app = express();
app.disable('x-powered-by');
const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? (process.env.NODE_ENV === 'production' ? 1 : 0));
if (!Number.isInteger(trustProxyHops) || trustProxyHops < 0 || trustProxyHops > 4) throw new Error('TRUST_PROXY_HOPS must be an integer from 0 to 4');
app.set('trust proxy', trustProxyHops || false);
const configuredOrigins = (process.env.CORS_ORIGINS || (process.env.NODE_ENV === 'production' ? '' : 'http://localhost:5173,http://127.0.0.1:5173'))
  .split(',').map(value => value.trim()).filter(Boolean);
app.use(createCorsMiddleware(configuredOrigins));
app.use(express.json({ limit: '32kb', strict: true }));
app.use(createSessionMiddleware({ mongoClient, store, readData }));
function currentUsername(req, bodyUsername) {
  return req.auth ? req.auth.username : normalizeUsername(bodyUsername);
}
const limitAuthAttempts = createAuthRateLimiter({ mongoClient, store });
app.get('/api/health', async (req, res) => {
  if (mongoClient) {
    await ensureMongoReady();
    await getMongoCollections().db.command({ ping: 1 });
  }
  return res.json({ ok: true, service: 'holoverse-backend', storage: mongoClient ? 'mongodb' : 'json-file' });
});

app.post('/api/auth/register', limitAuthAttempts, async (req, res) => {
  const body = req.body || {};
  const username = normalizeUsername(body.username);
  const { password } = body;
  if (!validUsername(username)) return res.status(400).json({ error: 'Username must be 3–32 characters: letters, numbers, _ or -' });
  if (!validatePassword(password)) return res.status(400).json({ error: 'Password must be 10–128 characters' });
  const displayName = typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim().slice(0, 32) : username;
  const accentColor = body.accentColor ?? '#1769e0';
  if (!validAccent(accentColor)) return res.status(400).json({ error: 'accentColor must be a six-digit hex color' });
  const data = mongoClient ? null : await readData();
  if (mongoClient ? (await store.findUser(username))?.authUser : data.authUsers[username]) return res.status(409).json({ error: 'Username is already registered' });
  const passwordHash = await hashPassword(password);
  const now = new Date().toISOString();
  const profile = { ...(data ? profileFor(data, username) : {}), username, displayName, accentColor, createdAt: now };
  const authUser = { username, passwordHash, role: 'player', status: 'active', createdAt: now };
  const token = randomBytes(32).toString('base64url');
  const session = { id: randomBytes(16).toString('hex'), username, tokenHash: hashToken(token), createdAt: now, expiresAt: new Date(Date.now() + sessionLifetimeMs).toISOString() };
  if (mongoClient) {
    try { await store.createUser({ _id: username, username, profile, authUser, authSession: session }); }
    catch (error) { if (error.code === 11000) return res.status(409).json({ error: 'Username is already registered' }); throw error; }
  } else {
    data.authUsers[username] = authUser;data.profiles[username] = profile;data.authSessions.push(session);await writeData(data);
  }
  res.cookie(sessionCookie, token, cookieOptions());
  return res.status(201).json({ user: publicProfile(profile) });
});

app.post('/api/auth/login', limitAuthAttempts, async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const password = req.body?.password;
  if (!validUsername(username) || typeof password !== 'string' || password.length > 128) return res.status(400).json({ error: 'Valid username and password are required' });
  const data = mongoClient ? null : await readData();
  const mongoUser = mongoClient ? await store.findUser(username) : null;
  const user = mongoClient ? mongoUser?.authUser : data.authUsers[username];
  if (!user || user.status === 'disabled' || !(await passwordMatches(password, user.passwordHash))) return res.status(401).json({ error: 'Invalid username or password' });
  const token = randomBytes(32).toString('base64url');
  const now = new Date().toISOString();
  const session = { id: randomBytes(16).toString('hex'), username, tokenHash: hashToken(token), createdAt: now, expiresAt: new Date(Date.now() + sessionLifetimeMs).toISOString() };
  if (mongoClient) await store.setAuthSession(username, session);
  else { data.authSessions = data.authSessions.filter(item => item.username !== username && Date.parse(item.expiresAt) > Date.now());data.authSessions.push(session);await writeData(data); }
  res.cookie(sessionCookie, token, cookieOptions());
  return res.json({ user: publicProfile(mongoUser?.profile || profileFor(data, username)) });
});

app.post('/api/admin/auth/login', limitAuthAttempts, async (req, res) => {
  const username = normalizeUsername(req.body?.username);
  const password = req.body?.password;
  if (!configuredAdminUsername || !configuredAdminPassword) return res.status(503).json({ error: 'Admin login is not configured on the server' });
  if (username !== configuredAdminUsername || typeof password !== 'string' || password.length > 128) return res.status(401).json({ error: 'Invalid admin credentials' });
  const adminHash = await configuredAdminPasswordHash;
  if (!(await passwordMatches(password, adminHash))) return res.status(401).json({ error: 'Invalid admin credentials' });
  const data = mongoClient ? null : await readData();
  const mongoUser = mongoClient ? await store.findUser(username) : null;
  const now = new Date().toISOString();
  const authUser = { username, passwordHash: adminHash, role: 'admin', status: 'active', createdAt: mongoUser?.authUser?.createdAt || data?.authUsers[username]?.createdAt || now };
  const profile = mongoUser?.profile || data?.profiles[username] || { username, displayName: 'HOLOVERSE Admin', accentColor: '#4338ca', createdAt: now };
  const token = randomBytes(32).toString('base64url');
  const session = { id: randomBytes(16).toString('hex'), username, tokenHash: hashToken(token), createdAt: now, expiresAt: new Date(Date.now() + sessionLifetimeMs).toISOString() };
  if (mongoClient) await store.replaceUser(username, { _id: username, username, profile, authUser, authSession: session });
  else { data.authUsers[username] = authUser;data.profiles[username] ||= profile;data.authSessions = data.authSessions.filter(item => item.username !== username && Date.parse(item.expiresAt) > Date.now());data.authSessions.push(session);await writeData(data); }
  res.cookie(sessionCookie, token, cookieOptions());
  return res.json({ user: { ...publicProfile(profile), role: 'admin' } });
});
app.get('/api/admin/auth/me', requireAdmin, async (req, res) => {
  const profile = mongoClient ? (await store.findUser(req.auth.username))?.profile : profileFor(await readData(), req.auth.username);
  return res.json({ user: { ...publicProfile(profile || { username: req.auth.username }), role: 'admin' } });
});

app.post('/api/auth/logout', async (req, res) => {
  const token = cookieToken(req);
  if (token) {
    const tokenHash = hashToken(token);
    if (mongoClient) await store.clearAuthSession(tokenHash);
    else { const data = await readData();data.authSessions = data.authSessions.filter(item => !tokenMatches(item.tokenHash, tokenHash));await writeData(data); }
  }
  res.clearCookie(sessionCookie, { ...cookieOptions(), maxAge: undefined });
  return res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  const profile = mongoClient ? (await store.findUser(req.auth.username))?.profile : profileFor(await readData(), req.auth.username);
  return res.json({ user: publicProfile(profile || { username: req.auth.username }) });
});

app.get('/api/me/profile', requireAuth, async (req, res) => {
  const profile = mongoClient ? (await store.findUser(req.auth.username))?.profile : profileFor(await readData(), req.auth.username);
  return res.json({ profile: publicProfile(profile || { username: req.auth.username }) });
});
app.patch('/api/me/profile', requireAuth, async (req, res) => {
  const { displayName, accentColor } = req.body || {};
  if (displayName !== undefined && (typeof displayName !== 'string' || !displayName.trim() || displayName.trim().length > 32)) return res.status(400).json({ error: 'displayName must be 1–32 characters' });
  if (accentColor !== undefined && !validAccent(accentColor)) return res.status(400).json({ error: 'accentColor must be a six-digit hex color' });
  if (mongoClient) {
    const user = await store.findUser(req.auth.username);
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    const profile = { ...(user.profile || { username: req.auth.username }), ...(displayName !== undefined ? { displayName: displayName.trim() } : {}), ...(accentColor !== undefined ? { accentColor } : {}) };
    await store.updateProfile(req.auth.username, profile);
    return res.json({ profile: publicProfile(profile) });
  }
  const data = await readData();const profile = profileFor(data, req.auth.username);
  data.profiles[req.auth.username] = { ...profile, ...(displayName !== undefined ? { displayName: displayName.trim() } : {}), ...(accentColor !== undefined ? { accentColor } : {}) };
  await writeData(data);return res.json({ profile: publicProfile(data.profiles[req.auth.username]) });
});

app.get('/api/me/history', requireAuth, async (req, res) => {
  const page = Number(req.query.page || 1);
  const limit = Number(req.query.limit || 20);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: 'page must be positive and limit must be 1–100' });
  if (mongoClient) {
    await ensureMongoReady();
    const collection = getMongoCollections().sessions;
    const [total, records] = await Promise.all([collection.countDocuments({ username: req.auth.username }), collection.find({ username: req.auth.username }).sort({ completedAt: -1 }).skip((page - 1) * limit).limit(limit).toArray()]);
    return res.json({ page, limit, total, history: records.map(({ _id, sessionId, ...item }) => ({ id: sessionId, ...item })) });
  }
  const data = await readData();
  const sessions = data.sessions.filter(item => item.username === req.auth.username).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
  const start = (page - 1) * limit;
  return res.json({ page, limit, total: sessions.length, history: sessions.slice(start, start + limit) });
});
app.get('/api/me/stats', requireAuth, async (req, res) => {
  if (mongoClient) {
    await ensureMongoReady();
    const stats = await getMongoCollections().stats.findOne({ username: req.auth.username });
    return res.json({ gamesPlayed: stats?.gamesPlayed || 0, totalScore: stats?.totalScore || 0, bestScore: stats?.bestScore || 0, averageDurationSeconds: stats?.gamesPlayed ? Math.round((stats.totalDurationSeconds || 0) / stats.gamesPlayed) : 0, byGame: stats?.byGame || {} });
  }
  const data = await readData();
  const sessions = data.sessions.filter(item => item.username === req.auth.username);
  const byGame = {};
  for (const session of sessions) {
    const stats = byGame[session.gameId] ||= { gamesPlayed: 0, totalScore: 0, bestScore: 0 };
    stats.gamesPlayed++;
    stats.totalScore += session.score;
    stats.bestScore = Math.max(stats.bestScore, session.score);
  }
  const totalScore = sessions.reduce((sum, item) => sum + item.score, 0);
  return res.json({ gamesPlayed: sessions.length, totalScore, bestScore: sessions.reduce((best, item) => Math.max(best, item.score), 0), averageDurationSeconds: sessions.length ? Math.round(sessions.reduce((sum, item) => sum + item.durationSeconds, 0) / sessions.length) : 0, byGame });
});

app.post('/api/profiles', async (req, res) => {
  const body = req.body || {};
  const username = currentUsername(req, body.username);
  if (!validUsername(username)) return res.status(400).json({ error: 'Valid username is required' });
  if (req.auth && body.username && normalizeUsername(body.username) !== req.auth.username) return res.status(403).json({ error: 'Cannot modify another player profile' });
  const data = await readData();
  if (data.authUsers[username] && !req.auth) return res.status(401).json({ error: 'Login required for this player profile' });
  const existing = profileFor(data, username);
  const displayName = typeof body.displayName === 'string' && body.displayName.trim() ? body.displayName.trim().slice(0, 32) : existing.displayName || username;
  const accentColor = body.accentColor ?? existing.accentColor ?? '#1769e0';
  if (!validAccent(accentColor)) return res.status(400).json({ error: 'accentColor must be a six-digit hex color' });
  data.profiles[username] = { ...existing, username, displayName, accentColor };
  await writeData(data);
  return res.status(201).json(publicProfile(data.profiles[username]));
});
app.get('/api/profiles/:username', async (req, res) => {
  const username = normalizeUsername(req.params.username);
  if (!validUsername(username)) return res.status(400).json({ error: 'Invalid username' });
  if (req.auth && req.auth.username !== username) return res.status(403).json({ error: 'Cannot access another player history' });
  const data = await readData();
  if (data.authUsers[username] && !req.auth) return res.status(401).json({ error: 'Login required for this player profile' });
  const profile = data.profiles[username];
  if (!profile) return res.status(404).json({ error: 'Profile not found' });
  const sessions = data.sessions.filter(session => session.username === username);
  return res.json({ profile: publicProfile(profile), sessions });
});

app.post('/api/game-runs', async (req, res) => {
  const body = req.body || {};
  const username = currentUsername(req, body.username);
  const gameId = typeof body.gameId === 'string' ? body.gameId.trim() : '';
  if (!validUsername(username) || !gameIds.has(gameId)) return res.status(400).json({ error: 'Valid username and gameId are required' });
  if (req.auth && body.username && normalizeUsername(body.username) !== req.auth.username) return res.status(403).json({ error: 'Cannot start a run for another player' });
  if (mongoClient && (await store.findUser(username))?.authUser && !req.auth) return res.status(401).json({ error: 'Login required to start a run for this player' });
  if (!mongoClient) {
    const data = await readData();
    if (data.authUsers[username] && !req.auth) return res.status(401).json({ error: 'Login required to start a run for this player' });
  }
  const startedAt = new Date();
  const run = { id: randomBytes(16).toString('hex'), username, gameId, startedAt: startedAt.toISOString(), expiresAt: new Date(startedAt.getTime() + 30 * 60 * 1000).toISOString(), consumedAt: null };
  await store.createGameRun(run);
  return res.status(201).json({ runId: run.id, gameId, startedAt: run.startedAt, expiresAt: run.expiresAt });
});

app.post('/api/sessions', async (req, res) => {
  const body = req.body || {};
  const username = currentUsername(req, body.username);
  const gameId = typeof body.gameId === 'string' ? body.gameId.trim() : '';
  const score = body.score;
  const durationSeconds = body.durationSeconds ?? 0;
  const clientRequestId = body.clientRequestId;
  const runId = body.runId;
  if (!validUsername(username) || !validateScorePayload({ gameId, score, durationSeconds }) || !validClientRequestId(clientRequestId) || !validGameRunId(runId)) return res.status(400).json({ error: 'Valid username, gameId, score, and durationSeconds are required' });
  if (req.auth && body.username && normalizeUsername(body.username) !== req.auth.username) return res.status(403).json({ error: 'Cannot submit a score for another player' });
  const priorMongo = await store.findClientSession(clientRequestId);
  if (priorMongo) return sameClientSubmission(priorMongo, { username, gameId, score, durationSeconds }) ? res.status(200).json(sessionResponse(priorMongo)) : res.status(409).json({ error: 'Score request id was already used' });
  if (mongoClient) {
    const user = await store.findUser(username);
    if (user?.authUser && !req.auth) return res.status(401).json({ error: 'Login required to submit scores for this player' });
    const profile = user?.profile || { username, createdAt: new Date().toISOString(), displayName: username, accentColor: '#1769e0' };
    const session = { id: randomBytes(16).toString('hex'), username, gameId, score, durationSeconds: Math.round(durationSeconds), completedAt: new Date().toISOString(), ranked: Boolean(req.auth), verifiedRun: Boolean(runId), ...(runId ? { runId } : {}), ...(clientRequestId ? { clientRequestId } : {}) };
    await store.saveSession(session, { profile: user ? null : profile, runId });
    return res.status(201).json(session);
  }
  const data = await readData();
  if (data.authUsers[username] && !req.auth) return res.status(401).json({ error: 'Login required to submit scores for this player' });
  const priorLocal = clientRequestId && data.sessions.find(item => item.clientRequestId === clientRequestId);
  if (priorLocal) return sameClientSubmission(priorLocal, { username, gameId, score, durationSeconds }) ? res.status(200).json(sessionResponse(priorLocal)) : res.status(409).json({ error: 'Score request id was already used' });
  const run = runId && data.gameRuns.find(item => item.id === runId && item.username === username && item.gameId === gameId && !item.consumedAt && Date.parse(item.expiresAt) > Date.now() && durationSeconds <= (Date.now() - Date.parse(item.startedAt)) / 1000 + 3);
  if (runId && !run) return res.status(409).json({ error: 'Game run is invalid, expired, or already used' });
  if (run) run.consumedAt = new Date().toISOString();
  data.profiles[username] ||= { username, createdAt: new Date().toISOString(), displayName: username, accentColor: '#1769e0' };
  const session = { id: randomBytes(16).toString('hex'), username, gameId, score, durationSeconds: Math.round(durationSeconds), completedAt: new Date().toISOString(), ranked: Boolean(req.auth), verifiedRun: Boolean(run), ...(runId ? { runId } : {}), ...(clientRequestId ? { clientRequestId } : {}) };
  data.sessions.push(session);
  await writeData(data);
  return res.status(201).json(session);
});
app.post('/api/me/scores', requireAuth, (req, res, next) => { req.body ||= {}; req.body.username = req.auth.username; next(); }, async (req, res) => {
  const { gameId, score, durationSeconds = 0, clientRequestId, runId } = req.body;
  if (!validateScorePayload({ gameId, score, durationSeconds }) || !validClientRequestId(clientRequestId) || !validGameRunId(runId)) return res.status(400).json({ error: 'Valid gameId, score, and durationSeconds are required' });
  const priorMongo = await store.findClientSession(clientRequestId);
  if (priorMongo) return sameClientSubmission(priorMongo, { username: req.auth.username, gameId, score, durationSeconds }) ? res.status(200).json(sessionResponse(priorMongo)) : res.status(409).json({ error: 'Score request id was already used' });
  const session = { id: randomBytes(16).toString('hex'), username: req.auth.username, gameId, score, durationSeconds: Math.round(durationSeconds), completedAt: new Date().toISOString(), ranked: true, verifiedRun: Boolean(runId), ...(runId ? { runId } : {}), ...(clientRequestId ? { clientRequestId } : {}) };
  if (mongoClient) { await store.saveSession(session, { runId }); return res.status(201).json(session); }
  const data = await readData();
  const priorLocal = clientRequestId && data.sessions.find(item => item.clientRequestId === clientRequestId);
  if (priorLocal) return sameClientSubmission(priorLocal, { username: req.auth.username, gameId, score, durationSeconds }) ? res.status(200).json(sessionResponse(priorLocal)) : res.status(409).json({ error: 'Score request id was already used' });
  const run = runId && data.gameRuns.find(item => item.id === runId && item.username === req.auth.username && item.gameId === gameId && !item.consumedAt && Date.parse(item.expiresAt) > Date.now() && durationSeconds <= (Date.now() - Date.parse(item.startedAt)) / 1000 + 3);
  if (runId && !run) return res.status(409).json({ error: 'Game run is invalid, expired, or already used' });
  if (run) run.consumedAt = new Date().toISOString();
  data.sessions.push(session);
  await writeData(data);
  return res.status(201).json(session);
});

app.get(['/api/leaderboard', '/api/leaderboard/:gameId'], requireAuth, async (req, res) => {
  const gameId = req.params.gameId;
  const limit = Number(req.query.limit ?? 20);
  if (gameId && !gameIds.has(gameId)) return res.status(400).json({ error: 'Unknown gameId' });
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return res.status(400).json({ error: 'limit must be 1–100' });
  if (mongoClient) {
    await ensureMongoReady();
    const { scores } = getMongoCollections();
    const records = await scores.aggregate([
      { $match: { ranked: true, ...(gameId ? { gameId } : {}) } },
      { $sort: { score: -1, completedAt: 1 } },
      { $group: { _id: '$username', score: { $first: '$score' }, completedAt: { $first: '$completedAt' } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: 'username', as: 'player' } },
      { $unwind: '$player' },
      { $match: { 'player.authUser.role': 'player', 'player.authUser.status': { $ne: 'disabled' } } },
      { $sort: { score: -1, completedAt: 1 } },
      { $limit: limit }
    ]).toArray();
    const leaderboard = records.map((item, index) => ({ rank: index + 1, username: item._id, score: item.score, completedAt: item.completedAt, displayName: item.player.profile?.displayName || item._id, accentColor: item.player.profile?.accentColor || '#1769e0' }));
    return res.json({ gameId: gameId || null, leaderboard });
  }
  const data = await readData();
  const bestByPlayer = new Map();
  data.sessions.filter(session => data.authUsers[session.username]?.role==='player'&&data.authUsers[session.username].status!=='disabled'&&(!gameId || session.gameId === gameId)).forEach(session => {
    const existing = bestByPlayer.get(session.username);
    if (!existing || session.score > existing.score || (session.score === existing.score && Date.parse(session.completedAt) < Date.parse(existing.completedAt))) bestByPlayer.set(session.username, session);
  });
  const leaderboard = [...bestByPlayer.values()].sort((a, b) => b.score - a.score || Date.parse(a.completedAt) - Date.parse(b.completedAt)).slice(0, limit).map((session, index) => ({ rank: index + 1, username: session.username, score: session.score, completedAt: session.completedAt, displayName: data.profiles[session.username]?.displayName || session.username, accentColor: data.profiles[session.username]?.accentColor || '#1769e0' }));
  return res.json({ gameId: gameId || null, leaderboard });
});

app.get('/api/players/search', requireAuth, async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 32) : '';
  const gameId = req.query.gameId || '';
  if (query.length < 2) return res.status(400).json({ error: 'Search must contain at least two characters' });
  if (gameId && !gameIds.has(gameId)) return res.status(400).json({ error: 'Unknown gameId' });
  const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let players;
  let ranked = [];
  if (mongoClient) {
    await ensureMongoReady();
    const { users, scores } = getMongoCollections();
    const escaped = escapeRegex(query);
    players = await users.find({ 'authUser.role':'player','authUser.status':{$ne:'disabled'}, $or: [{ username: { $regex: escaped, $options: 'i' } }, { 'profile.displayName': { $regex: escaped, $options: 'i' } }] }, { projection: { username: 1, profile: 1 } }).limit(20).toArray();
    ranked = await scores.aggregate([
      { $match: { ranked: true, ...(gameId ? { gameId } : {}) } },
      { $sort: { score: -1, completedAt: 1 } },
      { $group: { _id: '$username', score: { $first: '$score' }, completedAt: { $first: '$completedAt' } } },
      { $lookup: { from: 'users', localField: '_id', foreignField: 'username', as: 'player' } },
      { $unwind: '$player' },
      { $match: { 'player.authUser.role':'player', 'player.authUser.status':{$ne:'disabled'} } },
      { $sort: { score: -1, completedAt: 1, _id: 1 } }
    ]).toArray();
  } else {
    const data = await readData();
    players = Object.keys(data.authUsers).filter(username => data.authUsers[username].role==='player'&&data.authUsers[username].status!=='disabled'&&(username.includes(query.toLowerCase()) || (data.profiles[username]?.displayName || '').toLowerCase().includes(query.toLowerCase()))).slice(0, 20).map(username => ({ username, profile: data.profiles[username] }));
    const best = new Map();
    data.sessions.filter(item => data.authUsers[item.username]?.role==='player'&&data.authUsers[item.username].status!=='disabled'&&(!gameId || item.gameId === gameId)).forEach(item => {const previous=best.get(item.username);if(!previous||item.score>previous.score||(item.score===previous.score&&Date.parse(item.completedAt)<Date.parse(previous.completedAt)))best.set(item.username,item)});
    ranked = [...best].map(([_id, item]) => ({ _id, score:item.score, completedAt:item.completedAt })).sort((a, b) => b.score - a.score || Date.parse(a.completedAt)-Date.parse(b.completedAt) || a._id.localeCompare(b._id));
  }
  const places = new Map(ranked.map((item, index) => [item._id, { score: item.score, rank: index + 1 }]));
  const results = players.map(item => ({ username: item.username, displayName: item.profile?.displayName || item.username, accentColor: item.profile?.accentColor || '#1769e0', bestScore: places.get(item.username)?.score || 0, rank: places.get(item.username)?.rank || null }));
  return res.json({ query, gameId: gameId || null, players: results });
});

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  if (mongoClient) {
    await ensureMongoReady();
    const { users, sessions, scores } = getMongoCollections();
    const [players, totalSessions, totalScores, played, scoreStats, topRecords] = await Promise.all([
      users.countDocuments({ 'authUser.role': { $ne: 'admin' }, authUser: { $ne: null } }),
      sessions.countDocuments(), scores.countDocuments(),
      sessions.aggregate([{ $group: { _id: '$gameId', sessions: { $sum: 1 }, players: { $addToSet: '$username' } } }, { $sort: { sessions: -1, _id: 1 } }]).toArray(),
      scores.aggregate([{ $group: { _id: '$gameId', scores: { $sum: 1 }, highestScore: { $max: '$score' }, averageScore: { $avg: '$score' } } }]).toArray(),
      scores.aggregate([{ $match: { ranked: true } }, { $sort: { score: -1, completedAt: 1 } }, { $group: { _id: '$username', score: { $first: '$score' }, completedAt: { $first: '$completedAt' } } }, { $sort: { score: -1, completedAt: 1 } }, { $limit: 10 }]).toArray()
    ]);
    const topUsers = await users.find({ username: { $in: topRecords.map(item => item._id) }, 'authUser.role': 'player', 'authUser.status': { $ne: 'disabled' } }, { projection: { username: 1, profile: 1 } }).toArray();
    const topMap = new Map(topUsers.map(item => [item.username, item.profile]));
    const gameStats = new Map(scoreStats.map(item => [item._id, item]));
    const mostPlayedGames = played.map(item => ({ gameId: item._id, sessions: item.sessions, players: item.players.length, scores: gameStats.get(item._id)?.scores || 0, highestScore: gameStats.get(item._id)?.highestScore || 0, averageScore: Math.round(gameStats.get(item._id)?.averageScore || 0) }));
    const topPlayers = topRecords.filter(item => topMap.has(item._id)).map((item, index) => ({ rank: index + 1, username: item._id, displayName: topMap.get(item._id)?.displayName || item._id, accentColor: topMap.get(item._id)?.accentColor || '#1769e0', bestScore: item.score }));
    return res.json({ totalPlayers: players, totalSessions, totalScores, mostPlayedGames, gameStats: mostPlayedGames, topPlayers, storage: 'mongodb' });
  }
  const data = await readData();
  const playerNames = Object.keys(data.authUsers).filter(username => data.authUsers[username].role === 'player' && data.authUsers[username].status !== 'disabled');
  const games = new Map();
  const personalBest = new Map();
  data.sessions.forEach(session => {
    const game = games.get(session.gameId) || { gameId: session.gameId, sessions: 0, players: new Set(), scores: 0, highestScore: 0, totalScore: 0 };
    game.sessions++;game.players.add(session.username);game.scores++;game.highestScore=Math.max(game.highestScore,session.score);game.totalScore+=session.score;games.set(session.gameId,game);
    if(data.authUsers[session.username]?.role==='player'&&data.authUsers[session.username].status!=='disabled'){const best=personalBest.get(session.username);if(!best||session.score>best.score)personalBest.set(session.username,{username:session.username,score:session.score})}
  });
  const mostPlayedGames=[...games.values()].sort((a,b)=>b.sessions-a.sessions).map(game=>({gameId:game.gameId,sessions:game.sessions,players:game.players.size,scores:game.scores,highestScore:game.highestScore,averageScore:Math.round(game.totalScore/game.scores)}));
  const topPlayers=[...personalBest.values()].sort((a,b)=>b.score-a.score||a.username.localeCompare(b.username)).slice(0,10).map((player,index)=>({rank:index+1,username:player.username,displayName:data.profiles[player.username]?.displayName||player.username,accentColor:data.profiles[player.username]?.accentColor||'#1769e0',bestScore:player.score}));
  return res.json({ totalPlayers: playerNames.length, totalSessions: data.sessions.length, totalScores: data.sessions.length, mostPlayedGames, gameStats: mostPlayedGames, topPlayers, storage: 'json-file' });
});
app.get('/api/admin/players', requireAdmin, async (req, res) => {
  const query=typeof req.query.q==='string'?req.query.q.trim().slice(0,32):'';
  const status=req.query.status||'all';
  const page=Number(req.query.page||1),limit=Number(req.query.limit||25);
  if(!['all','active','disabled'].includes(status)||!Number.isInteger(page)||page<1||!Number.isInteger(limit)||limit<1||limit>100)return res.status(400).json({error:'Invalid player search filters'});
  const escapeRegex=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  if (mongoClient) {
    await ensureMongoReady();
    const {users,stats}=getMongoCollections();
    const filter={'authUser.role':'player'};
    if(status==='disabled')filter['authUser.status']='disabled';
    if(status==='active')filter['authUser.status']={$ne:'disabled'};
    if(query){const escaped=escapeRegex(query);filter.$or=[{username:{$regex:escaped,$options:'i'}},{'profile.displayName':{$regex:escaped,$options:'i'}}]}
    const [total,rows]=await Promise.all([users.countDocuments(filter),users.find(filter,{projection:{username:1,profile:1,authUser:1}}).sort({username:1}).skip((page-1)*limit).limit(limit).toArray()]);
    const statRows=await stats.find({username:{$in:rows.map(item=>item.username)}}).toArray();
    const statMap=new Map(statRows.map(item=>[item.username,item]));
    return res.json({page,limit,total,players:rows.map(item=>({ ...publicProfile(item.profile||{username:item.username}),role:item.authUser.role,status:item.authUser.status||'active',gamesPlayed:statMap.get(item.username)?.gamesPlayed||0,bestScore:statMap.get(item.username)?.bestScore||0,totalScore:statMap.get(item.username)?.totalScore||0 }))});
  }
  const data = await readData();
  const matching=Object.keys(data.authUsers).filter(username=>{const user=data.authUsers[username];const profile=profileFor(data,username);return user.role==='player'&&(status==='all'||(user.status||'active')===status)&&(!query||username.includes(query.toLowerCase())||profile.displayName.toLowerCase().includes(query.toLowerCase()))}).sort();
  const players=matching.slice((page-1)*limit,page*limit).map(username=>{const runs=data.sessions.filter(item=>item.username===username);return{...publicProfile(profileFor(data,username)),role:'player',status:data.authUsers[username].status||'active',gamesPlayed:runs.length,bestScore:runs.reduce((best,item)=>Math.max(best,item.score),0),totalScore:runs.reduce((sum,item)=>sum+item.score,0)}});
  return res.json({page,limit,total:matching.length,players});
});
app.patch('/api/admin/players/:username/status',requireAdmin,async(req,res)=>{
  const username=normalizeUsername(req.params.username),status=req.body?.status;
  if(!validUsername(username)||!['active','disabled'].includes(status))return res.status(400).json({error:'Valid player username and status are required'});
  if(mongoClient){await ensureMongoReady();const result=await getMongoCollections().users.updateOne({username,'authUser.role':'player'},{$set:{'authUser.status':status,authSession:null}});if(!result.matchedCount)return res.status(404).json({error:'Player not found'});return res.json({username,status})}
  const data=await readData();if(!data.authUsers[username]||data.authUsers[username].role!=='player')return res.status(404).json({error:'Player not found'});data.authUsers[username].status=status;data.authSessions=data.authSessions.filter(item=>item.username!==username);await writeData(data);return res.json({username,status});
});
app.get('/api/admin/game-stats',requireAdmin,async(req,res)=>{
  const days=Number(req.query.days||30);if(!Number.isInteger(days)||days<1||days>3650)return res.status(400).json({error:'days must be 1–3650'});
  const since=new Date(Date.now()-days*86400000).toISOString();
  if(mongoClient){await ensureMongoReady();const{sessions,scores}=getMongoCollections();const[played,scored]=await Promise.all([sessions.aggregate([{$match:{completedAt:{$gte:since}}},{$group:{_id:'$gameId',sessions:{$sum:1},players:{$addToSet:'$username'}}}]).toArray(),scores.aggregate([{$match:{completedAt:{$gte:since}}},{$group:{_id:'$gameId',scores:{$sum:1},highestScore:{$max:'$score'},averageScore:{$avg:'$score'}}}]).toArray()]);const scoreMap=new Map(scored.map(item=>[item._id,item]));return res.json({days,games:played.map(item=>({gameId:item._id,sessions:item.sessions,players:item.players.length,scores:scoreMap.get(item._id)?.scores||0,highestScore:scoreMap.get(item._id)?.highestScore||0,averageScore:Math.round(scoreMap.get(item._id)?.averageScore||0)})).sort((a,b)=>b.sessions-a.sessions)})}
  const data=await readData();const grouped=new Map();data.sessions.filter(item=>Date.parse(item.completedAt)>=Date.parse(since)).forEach(item=>{const game=grouped.get(item.gameId)||{gameId:item.gameId,sessions:0,players:new Set(),scores:0,totalScore:0,highestScore:0};game.sessions++;game.scores++;game.players.add(item.username);game.totalScore+=item.score;game.highestScore=Math.max(game.highestScore,item.score);grouped.set(item.gameId,game)});return res.json({days,games:[...grouped.values()].map(game=>({gameId:game.gameId,sessions:game.sessions,players:game.players.size,scores:game.scores,highestScore:game.highestScore,averageScore:Math.round(game.totalScore/game.scores)})).sort((a,b)=>b.sessions-a.sessions)});
});
app.get('/api/admin/sessions', requireAdmin, async (req, res) => {
  const limit = Number(req.query.limit ?? 100);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return res.status(400).json({ error: 'limit must be 1–500' });
  const gameId=req.query.gameId||'';if(gameId&&!gameIds.has(gameId))return res.status(400).json({error:'Unknown gameId'});
  if (mongoClient) {
    await ensureMongoReady();
    const records = await getMongoCollections().sessions.find(gameId?{gameId}:{}).sort({ completedAt: -1 }).limit(limit).toArray();
    return res.json({ sessions: records.map(({ _id, sessionId, ...item }) => ({ id: sessionId, ...item })) });
  }
  const data = await readData();
  return res.json({ sessions: [...data.sessions].filter(item=>!gameId||item.gameId===gameId).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt)).slice(0, limit) });
});
app.post('/api/github-sync', requireAdmin, async (req, res) => {
  const data = await readData();
  return res.json(await syncToGitHub(data));
});

app.use(notFoundHandler);
app.use(createErrorHandler({ mongoClient }));

const server = app.listen(port, '0.0.0.0', () => console.log(`HOLOVERSE backend listening on http://localhost:${port}`));
async function shutdown() {
  server.close();
  if (mongoClient) await mongoClient.close();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
