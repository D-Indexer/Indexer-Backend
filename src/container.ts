/**
 * Composition root. Assembles all services from explicit dependencies so that
 * routers and controllers never construct their own pool or RPC client, and
 * tests can inject fakes through the factory types.
 */

import pool from './db/client';
import { createRpcClient, EventSource } from './indexer/rpc';
import { createFolderService, FolderService } from './services/folder';
import { createPortfolioService, PortfolioService } from './services/portfolio';
import { createTemplateService, TemplateService } from './services/template';
import { AppEnv } from './config/env';

export type Container = {
  folder: FolderService;
  portfolio: PortfolioService;
  template: TemplateService;
  rpc: EventSource;
};

export function createContainer(env: AppEnv): Container {
  const rpc = createRpcClient({
    url: env.STELLAR_RPC_URL,
    timeoutMs: env.STELLAR_RPC_TIMEOUT_MS,
  });

  return {
    folder: createFolderService({ db: pool }),
    portfolio: createPortfolioService({ db: pool }),
    template: createTemplateService({ db: pool }),
    rpc,
  };
}
