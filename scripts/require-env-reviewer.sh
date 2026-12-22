#!/usr/bin/env bash
# Fails unless the GitHub environment has a required reviewer (D22, note of
# 2026-12-22). The automatic dev sync runs it in a job that holds no secret,
# before any job that does: without the reviewer rule, GitHub would start the
# sync with nobody approving it.
#
# Usage: GH_TOKEN=... GITHUB_REPOSITORY=owner/repo scripts/require-env-reviewer.sh <environment>
set -euo pipefail

ENVIRONMENT="${1:?Usage: $0 <environment>}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is not set}"

# Never fail open: an environment that cannot be read counts as unprotected.
# gh's own error (403, 404, rate limit) goes to the log: this job holds no secret.
if ! BODY="$(gh api "repos/$GITHUB_REPOSITORY/environments/$ENVIRONMENT")"; then
  echo "::error::Could not read the environment '$ENVIRONMENT'; refusing to prepare the sync." >&2
  exit 1
fi
if ! REVIEWERS="$(jq -e '[.protection_rules[]? | select(.type == "required_reviewers") | .reviewers[]?] | length' <<<"$BODY" 2>/dev/null)"; then
  echo "::error::Unexpected answer for the environment '$ENVIRONMENT'; refusing to prepare the sync." >&2
  exit 1
fi
if ! [[ "$REVIEWERS" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::The environment '$ENVIRONMENT' has no required reviewer. Add one in Settings → Environments (docs/RUNBOOK.md, section 14); the sync never runs without an approval." >&2
  exit 1
fi
echo "Environment '$ENVIRONMENT' has $REVIEWERS required reviewer(s)."
