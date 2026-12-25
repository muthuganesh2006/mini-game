export function notFoundHandler(req, res) {
  return res.status(404).json({ error: 'Not found' });
}

export function createErrorHandler({ mongoClient }) {
  return (error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof SyntaxError && 'body' in error) return res.status(400).json({ error: 'Invalid JSON' });
    if (error.type === 'entity.too.large') return res.status(413).json({ error: 'Request body is too large' });
    if (error.code === 'INVALID_GAME_RUN') return res.status(409).json({ error: error.message });
    if (mongoClient && (error.name?.includes('Mongo') || error.name?.includes('MongoServer'))) {
      console.error('MongoDB request failed', error.name, error.code || '');
      if (error.code === 11000) return res.status(409).json({ error: 'Conflicting database record' });
      return res.status(503).json({ error: 'Database operation failed. Please try again.' });
    }
    console.error('Request failed', error.name || 'Error');
    return res.status(500).json({ error: 'Internal server error' });
  };
}
