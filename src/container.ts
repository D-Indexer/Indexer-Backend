import type { Pool } from 'pg';
import type { AppDependencies, AppServices } from './app';
import { getApiDatabaseUrl, loadEnv, type AppEnv } from './config/env';
import { createPool } from './db/client';
import { createFeatureFlagService, type FeatureFlagService } from './featureFlags';
import { isCidDenylisted } from './services/cidDenylist';
import { createFolderService } from './services/folder';
import { ipfsServiceFromEnv } from './services/ipfs';
import { createPortfolioService } from './services/portfolio';
import { createTemplateService } from './services/template';
import { createLifecycle, type Lifecycle } from './shutdown';
import { createErrorReporter, type ErrorReporter } from './utils/errorReporter';

/**
 * The API's composition root.
 *
 * Besides the entrypoints (`server.ts`, `indexer/main.ts`) this is the only
 * module that turns environment variables into dependencies. Everything else
 * receives them explicitly, which makes it possible to build several
 * independently configured apps in one process.
 */
export interface Container {
  env: AppEnv;
  pool: Pool;
  services: AppServices;
  featureFlags: FeatureFlagService;
  lifecycle: Lifecycle;
  errorReporter: ErrorReporter;
}

/**
 * Builds the dependency graph from an explicit environment source. No
 * connection is opened until the first query.
 */
export function createContainer(source: NodeJS.ProcessEnv = process.env): Container {
  const env = loadEnv(source);
  const pool = createPool(getApiDatabaseUrl(env), env);

  return {
    env,
    pool,
    services: {
      folders: createFolderService({ db: pool }),
      portfolios: createPortfolioService({ db: pool }),
      templates: createTemplateService({ db: pool }),
      ipfs: ipfsServiceFromEnv(env),
      isCidDenylisted: (cid) => isCidDenylisted(cid, pool),
    },
    featureFlags: createFeatureFlagService({ db: pool }),
    lifecycle: createLifecycle(),
    errorReporter: createErrorReporter({
      environment: env.NODE_ENV,
      ...(env.ERROR_TRACKING_DSN === undefined ? {} : { dsn: env.ERROR_TRACKING_DSN }),
      ...(env.RELEASE_VERSION === undefined ? {} : { release: env.RELEASE_VERSION }),
    }),
  };
}

/** The part of the container that `createApp` consumes. */
export function toAppDeps(container: Container): AppDependencies {
  const { env, pool, services, featureFlags, lifecycle, errorReporter } = container;
  return { env, db: pool, services, featureFlags, lifecycle, errorReporter };
}
