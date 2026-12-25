import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
export const sessionCookie = 'holo_session';
export const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000;

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function tokenMatches(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return { salt, hash: Buffer.from(derived).toString('hex') };
}

export async function passwordMatches(password, stored) {
  if (!stored?.salt || !stored?.hash || !/^[a-f\d]{128}$/i.test(stored.hash)) return false;
  const candidate = await hashPassword(password, stored.salt);
  return tokenMatches(candidate.hash, stored.hash);
}

export function cookieOptions(production = process.env.NODE_ENV === 'production') {
  return { httpOnly: true, secure: production, sameSite: production ? 'none' : 'strict', path: '/', maxAge: sessionLifetimeMs };
}

export function cookieToken(req) {
  const cookieHeader = req.headers.cookie || '';
  const match = cookieHeader.match(/(?:^|;\s*)holo_session=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : '';
}

export function publicProfile(profile) {
  const { passwordHash, ...safe } = profile;
  return safe;
}
