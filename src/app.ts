import { bodyGuard, jsonBodyErrorHandler, verifyJsonBody } from './middleware/bodyGuard';
import express, { type Express, type RequestHandler } from 'express';
import cors from 'cors';
import type { Pool } from 'pg';
import { warnIfTrustProxyUnset, type AppEnv } from './config/env';
import type { FeatureFlagService } from './featureFlags';
import { createErrorHandler } from './middleware/errorHandler';
import { dbLoadShedding } from './middleware/loadShedding';
import { multerErrorHandler } from './middleware/multerErrorHandler';
import { networkMiddleware } from './middleware/network';
import { notFoundHandler } from './middleware/notFound';
import { createOverloadMiddleware } from './middleware/overload';
import { requestId } from './middleware/requestId';
import { securityHeaders } from './middleware/securityHeaders';
import { createFolderRoutes } from './routes/folder.routes';
import { createHealthRoutes } from './routes/health.routes';
import { createPortfolioRoutes } from './routes/portfolio.routes';
import { createTemplateRoutes } from './routes/template.routes';
import { createUploadRoutes } from './routes/upload.routes';
import type { FolderService } from './services/folder';
import type { IpfsService } from './services/ipfs';
import type { PortfolioService } from './services/portfolio';
import type { TemplateService } from './services/template';
import type { Lifecycle } from './shutdown';
import type { ErrorReporter } from './utils/errorReporter';
import { logger } from './utils/logger';

/** The domain services behind the HTTP routes. */
export interface AppServices {
  folders: FolderService;
  portfolios: PortfolioService;
  templates: TemplateService;
  ipfs: IpfsService;
  /** Whether a takedown entry exists for a CID. */
  isCidDenylisted: (cid: string) => Promise<boolean>;
}

/**
 * Dependencies required to build the HTTP app. Everything is passed in
 * explicitly so this module can be imported without touching `process.env`
 * or opening any I/O, and two apps in one process share no state.
 */
export interface AppDependencies {
  env: AppEnv;
  db: Pool;
  services: AppServices;
  featureFlags: Pick<FeatureFlagService, 'isEnabled'>;
  /** Shutdown state and in-flight tracking; the entrypoint drains through the same instance. */
  lifecycle: Lifecycle;
  /** Receives unexpected errors. Defaults to a no-op. */
  errorReporter?: ErrorReporter;
}

/** Feature flag gating each gated route group. */
const ROUTE_FLAGS = {
  uploads: 'uploads',
} as const;

export type FeatureFlagKey = (typeof ROUTE_FLAGS)[keyof typeof ROUTE_FLAGS];

/**
 * Builds middleware that rejects requests with 503 when the given feature flag
 * is disabled. The flag is evaluated per request (the service caches reads).
 */
export function requireFeature(
  featureFlags: Pick<FeatureFlagService, 'isEnabled'>,
  flag: FeatureFlagKey
): RequestHandler {
  return (_req, res, next) => {
    featureFlags
      .isEnabled(flag)
      .then((enabled) => {
        if (enabled) {
          next();
          return;
        }
        res.status(503).json({
          error: 'Service Unavailable',
          message: `The '${flag}' feature is currently disabled.`,
          feature: flag,
        });
      })
      .catch(next);
  };
}

/**
 * CORS_ORIGIN: comma-separated allow-list, or `*` for any origin. Unset allows
 * any origin outside production; production requires it (see config/env.ts).
 */
export function corsOrigin(env: Pick<AppEnv, 'CORS_ORIGIN'>): cors.CorsOptions['origin'] {
  if (!env.CORS_ORIGIN || env.CORS_ORIGIN.trim() === '*') return true;

  const allowed = env.CORS_ORIGIN.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (allowed.length === 0) return false;
  return allowed;
}

export function createApp(deps: AppDependencies): Express {
  const { env, db, services, featureFlags, lifecycle } = deps;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);
  warnIfTrustProxyUnset(env);

  app.use(requestId);
  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      logger.info('Request', {
        requestId: req.id,
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        ip: req.ip,
        durationMs: Date.now() - startedAt,
      });
    });
    next();
  });
  // Before every router, so no response escapes in-flight tracking.
  app.use(lifecycle.middleware);
  app.use(securityHeaders);
  app.use(cors({ origin: corsOrigin(env) }));
  // #366 – reject oversized nesting and prototype-polluting keys before any
  // Zod/recursive validator sees the body, and flatten polluted query strings.
  app.use(express.json({ limit: env.REQUEST_BODY_LIMIT, verify: verifyJsonBody }));
  app.use(jsonBodyErrorHandler);
  app.use(bodyGuard);
  const defaultNetworkPassphrase = env.API_NETWORK_DEFAULT || env.STELLAR_NETWORK_PASSPHRASE;
  app.use(networkMiddleware(defaultNetworkPassphrase));

  // Probes are mounted before load shedding: a busy pod must not look dead.
  app.use('/health', createHealthRoutes({ db, ipfs: services.ipfs, lifecycle, env }));

  // #188 – Shed load when event-loop lag is high.
  const overload = createOverloadMiddleware(env);
  lifecycle.signal.addEventListener('abort', overload.stop, { once: true });
  app.use(overload.middleware);

  // #187 – Shed load when the DB pool is saturated.
  app.use(dbLoadShedding(db, env));

  app.get('/', (_req, res) => {
    res.json({
      name: 'D-Indexer-Backend',
      status: 'ok',
      docs: '/health',
    });
  });

  app.use('/folders', createFolderRoutes({ folders: services.folders, cachePolicy: env }));
  app.use('/templates', createTemplateRoutes({ templates: services.templates, cachePolicy: env }));
  app.use(
    '/portfolios',
    createPortfolioRoutes({ portfolios: services.portfolios, ipfs: services.ipfs, cachePolicy: env })
  );
  app.use(
    '/upload',
    requireFeature(featureFlags, ROUTE_FLAGS.uploads),
    createUploadRoutes({
      ipfs: services.ipfs,
      isCidDenylisted: services.isCidDenylisted,
      limits: () => env,
      maxConcurrent: env.UPLOAD_MAX_CONCURRENT,
    })
  );

  // Event & change routes — always enabled
  app.use('/events', eventRoutes);
  app.use('/changes', changesRoutes);
  app.use('/nft', nftRoutes);
  app.use('/federation', federationRoutes);
  app.use('/ipfs', ipfsRoutes);

  // SSE stream — gated by FEATURE_SSE
  app.use('/stream', requireFeature('sse'), streamRoutes);

  // Stellar federation TOML — mounted at /.well-known/
  app.use('/.well-known', stellarTomlRoutes);

  app.use(notFoundHandler);
  app.use(multerErrorHandler);
  app.use(createErrorHandler(deps.errorReporter));

  return app;
}
