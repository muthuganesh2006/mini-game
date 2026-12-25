import { hashToken } from '../security.js';

export function createAuthRateLimiter({ mongoClient, store, maxAttempts = 12, windowMs = 15 * 60 * 1000 }) {
  const localAttempts = new Map();
  return async (req, res, next) => {
    try {
      const now = Date.now();
      const address = req.ip || req.socket.remoteAddress || 'unknown';
      const key = hashToken(address);
      let count;
      if (mongoClient) count = await store.consumeAuthAttempt(key, now, windowMs);
      else {
        let record = localAttempts.get(key);
        if (!record || now - record.startedAt >= windowMs) record = { startedAt: now, count: 0 };
        record.count++;
        localAttempts.set(key, record);
        count = record.count;
        if (localAttempts.size > 10_000) {
          for (const [entry, item] of localAttempts) if (now - item.startedAt >= windowMs) localAttempts.delete(entry);
        }
      }
      if (count > maxAttempts) return res.status(429).json({ error: 'Too many authentication attempts. Try again later.' });
      next();
    } catch (error) { next(error); }
  };
}
