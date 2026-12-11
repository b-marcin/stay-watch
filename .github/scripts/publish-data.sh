#!/usr/bin/env bash
# Called before SMTP, then once more at the end of the job for the receipt.
set -euo pipefail
ref="${GITHUB_REF_NAME:?missing ref}"
config=$(git rev-parse HEAD:docs/config.json)
files=(docs/data/{state,history,latest}.json)
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
python -m stay_watch check-public
for file in "${files[@]}"; do
  if [ -f "$file" ]; then git add -- "$file"; fi
done
if ! git diff --staged --quiet; then
  git commit -m "Update stay data"
fi
for attempt in 1 2 3; do
  git fetch --no-tags origin "refs/heads/$ref"
  # Rebase over independent edits. Never auto-merge another scan into this one
  # or run a newly fetched scanner with the current job's secrets.
  base=$(git merge-base HEAD FETCH_HEAD)
  if ! git diff --quiet "$base" FETCH_HEAD -- "${files[@]}" stay_watch .github/scripts; then
    echo "Scanner or data changed on the remote. Run a fresh scan." >&2
    exit 1
  fi
  git rebase FETCH_HEAD
  if [ "${1:-}" = "before-mail" ] && [ "$(git rev-parse HEAD:docs/config.json)" != "$config" ]; then
    echo "Configuration changed during scan. Skipping stale email." >&2
    exit 1
  fi
  python -m stay_watch check-public
  if git push origin "HEAD:refs/heads/$ref"; then
    exit 0
  fi
done
exit 1
