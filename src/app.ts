import express from 'express';
import cors from 'cors';
import folderRoutes from './routes/folder.routes';
import templateRoutes from './routes/template.routes';
import uploadRoutes from './routes/upload.routes';
import portfolioRoutes from './routes/portfolio.routes';
import healthRoutes from './routes/health.routes';
import eventRoutes from './routes/event.routes';
import changesRoutes from './routes/changes.routes';
import streamRoutes from './routes/stream.routes';
import federationRoutes from './routes/federation.routes';
import nftRoutes from './routes/nft.routes';
import ipfsRoutes from './routes/ipfs.routes';
import stellarTomlRoutes from './routes/stellarToml.routes';
import { errorHandler } from './middleware/errorHandler';
import { multerErrorHandler } from './middleware/multerErrorHandler';
import { notFoundHandler } from './middleware/notFound';
import { requestId } from './middleware/requestId';
import { securityHeaders } from './middleware/securityHeaders';
import { AppEnv } from './config/env';
import { requireFeature } from './featureFlags';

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

export function createApp(env: AppEnv) {
  const app = express();

  app.disable('x-powered-by');
  app.use(requestId);
  app.use(securityHeaders);
  app.use(cors({ origin: corsOrigin(env) }));
  app.use(express.json({ limit: env.REQUEST_BODY_LIMIT }));

  app.get('/', (_req, res) => {
    res.json({
      name: 'D-Indexer-Backend',
      status: 'ok',
      docs: '/health',
    });
  });

  // Core routes — always enabled
  app.use('/folders', folderRoutes);
  app.use('/templates', templateRoutes);
  app.use('/portfolios', portfolioRoutes);
  app.use('/upload', uploadRoutes);
  app.use('/health', healthRoutes);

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
  app.use(errorHandler);

  return app;
}
