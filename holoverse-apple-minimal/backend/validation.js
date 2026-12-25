export const gameIds = new Set(['fruit', 'racer', 'space', 'basket', 'archer', 'bubble', 'brick', 'sky', 'blade', 'bowling']);

export function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function validUsername(value) {
  return /^[a-z0-9_-]{3,32}$/.test(value);
}

export function validatePassword(value) {
  return typeof value === 'string' && value.length >= 10 && value.length <= 128;
}

export function validAccent(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

export function validClientRequestId(value) {
  return value === undefined || (typeof value === 'string' && /^[a-z0-9_-]{16,64}$/i.test(value));
}

export function validGameRunId(value) {
  return value === undefined || (typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value));
}

export function validateScorePayload({ gameId, score, durationSeconds = 0 }) {
  return gameIds.has(gameId)
    && Number.isSafeInteger(score)
    && score >= 0
    && score <= 1_000_000_000
    && Number.isFinite(durationSeconds)
    && durationSeconds >= 0
    && durationSeconds <= 3600;
}
