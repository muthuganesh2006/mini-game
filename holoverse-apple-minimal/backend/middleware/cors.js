export function createCorsMiddleware(configuredOrigins) {
  const origins = configuredOrigins.map(value => new URL(value).origin);
  return (req, res, next) => {
    const origin = req.get('origin');
    if (!origin) return next();
    if (!origins.includes(origin)) return res.status(403).json({ error: 'Origin is not allowed' });
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Credentials', 'true');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.vary('Origin');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  };
}
