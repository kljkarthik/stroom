import express from 'express';
import cors from 'cors';
import path from 'path';
import { config, validateEnvironment } from './config/env';
import { initDatabase } from './db/database';
import { getDatabaseAdapter, getActiveDriver } from './db/adapter';
import { securityHeaders, globalErrorHandler, createJsonPayloadLimit } from './middleware/security';
import { originProxyAuthMiddleware } from './middleware/originProxyAuth';
import { initServerMonitoring, isServerMonitoringEnabled } from './services/monitoringService';
import authRouter from './routes/auth';
import onboardingRouter from './routes/onboarding';
import discoveryRouter from './routes/discovery';
import preferencesRouter from './routes/preferences';
import adminRouter from './routes/admin';
import eventsRouter from './routes/events';
import passesRouter from './routes/passes';
import partnersRouter from './routes/partners';
import communitiesRouter from './routes/communities';
import contactRouter from './routes/contact';
import uploadRouter from './routes/upload';

validateEnvironment();
initServerMonitoring();

const app = express();
const PORT = config.port;

// Security hardening headers & Express fingerprinting removal
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeaders);

// Origin-aware CORS policy
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true); // Server-to-server, curl, native webviews
      if (!config.isProduction) return callback(null, true);
      if (config.allowedOrigins.length > 0 && config.allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS policy'));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '1mb' }));

// Initialize SQLite database and seed initial data (SQLite driver only)
if (getActiveDriver() === 'sqlite') {
  initDatabase();
} else {
  // Ensure critical tables exist on PostgreSQL deployments
  (async () => {
    try {
      const adapter = getDatabaseAdapter();
      await adapter.execute(`
        CREATE TABLE IF NOT EXISTS event_submissions (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          organizer_name TEXT NOT NULL,
          organizer_email TEXT NOT NULL,
          organizer_phone TEXT NOT NULL,
          organization_name TEXT,
          title TEXT NOT NULL,
          category TEXT NOT NULL,
          short_description TEXT NOT NULL,
          detailed_description TEXT NOT NULL,
          format TEXT NOT NULL DEFAULT 'Physical',
          city TEXT NOT NULL,
          venue TEXT,
          proposed_date TEXT NOT NULL,
          start_time TEXT NOT NULL,
          end_time TEXT,
          expected_capacity INTEGER NOT NULL,
          age_group TEXT,
          cover_image_url TEXT,
          additional_images_json TEXT,
          estimated_budget TEXT,
          ticketing_details TEXT,
          sponsorship_requirements TEXT,
          additional_notes TEXT,
          status TEXT NOT NULL DEFAULT 'PENDING',
          admin_notes TEXT,
          reviewed_by TEXT,
          reviewed_at TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      // Check non-blocking catalog first so already-migrated DBs never acquire ACCESS EXCLUSIVE locks on `users`
      const tvCol = await adapter.queryOne<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'token_version'`
      );
      if (!tvCol) {
        await adapter.transaction(async (tx) => {
          await tx.execute(`SET LOCAL lock_timeout = '3000ms'`);
          await tx.execute(`ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0`);
        });
      }
      console.log('[DB] PostgreSQL schema verified successfully');
    } catch (err: any) {
      console.warn('[DB] PostgreSQL schema check warning:', err?.message || err);
    }
  })();
}

// Health Check (verifies live database connectivity & operational status)
app.get('/api/health', async (req, res) => {
  try {
    const adapter = getDatabaseAdapter();
    const ok = await adapter.ping();
    if (!ok) {
      return res.status(503).json({ status: 'degraded', database: 'unreachable', timestamp: new Date().toISOString() });
    }
    return res.json({
      status: 'ok',
      app: 'STROOM Event Discovery & Community Platform API',
      version: '2.0.0',
      environment: config.nodeEnv,
      database: 'connected',
      integrations: {
        paymentGatewayConfigured: Boolean(process.env.RAZORPAY_KEY_ID || process.env.STRIPE_SECRET_KEY),
        emailProviderConfigured: Boolean(process.env.SMTP_HOST || process.env.RESEND_API_KEY),
        cloudinaryConfigured: config.isCloudinaryConfigured,
        mediaStorage: config.isCloudinaryConfigured ? 'cloudinary' : 'external_url_references',
        errorMonitoringConfigured: isServerMonitoringEnabled(),
      },
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(503).json({
      status: 'error',
      database: 'failed',
      timestamp: new Date().toISOString(),
    });
  }
});

// API Routes
app.use('/api/auth', createJsonPayloadLimit(64 * 1024, 'Auth'), originProxyAuthMiddleware, authRouter);
app.use('/api/onboarding', createJsonPayloadLimit(128 * 1024, 'Onboarding'), onboardingRouter);
app.use('/api/discovery', discoveryRouter);
app.use('/api/users', createJsonPayloadLimit(128 * 1024, 'User Preferences'), preferencesRouter);
app.use('/api/admin', adminRouter);
app.use('/api/events', createJsonPayloadLimit(256 * 1024, 'Events'), eventsRouter);
app.use('/api/passes', passesRouter);
app.use('/api/partners', createJsonPayloadLimit(256 * 1024, 'Partners'), partnersRouter);
app.use('/api/communities', communitiesRouter);
app.use('/api/contact', createJsonPayloadLimit(64 * 1024, 'Contact'), contactRouter);
app.use('/api/upload', uploadRouter);

// Decommissioned Auction Arena route handler
app.use('/api/auctions', (req, res) => {
  return res.status(404).json({
    error: 'Auction Arena has been decommissioned. Please visit /api/events for active experiences.',
  });
});

// Serve static frontend in production
const clientDistPath = path.resolve(process.cwd(), 'dist');
app.use(express.static(clientDistPath));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) {
    return next();
  }
  const indexPath = path.join(clientDistPath, 'index.html');
  res.sendFile(indexPath, (err) => {
    if (err) {
      res.status(404).send('Not Found');
    }
  });
});

app.use(globalErrorHandler);

if (process.env.NODE_ENV !== 'test') {
  app.listen(Number(PORT), '0.0.0.0', () => {
    console.log(`[STROOM Server] Running on http://localhost:${PORT}`);
  });
}

export default app;
