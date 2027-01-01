import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';

dotenv.config();

// Production bypass guard — fail-loud startup assertion.
//
// TEST_BYPASS_ENABLED unlocks three dangerous behaviours:
//   1. /api/auth/dev-login (hard-coded test users + magic OTP 123456)
//   2. auto-approval of any newly-registered driver
//   3. dispatch radius of 99_999 km (worldwide offers to the nearest "driver")
//
// Combined with NODE_ENV=production these become a critical exposure. Rather
// than silently running with them enabled, we refuse to boot so the ops
// operator notices immediately. Staging environments that legitimately need
// these features should use NODE_ENV=staging or similar, not production.
if (process.env.NODE_ENV === 'production' && process.env.TEST_BYPASS_ENABLED === 'true') {
  // eslint-disable-next-line no-console
  console.error(
    '[FATAL] NODE_ENV=production with TEST_BYPASS_ENABLED=true is an unsafe ' +
    'combination — it exposes dev-login, auto-approves drivers, and removes ' +
    'the dispatch radius. Unset TEST_BYPASS_ENABLED or set NODE_ENV=staging.',
  );
  process.exit(1);
}

import { monitorReadiness } from './lib/readiness';
import { startDispatchPoller, startDataCleanupJob } from './dispatch/engine';

const app = express();
const PORT = Number(process.env.PORT ?? 3001);

// Security middleware
app.use(helmet());
const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean);
if (process.env.NODE_ENV === 'production' && (!origins.length || origins.includes('*'))) {
  console.error('[FATAL] Set ALLOWED_ORIGINS to the explicit web origins for this deployment.');
  process.exit(1);
}
const allowedOrigins = origins.length ? origins : '*';

app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PATCH'],
}));
app.use(express.json({ limit: '10kb' }));

const WAITLIST_MODE = process.env.WAITLIST_MODE === 'true';
const readiness = monitorReadiness(WAITLIST_MODE, () => {
  const poller = startDispatchPoller();
  const cleanup = startDataCleanupJob();
  return () => {
    clearInterval(poller);
    clearInterval(cleanup);
  };
});

// Both checks are local reads. A busy API must not starve a deployment probe.
app.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ status: 'ok', waitlistMode: WAITLIST_MODE });
});
app.get('/ready', (_req, res) => {
  const ok = readiness.ready();
  res.set('Cache-Control', 'no-store').status(ok ? 200 : 503)
    .json({ status: ok ? 'ready' : 'unavailable', waitlistMode: WAITLIST_MODE });
});

// Global rate limit: 100 req/min per IP
app.use(rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, slow down.' },
}));

// Strict rate limit for OTP routes: 5 req/15min per IP
export const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: 'Too many OTP requests. Try again in 15 minutes.' },
});


// ----------------------------------------------------------------
// P3: Backend waitlist-mode enforcement
//
// When WAITLIST_MODE=true the backend accepts only health and
// waitlist-signup requests.  All authenticated operational endpoints
// (auth, trips, drivers, riders, explore) return 503 so mobile
// clients that bypass the frontend gate still cannot use the API.
//
// Allowed in waitlist mode:
//   GET  /health
//   GET  /api/waitlist/count
//   POST /api/waitlist
//
// Blocked (503) in waitlist mode:
//   /api/auth/*  /api/trips/*  /api/drivers/*  /api/riders/*  /api/explore/*
// ----------------------------------------------------------------

if (WAITLIST_MODE) {
  console.log('[waitlist] WAITLIST_MODE=true — operational endpoints blocked');
  app.use(
    ['/api/auth', '/api/trips', '/api/drivers', '/api/riders', '/api/explore'],
    (_req, res) => {
      res.status(503).json({
        error: 'Wasel has not launched yet. Join the waitlist at /api/waitlist.',
      });
    },
  );
}

// Do not accept ride requests during a failed upgrade. The waitlist deployment
// has its own (read-only) readiness probe and never starts dispatch workers.
app.use('/api', (_req, res, next) => {
  if (!readiness.ready()) {
    return res.set('Retry-After', '3').status(503).json({ error: 'Service temporarily unavailable' });
  }
  next();
});

// Routes
import waitlistRouter  from './routes/waitlist';
import authRouter      from './routes/auth';
import estimateRouter  from './routes/estimate';
import tripsRouter     from './routes/trips';
import driversRouter   from './routes/drivers';
import ridersRouter    from './routes/riders';
import exploreRouter   from './routes/explore';

app.use('/api/waitlist',       waitlistRouter);
app.use('/api/auth',           authRouter);
// Estimate must be mounted BEFORE the trips router so Express does not
// mistake /api/trips/estimate for a trip ID param route.
app.use('/api/trips/estimate', estimateRouter);
app.use('/api/trips',          tripsRouter);
app.use('/api/drivers', driversRouter);
app.use('/api/riders',  ridersRouter);
app.use('/api/explore', exploreRouter);

// ----------------------------------------------------------------
const server = app.listen(PORT, process.env.BIND_ADDRESS || '0.0.0.0', () => {
  const address = server.address();
  if (address && typeof address === 'object') console.log(`Wasel backend running on port ${address.port}`);
  console.log(`Waitlist mode: ${WAITLIST_MODE}`);
});

// Drain outstanding HTTP calls in both modes. Bound the drain if an upstream
// request is stuck. Background job recovery uses the database on restart.
function shutdown() {
  readiness.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

export default app;
