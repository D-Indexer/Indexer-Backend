import { RequestHandler } from 'express';

/**
 * Feature-flag keys for route groups that can be disabled at runtime.
 * graphql is intentionally excluded: no GraphQL server is wired up yet.
 */
export const ROUTE_FLAGS = {
  bundles: 'FEATURE_BUNDLES',
  webhooks: 'FEATURE_WEBHOOKS',
  sse: 'FEATURE_SSE',
} as const;

export type RouteFlagKey = keyof typeof ROUTE_FLAGS;

/**
 * Returns true when the env var for the given flag is set to '1' or 'true'.
 * Defaults to enabled when the var is unset, so operators must explicitly
 * disable a feature rather than explicitly enable it.
 */
export function isFeatureEnabled(flag: string): boolean {
  const val = process.env[flag];
  if (val === undefined || val === null) return true;
  return val === '1' || val.toLowerCase() === 'true';
}

/**
 * Express middleware that blocks a route group when its flag is disabled.
 * Responds with 503 and a JSON body: { "error": "...", "feature": "<flag>" }.
 */
export function requireFeature(flagKey: RouteFlagKey): RequestHandler {
  const flag = ROUTE_FLAGS[flagKey];
  return (_req, res, next) => {
    if (isFeatureEnabled(flag)) {
      next();
    } else {
      res.status(503).json({
        error: `Feature '${flagKey}' is currently disabled`,
        feature: flagKey,
      });
    }
  };
}
