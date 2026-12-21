import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { initDb, UPLOAD_DIR, get, now } from './db.js';
import { attachUser } from './auth.js';
import { HttpError, rateLimit, clientIp } from './util.js';
import authRoutes from './routes/auth.js';
import userRoutes from './routes/users.js';
import searchRoutes from './routes/search.js';
import hotelRoutes from './routes/hotels.js';
import restaurantRoutes from './routes/restaurants.js';
import businessRoutes from './routes/businesses.js';
import socialRoutes from './routes/social.js';
import adminRoutes from './routes/admin.js';
import metaRoutes from './routes/meta.js';

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DIST = path.resolve(process.cwd(), 'dist');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://*.basemaps.cartocdn.com https://maps.googleapis.com https://*.ggpht.com https://*.googleusercontent.com",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' https://*.googletagmanager.com https://maps.googleapis.com",
      "connect-src 'self' https://router.project-osrm.org https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com https://places.googleapis.com https://maps.googleapis.com",
      'font-src \'self\' data:',
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  );
  next();
});

// Uploaded images (public, immutable filenames)
app.use('/uploads', express.static(UPLOAD_DIR, { index: false, maxAge: '30d', fallthrough: true }));

app.use(express.json({ limit: '5mb' }));
app.use(attachUser);

app.use('/api', (req, res, next) => {
  const ip = clientIp(req) || 'unknown';
  try {
    rateLimit(`api:${ip}`, 1500, 5 * 60_000);
    next();
  } catch (err) {
    next(err);
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/hotels', hotelRoutes);
app.use('/api/restaurants', restaurantRoutes);
app.use('/api/businesses', businessRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api', socialRoutes);
app.use('/api', metaRoutes);

app.use('/api', (req, _res, next) => next(new HttpError(404, 'API endpoint not found')));

// Built client
if (fs.existsSync(path.join(DIST, 'index.html'))) {
  app.use(express.static(DIST, { index: false, maxAge: '1h', etag: true }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
    if (path.extname(req.path)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(DIST, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.status(503).type('text/plain').send('AK FIND client has not been built yet. Run "npm run build" first.');
  });
}

app.use((req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found' });
  res.status(404).json({ error: 'Not found' });
});

/* eslint-disable-next-line no-unused-vars */
app.use((err, req, res, _next) => {
  if (res.headersSent) return;
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  if (err?.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'File too large' });
  }
  console.error('[AK FIND] Unhandled error:', err);
  if (req.path.startsWith('/api')) {
    return res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
  }
  res.status(500).type('text/plain').send('Something went wrong. Please try again.');
});

async function start() {
  await initDb();
  app.listen(PORT, HOST, () => {
    console.log(`[AK FIND] ${get('SELECT value FROM platform_settings WHERE key = ?', ['site_name'])?.value || 'AK FIND'} server listening on http://${HOST}:${PORT} (${now()})`);
  });
}

start().catch((err) => {
  console.error('[AK FIND] Startup failed:', err);
  process.exit(1);
});

export default app;
