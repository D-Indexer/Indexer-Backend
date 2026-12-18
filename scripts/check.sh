#!/usr/bin/env sh
# Run the same checks as CI (minus the Docker build): typecheck, lint, test, bundle build.
set -eu

# Run the root check (which fans out to every workspace) and the root build.
npm run check
npm run build

# Explicitly run typecheck, lint and test per workspace so failures are
# attributed to the owning package and each package's own dependency set
# is exercised in isolation.
for pkg in packages/*; do
  if [ -f "$pkg/package.json" ]; then
    echo "==> $pkg"
    npm run --workspace "$pkg" --if-present typecheck
    npm run --workspace "$pkg" --if-present lint
    npm run --workspace "$pkg" --if-present test
  fi
done