#!/usr/bin/env bash
set -euo pipefail

script="$(dirname "$0")/notify-workflow-failure.sh"
calls=()
existing_issue=
gh() {
  if [[ "$1 $2" == "issue list" ]]; then
    printf '%s' "$existing_issue"
  else
    calls+=("$*")
  fi
}
run_notification() {
  set -- "$1" "$2"
  source "$script"
}

existing_issue=42
run_notification "Workflow failed: test" "run URL"
[[ "${calls[0]}" == "issue comment 42 --body run URL" ]]

calls=()
existing_issue=
run_notification "Workflow failed: test" "run URL"
[[ "${calls[0]}" == "issue create --title Workflow failed: test --body run URL" ]]

echo "workflow failure notifications deduplicate open issues"
