#!/usr/bin/env bash
set -euo pipefail

title=${1:?issue title required}
body=${2:?issue body required}
issue=$(gh issue list --state open --search "$title in:title" --json number --jq '.[0].number // empty')

if [[ -n "$issue" ]]; then
  gh issue comment "$issue" --body "$body"
else
  gh issue create --title "$title" --body "$body"
fi
