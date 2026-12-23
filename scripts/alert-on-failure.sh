#!/usr/bin/env bash
# Opens or updates a single tracking issue when a scheduled workflow fails,
# deduplicated by workflow name (issue #326). Nobody was being notified when
# nightly-testnet.yml or canary.yml went red, so the failures went unnoticed.
#
# Usage: WORKFLOW_NAME=... RUN_URL=... GH_REPO=... alert-on-failure.sh
# Requires: gh CLI authenticated with `issues: write`.
set -euo pipefail

: "${WORKFLOW_NAME:?WORKFLOW_NAME is required}"
: "${RUN_URL:?RUN_URL is required}"
: "${GH_REPO:?GH_REPO is required}"

label="scheduled-failure"
title="[ALERT] ${WORKFLOW_NAME} is failing"

gh label create "$label" --repo "$GH_REPO" --color B60205 \
  --description "Opened automatically by a scheduled workflow failure." 2>/dev/null || true

existing=$(gh issue list --repo "$GH_REPO" --label "$label" --state open \
  --search "in:title \"${title}\"" --json number,title --jq \
  ".[] | select(.title == \"${title}\") | .number" | head -n1)

body=$(cat <<EOF
The scheduled workflow **${WORKFLOW_NAME}** failed.

- Run: ${RUN_URL}
- Detected at: $(date -u +"%Y-%m-%dT%H:%M:%SZ")

This issue is deduplicated by workflow name: a new failure of the same
workflow reopens and comments on this issue instead of creating a new one.
Closing it is safe once the workflow is green again; it will reopen on the
next failure.
EOF
)

if [ -n "$existing" ]; then
  gh issue comment "$existing" --repo "$GH_REPO" --body "$body"
  gh issue reopen "$existing" --repo "$GH_REPO" 2>/dev/null || true
  echo "Updated existing tracking issue #$existing"
else
  gh issue create --repo "$GH_REPO" --title "$title" --label "$label" --body "$body"
  echo "Opened a new tracking issue"
fi
