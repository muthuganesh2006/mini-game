import { cookieToken, hashToken, tokenMatches } from '../security.js';

export function createSessionMiddleware({ mongoClient, store, readData }) {
  return async (req, res, next) => {
    try {
      const token = cookieToken(req);
      if (token) {
        const tokenHash = hashToken(token);
        if (mongoClient) {
          const user = await store.findAuthenticatedUser(tokenHash, new Date().toISOString());
          if (user?.authUser && user.authUser.status !== 'disabled') req.auth = { username: user.username, sessionId: user.authSession.id, role: user.authUser.role || 'player' };
        } else {
          const data = await readData();
          const session = data.authSessions.find(item => tokenMatches(item.tokenHash, tokenHash) && Date.parse(item.expiresAt) > Date.now());
          if (session && data.authUsers[session.username] && data.authUsers[session.username].status !== 'disabled') req.auth = { username: session.username, sessionId: session.id, role: data.authUsers[session.username].role || 'player' };
        }
      }
      next();
    } catch (error) { next(error); }
  };
}

export function requireAuth(req, res, next) {
  if (!req.auth) return res.status(401).json({ error: 'Authentication required' });
  next();
}

export function requireAdmin(req, res, next) {
  if (!req.auth) return res.status(401).json({ error: 'Admin sign in required' });
  if (req.auth.role !== 'admin') return res.status(403).json({ error: 'Admin role required' });
  next();
}
