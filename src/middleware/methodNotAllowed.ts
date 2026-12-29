import type { Router, RequestHandler } from 'express';

/**
 * Answers 405 with an `Allow` header when a path exists on `router` but not for
 * the request's method.
 *
 * Usage: call `attachMethodNotAllowed(router)` after all routes are defined.
 */
export function attachMethodNotAllowed(router: Router): void {
  const methodsByPath = new Map<string, Set<string>>();
  for (const { route } of router.stack) {
    if (!route) continue;
    const methods = methodsByPath.get(route.path) ?? new Set<string>();
    for (const layer of route.stack) methods.add(layer.method.toUpperCase());
    methodsByPath.set(route.path, methods);
  }

  for (const [path, methods] of methodsByPath) {
    // GET implies HEAD
    if (methods.has('GET')) methods.add('HEAD');
    const allow = [...methods].sort().join(', ');
    const handler: RequestHandler = (req, res) => {
      res.setHeader('Allow', allow);
      res.status(405).json({
        error: `Method ${req.method} is not allowed on ${req.baseUrl}${req.path}`,
        allow,
        requestId: req.id,
      });
    };
    router.all(path, handler);
  }
}
