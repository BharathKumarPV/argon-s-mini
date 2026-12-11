/**
 * Express app factory. Kept separate from index.ts (which listens and schedules cron jobs)
 * so the same app can be used by tests and by a serverless entry point.
 */
import 'express-async-errors';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

import { createAuthRouter } from './routes/auth';
import { createPaymentsRouter } from './routes/payments';
import marketsRouter from './routes/markets';
import commoditiesRouter from './routes/commodities';
import pricesRouter from './routes/prices';
import marketplaceRouter from './routes/marketplace';
import ordersRouter from './routes/orders';
import trackingRouter from './routes/tracking';
import alertsRouter from './routes/alerts';
import adminRouter from './routes/admin';
import dashboardRouter from './routes/dashboard';
import reviewsRouter from './routes/reviews';
import addressesRouter from './routes/addresses';
import mapsRouter from './routes/maps';
import cartRouter from './routes/cart';
import checkoutRouter from './routes/checkout';
import riderRouter from './routes/rider';
import returnsRouter from './routes/returns';
import supportRouter from './routes/support';
import mediaRouter from './routes/media';

import { dataGovProvider } from './services/dataGovProvider';
import { processPaymentWebhook } from './services/paymentService';
import { prisma } from './lib/prisma';
import { isDatabaseUnavailableError } from './lib/dbConfig';
import { getJwtSecret, numEnv, resolveCorsOrigins } from './config/env';

export async function checkHealth() {
  const started = Date.now();
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { ok: true, latencyMs: Date.now() - started };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - started, error: (e as Error).message.slice(0, 200) };
  }
}

export function createApp(env?: NodeJS.ProcessEnv) {
  const activeEnv = env ?? process.env;
  getJwtSecret();

  const app = express();
  const trustProxyRaw = activeEnv.TRUST_PROXY !== undefined ? activeEnv.TRUST_PROXY.trim() : '1';
  if (trustProxyRaw && trustProxyRaw !== 'false' && trustProxyRaw !== '0') {
    app.set('trust proxy', Number(trustProxyRaw) || trustProxyRaw);
  }

  app.use(
    helmet({
      frameguard: false,
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          frameAncestors: ['*'],
          scriptSrc: [
            "'self'",
            'https://accounts.google.com',
            'https://checkout.razorpay.com',
            'https://maps.googleapis.com',
            'https://*.googleapis.com',
            'https://*.gstatic.com',
          ],
          frameSrc: [
            "'self'",
            'https://accounts.google.com',
            'https://api.razorpay.com',
            'https://checkout.razorpay.com',
            'https://*.google.com',
            'https://*.googleapis.com',
          ],
          workerSrc: ["'self'", 'blob:'],
          childSrc: ["'self'", 'blob:'],
          connectSrc: [
            "'self'",
            'ws:',
            'wss:',
            'https://accounts.google.com',
            'https://api.razorpay.com',
            'https://lumberjack.razorpay.com',
            'https://maps.googleapis.com',
            'https://*.googleapis.com',
            'https://*.google.com',
            'https://*.gstatic.com',
            'https://tile.openstreetmap.org',
            'https://*.tile.openstreetmap.org',
            'https://*.basemaps.cartocdn.com',
          ],
          styleSrc: [
            "'self'",
            "'unsafe-inline'",
            'https://unpkg.com',
            'https://accounts.google.com',
            'https://fonts.googleapis.com',
            'https://*.googleapis.com',
            'https://*.gstatic.com',
          ],
          imgSrc: [
            "'self'",
            'data:',
            'blob:',
            'https://maps.googleapis.com',
            'https://*.googleapis.com',
            'https://*.gstatic.com',
            'https://*.google.com',
            'https://*.ggpht.com',
            'https://tile.openstreetmap.org',
            'https://*.tile.openstreetmap.org',
            'https://*.basemaps.cartocdn.com',
            'https://*.googleusercontent.com',
            'https://unpkg.com',
          ],
          fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://*.gstatic.com'],
        },
      },
    })
  );

  const origins = resolveCorsOrigins(activeEnv);
  app.use(
    cors({
      origin: (origin, cb) => {
        if (!origin || origins.includes(origin)) return cb(null, true);
        return cb(null, false);
      },
      credentials: true,
    })
  );
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );
  app.use(express.urlencoded({ extended: true }));

  const authLimiter = rateLimit({
    windowMs: numEnv('AUTH_RATE_LIMIT_WINDOW_MIN', 15, activeEnv) * 60_000,
    limit: numEnv('AUTH_RATE_LIMIT_MAX', 20, activeEnv),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, forwardedHeader: false },
    message: { error: 'Too many attempts. Please try again later.' },
  });
  app.use('/api/auth/login', authLimiter);
  app.use('/api/auth/register', authLimiter);
  app.use('/api/auth/google', authLimiter);
  app.use('/api/auth/google/complete', authLimiter);
  app.use('/api/auth/otp', authLimiter);

  const mapsLimiter = rateLimit({
    windowMs: 60_000,
    limit: numEnv('MAPS_RATE_LIMIT_PER_MIN', 60, activeEnv),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    validate: { xForwardedForHeader: false, forwardedHeader: false },
    message: { error: 'Too many map lookup requests. Please wait a moment.' },
  });
  app.use('/api/maps', mapsLimiter);

  const health = async (_req: express.Request, res: express.Response) => {
    const db = await checkHealth();
    res.status(db.ok ? 200 : 503).json({
      status: db.ok ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      db,
      apiConfigured: dataGovProvider.isConfigured(),
    });
  };
  app.get('/health', health);
  app.get('/api/health', health);

  app.use('/api/auth', createAuthRouter(env));
  app.use('/api/payments', createPaymentsRouter(env));
  app.post('/api/webhooks/razorpay', async (req: express.Request & { rawBody?: string }, res) => {
    const sig = req.header('x-razorpay-signature') ?? req.header('x-kc-payment-signature');
    const eventId = req.header('x-razorpay-event-id') ?? req.header('x-kc-event-id');
    const rawBody = req.rawBody ?? JSON.stringify(req.body ?? {});
    const result = await processPaymentWebhook(rawBody, sig, req.body, env, eventId);
    res.json(result);
  });

  app.use('/api/addresses', addressesRouter);
  app.use('/api/maps', mapsRouter);
  app.use('/api/cart', cartRouter);
  app.use('/api/checkout', checkoutRouter);
  app.use('/api/rider', riderRouter);
  app.use('/api/returns', returnsRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/media', mediaRouter);
  app.use('/api/markets', marketsRouter);
  app.use('/api/commodities', commoditiesRouter);
  app.use('/api/prices', pricesRouter);
  app.use('/api/marketplace', marketplaceRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/alerts', alertsRouter);
  app.use('/api/reviews', reviewsRouter);
  app.use('/api/admin', adminRouter);
  app.use('/api/dashboard', dashboardRouter);

  if (activeEnv.SERVE_FRONTEND === 'true' && !activeEnv.VERCEL && !activeEnv.AWS_LAMBDA_FUNCTION_NAME) {
    const distDir = path.resolve(__dirname, '..', '..', ['frontend', 'dist'].join(path.sep));
    const indexHtml = path.join(distDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      app.use(
        '/assets',
        express.static(path.join(distDir, 'assets'), {
          maxAge: '1y',
          immutable: true,
        })
      );
      app.use(
        express.static(distDir, {
          setHeaders: (res, filePath) => {
            if (filePath.endsWith('index.html')) {
              res.setHeader('Cache-Control', 'no-cache');
            }
          },
        })
      );
      app.get('*', (req, res, next) => {
        if (req.path === '/api' || req.path.startsWith('/api/')) return next();
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(indexHtml);
      });
    }
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'Route not found' });
  });

  app.use((err: Error & { status?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err.status && err.status >= 400 && err.status < 500) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    if (isDatabaseUnavailableError(err)) {
      console.error('[DB Unavailable]', err.code ?? err.name, err.message);
      res.status(503).json({
        error: 'Database is temporarily unavailable. Please try again in a moment.',
        code: 'DB_UNAVAILABLE',
      });
      return;
    }
    console.error('[Error]', err.message);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
