import { Router } from 'express';

export default function createShuttlsRouter(store) {
  const router = Router();
  router.get('/', async (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    try {
      const snapshot = await store?.readSnapshot();
      if (snapshot == null) return res.status(503).json({ error: 'Shuttls data is not available yet.' });
      if (snapshot.schemaVersion !== 1 || !Number.isFinite(Date.parse(snapshot.fetchedAt))
        || !snapshot.data || typeof snapshot.data !== 'object' || Array.isArray(snapshot.data)) {
        throw new Error('The saved Shuttls snapshot is invalid.');
      }
      res.json({ schemaVersion: snapshot.schemaVersion, fetchedAt: snapshot.fetchedAt, data: snapshot.data });
    } catch (error) {
      next(error);
    }
  });
  return router;
}
