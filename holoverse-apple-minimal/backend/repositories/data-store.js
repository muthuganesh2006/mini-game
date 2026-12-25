import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function createDataStore({ mongoClient, mongoDatabaseName, dataFile, publicProfile }) {
  const dataDir = path.dirname(dataFile);
  const dataSnapshots = new WeakMap();
  let mongoReadyPromise = null;
const emptyData = () => ({ profiles: {}, sessions: [], authUsers: {}, authSessions: [], gameRuns: [] });
function normalizeData(data = {}) {
  return { ...emptyData(), ...data, profiles: data.profiles || {}, sessions: data.sessions || [], authUsers: data.authUsers || {}, authSessions: data.authSessions || [], gameRuns: data.gameRuns || [] };
}

async function readFileData() {
  try { return normalizeData(JSON.parse(await readFile(dataFile, 'utf8'))); }
  catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; return emptyData(); }
}
function cloneData(data) { return structuredClone(normalizeData(data)); }
function getMongoCollections() {
  const db = mongoClient.db(mongoDatabaseName);
  return { db, users: db.collection('users'), scores: db.collection('gameScores'), sessions: db.collection('gameSessions'), stats: db.collection('playerStats'), gameRuns: db.collection('gameRuns'), legacy: db.collection('appState'), meta: db.collection('schemaMeta'), authRateLimits: db.collection('authRateLimits') };
}
function userDocument(username, data) {
  const profile = data.profiles[username] || { username, createdAt: new Date().toISOString(), displayName: username, accentColor: '#1769e0' };
  const authSession = data.authSessions.filter(item => item.username === username).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;
  return { _id: username, username, profile: publicProfile(profile), authUser: data.authUsers[username] || null, authSession };
}
async function ensureMongoReady() {
  if (!mongoReadyPromise) mongoReadyPromise = (async () => {
    await mongoClient.connect();
    const { users, scores, sessions, stats, gameRuns, legacy, meta, authRateLimits } = getMongoCollections();
    await Promise.all([
      users.createIndex({ username: 1 }, { unique: true, name: 'users_username_unique' }),
      users.createIndex({ 'authUser.role': 1, 'authUser.status': 1 }, { name: 'users_role_status' }),
      users.createIndex({ 'authSession.tokenHash': 1 }, { sparse: true, name: 'users_session_token' }),
      scores.createIndex({ score: -1, completedAt: 1 }, { name: 'scores_global_leaderboard' }),
      scores.createIndex({ gameId: 1, score: -1, completedAt: 1 }, { name: 'scores_game_leaderboard' }),
      scores.createIndex({ username: 1, completedAt: -1 }, { name: 'scores_player_history' }),
      scores.createIndex({ sessionId: 1 }, { unique: true, name: 'scores_session_unique' }),
      sessions.createIndex({ username: 1, completedAt: -1 }, { name: 'sessions_player_history' }),
      sessions.createIndex({ sessionId: 1 }, { unique: true, name: 'sessions_id_unique' }),
      sessions.createIndex({ clientRequestId: 1 }, { unique: true, sparse: true, name: 'sessions_client_request_unique' }),
      stats.createIndex({ username: 1 }, { unique: true, name: 'stats_username_unique' }),
      authRateLimits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'auth_rate_limits_ttl' }),
      gameRuns.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'game_runs_ttl' }),
      gameRuns.createIndex({ username: 1, gameId: 1, startedAt: -1 }, { name: 'game_runs_player_history' })
    ]);
    const marker = await meta.findOne({ _id: 'collections-v1' });
    if (!marker) {
      const old = await legacy.findOne({ _id: 'game-data' });
      if (old) {
        const data = normalizeData(old);
        const usernames = new Set([...Object.keys(data.profiles), ...Object.keys(data.authUsers)]);
        if (usernames.size) await users.bulkWrite([...usernames].map(username => ({ replaceOne: { filter: { _id: username }, replacement: userDocument(username, data), upsert: true } })), { ordered: false });
        if (data.sessions.length) {
          const records = data.sessions.map(item => ({ sessionId: item.id, username: item.username, gameId: item.gameId, score: item.score, durationSeconds: item.durationSeconds || 0, completedAt: item.completedAt, ranked: Boolean(data.authUsers[item.username]) }));
          await sessions.bulkWrite(records.map(record => ({ replaceOne: { filter: { sessionId: record.sessionId }, replacement: record, upsert: true } })), { ordered: false });
          await scores.bulkWrite(records.map(record => ({ replaceOne: { filter: { sessionId: record.sessionId }, replacement: record, upsert: true } })), { ordered: false });
          const aggregate = new Map();
          for (const item of records) {
            const current = aggregate.get(item.username) || { username: item.username, gamesPlayed: 0, totalScore: 0, bestScore: 0, totalDurationSeconds: 0, byGame: {} };
            const game = current.byGame[item.gameId] || { gamesPlayed: 0, totalScore: 0, bestScore: 0 };
            current.gamesPlayed++;current.totalScore += item.score;current.bestScore = Math.max(current.bestScore, item.score);current.totalDurationSeconds += item.durationSeconds;
            game.gamesPlayed++;game.totalScore += item.score;game.bestScore = Math.max(game.bestScore, item.score);current.byGame[item.gameId] = game;aggregate.set(item.username, current);
          }
          if (aggregate.size) await stats.bulkWrite([...aggregate.values()].map(record => ({ replaceOne: { filter: { username: record.username }, replacement: record, upsert: true } })), { ordered: false });
        }
      }
      await meta.updateOne({ _id: 'collections-v1' }, { $setOnInsert: { migratedAt: new Date().toISOString() } }, { upsert: true });
    }
  })().catch(error => { mongoReadyPromise = null; throw error; });
  return mongoReadyPromise;
}
async function readData() {
  if (mongoClient) {
    await ensureMongoReady();
    const { users, sessions } = getMongoCollections();
    const [userDocs, sessionDocs] = await Promise.all([users.find({}).toArray(), sessions.find({}).toArray()]);
    const data = emptyData();
    for (const document of userDocs) {
      data.profiles[document.username] = document.profile || { username: document.username, displayName: document.username, accentColor: '#1769e0' };
      if (document.authUser) data.authUsers[document.username] = document.authUser;
      if (document.authSession) data.authSessions.push(document.authSession);
    }
    data.sessions = sessionDocs.map(({ _id, sessionId, ...item }) => ({ id: sessionId, ...item }));
    dataSnapshots.set(data, cloneData(data));
    return data;
  }
  await mkdir(dataDir, { recursive: true });
  return readFileData();
}
async function writeData(data) {
  const normalized = normalizeData(data);
  if (mongoClient) {
    await ensureMongoReady();
    const baseline = dataSnapshots.get(data) || emptyData();
    const { users, scores, sessions, stats } = getMongoCollections();
    const usernames = new Set([...Object.keys(baseline.profiles), ...Object.keys(normalized.profiles), ...Object.keys(baseline.authUsers), ...Object.keys(normalized.authUsers)]);
    const changedUsers = [...usernames].filter(username => JSON.stringify(baseline.profiles[username]) !== JSON.stringify(normalized.profiles[username]) || JSON.stringify(baseline.authUsers[username]) !== JSON.stringify(normalized.authUsers[username]) || JSON.stringify(baseline.authSessions.filter(item => item.username === username)) !== JSON.stringify(normalized.authSessions.filter(item => item.username === username)));
    const oldSessionIds = new Set(baseline.sessions.map(item => item.id));
    const newSessions = normalized.sessions.filter(item => !oldSessionIds.has(item.id));
    const mongoSession = mongoClient.startSession();
    try {
      await mongoSession.withTransaction(async () => {
        for (const username of changedUsers) {
          if (!normalized.profiles[username] && !normalized.authUsers[username]) await users.deleteOne({ _id: username }, { session: mongoSession });
          else await users.replaceOne({ _id: username }, userDocument(username, normalized), { upsert: true, session: mongoSession });
        }
        for (const item of newSessions) {
          const record = { sessionId: item.id, username: item.username, gameId: item.gameId, score: item.score, durationSeconds: item.durationSeconds || 0, completedAt: item.completedAt, ranked: Boolean(normalized.authUsers[item.username]), ...(item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}) };
          await sessions.insertOne(record, { session: mongoSession });
          await scores.insertOne(record, { session: mongoSession });
          const byGame = `byGame.${item.gameId}`;
          await stats.updateOne({ username: item.username }, { $setOnInsert: { username: item.username }, $inc: { gamesPlayed: 1, totalScore: item.score, totalDurationSeconds: record.durationSeconds, [`${byGame}.gamesPlayed`]: 1, [`${byGame}.totalScore`]: item.score }, $max: { bestScore: item.score, [`${byGame}.bestScore`]: item.score } }, { upsert: true, session: mongoSession });
        }
      });
    } finally { await mongoSession.endSession(); }
    dataSnapshots.set(data, cloneData(normalized));
    return;
  }
  await mkdir(dataDir, { recursive: true });
  const temporary = `${dataFile}.tmp`;
  await writeFile(temporary, JSON.stringify(normalized, null, 2), { mode: 0o600 });
  await rename(temporary, dataFile);
}

async function findAuthenticatedUser(tokenHash, now) {
  await ensureMongoReady();
  return getMongoCollections().users.findOne({ 'authSession.tokenHash': tokenHash, 'authSession.expiresAt': { $gt: now } });
}

async function findUser(username) {
  await ensureMongoReady();
  return getMongoCollections().users.findOne({ username });
}

async function createUser(user) {
  await ensureMongoReady();
  return getMongoCollections().users.insertOne(user);
}

async function replaceUser(username, user) {
  await ensureMongoReady();
  return getMongoCollections().users.replaceOne({ username }, user, { upsert: true });
}

async function updateProfile(username, profile) {
  await ensureMongoReady();
  const result = await getMongoCollections().users.updateOne({ username }, { $set: { profile } });
  return result.matchedCount;
}

async function setAuthSession(username, authSession) {
  await ensureMongoReady();
  return getMongoCollections().users.updateOne({ username }, { $set: { authSession } });
}

async function clearAuthSession(tokenHash) {
  await ensureMongoReady();
  return getMongoCollections().users.updateOne({ 'authSession.tokenHash': tokenHash }, { $set: { authSession: null } });
}

async function findClientSession(clientRequestId) {
  if (!mongoClient || !clientRequestId) return null;
  await ensureMongoReady();
  return getMongoCollections().sessions.findOne({ clientRequestId });
}

async function createGameRun(run) {
  if (mongoClient) {
    await ensureMongoReady();
    await getMongoCollections().gameRuns.insertOne({ _id: run.id, username: run.username, gameId: run.gameId, startedAt: run.startedAt, expiresAt: run.expiresAt, consumedAt: null });
    return;
  }
  const data = await readFileData();
  data.gameRuns.push(run);
  await writeData(data);
}

function invalidRunError() {
  const error = new Error('Game run is invalid, expired, or already used');
  error.code = 'INVALID_GAME_RUN';
  return error;
}

async function saveSession(session, { profile = null, runId = null } = {}) {
  await ensureMongoReady();
  const { users, sessions, scores, stats, gameRuns } = getMongoCollections();
  const record = { sessionId: session.id, username: session.username, gameId: session.gameId, score: session.score, durationSeconds: session.durationSeconds || 0, completedAt: session.completedAt, ranked: Boolean(session.ranked), verifiedRun: Boolean(runId), ...(runId ? { runId } : {}), ...(session.clientRequestId ? { clientRequestId: session.clientRequestId } : {}) };
  const mongoSession = mongoClient.startSession();
  try {
    await mongoSession.withTransaction(async () => {
      if (runId) {
        const run = await gameRuns.findOne({ _id: runId, username: session.username, gameId: session.gameId, consumedAt: null, expiresAt: { $gt: session.completedAt } }, { session: mongoSession });
        if (!run || session.durationSeconds > Math.floor((Date.parse(session.completedAt) - Date.parse(run.startedAt)) / 1000) + 3) throw invalidRunError();
        const claim = await gameRuns.updateOne({ _id: runId, consumedAt: null }, { $set: { consumedAt: session.completedAt, sessionId: session.id } }, { session: mongoSession });
        if (claim.modifiedCount !== 1) throw invalidRunError();
      }
      if (profile) await users.updateOne({ username: session.username }, { $setOnInsert: { username: session.username, profile, authUser: null, authSession: null } }, { upsert: true, session: mongoSession });
      await sessions.insertOne(record, { session: mongoSession });
      await scores.insertOne(record, { session: mongoSession });
      const byGame = `byGame.${session.gameId}`;
      await stats.updateOne({ username: session.username }, { $setOnInsert: { username: session.username }, $inc: { gamesPlayed: 1, totalScore: session.score, totalDurationSeconds: record.durationSeconds, [`${byGame}.gamesPlayed`]: 1, [`${byGame}.totalScore`]: session.score }, $max: { bestScore: session.score, [`${byGame}.bestScore`]: session.score } }, { upsert: true, session: mongoSession });
    });
  } finally { await mongoSession.endSession(); }
}

async function consumeAuthAttempt(key, now, windowMs) {
  await ensureMongoReady();
  const { authRateLimits } = getMongoCollections();
  const windowStart = new Date(now - windowMs);
  const currentWindow = { $gt: [{ $ifNull: ['$windowStartedAt', new Date(0)] }, windowStart] };
  const result = await authRateLimits.findOneAndUpdate({ _id: key }, [{ $set: {
    windowStartedAt: { $cond: [currentWindow, '$windowStartedAt', new Date(now)] },
    count: { $cond: [currentWindow, { $add: [{ $ifNull: ['$count', 0] }, 1] }, 1] },
    expiresAt: new Date(now + windowMs)
  } }], { upsert: true, returnDocument: 'after' });
  return result.count;
}

function publicProfile(profile) {
  const { passwordHash, ...safe } = profile;
  return safe;
}
  return { readData, writeData, ensureMongoReady, getMongoCollections, findAuthenticatedUser, findUser, createUser, replaceUser, updateProfile, setAuthSession, clearAuthSession, findClientSession, createGameRun, saveSession, consumeAuthAttempt };
}
