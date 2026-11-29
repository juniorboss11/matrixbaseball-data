#!/usr/bin/env bash
# One GitHub Actions run = an NBA refresh loop every 15 min for up to ~5.5 h, then it dispatches the next run.
# 09-15 UTC (after the last West-coast finals) the loop idles without refreshing.
set -u
END=$(( $(date +%s) + ${LOOP_MIN:-330} * 60 ))
EVERY=${EVERY_SEC:-900}
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
FILES="nba.json nba-box.json nba-picks.json"
while :; do
  H=$(date -u +%H)
  if [ "$H" -ge 9 ] && [ "$H" -lt 15 ]; then
    echo "overnight, idle $(date -u +%T)"
    [ $(( $(date +%s) + EVERY )) -ge "$END" ] && break
    sleep "$EVERY"; continue
  fi
  echo "=== nba refresh $(date -u +%FT%TZ)"
  git pull -q --rebase -X theirs origin main || true
  node nba-box-build.mjs || echo "box build failed"
  node refresh-nba.mjs || echo "refresh failed"
  git add $FILES
  if ! git diff --cached --quiet; then
    git commit -q -m "nba refresh $(date -u +'%Y-%m-%dT%H:%M:%SZ')"
    for i in 1 2 3 4 5; do git pull -q --rebase -X theirs origin main && git push -q && break || { echo "retry $i"; sleep 5; }; done
    for i in 1 2 3 4 5; do
      git pull -q --rebase origin main
      SHA=$(git rev-parse HEAD); NOW=$(date -u +'%Y-%m-%dT%H:%M:%SZ')
      printf '{\n  "latestSha": "%s",\n  "updatedAt": "%s",\n  "updatedBy": "refresh-nba"\n}\n' "$SHA" "$NOW" > version.json
      git add version.json
      if git diff --cached --quiet; then break; fi
      git commit -q -m "version.json: pin ${SHA:0:7}"
      git push -q && break || sleep 5
    done
  else echo "no changes"; fi
  [ $(( $(date +%s) + EVERY )) -ge "$END" ] && break
  sleep "$EVERY"
done
if [ -n "${GH_TOKEN:-}" ]; then
  gh workflow run nba.yml --ref main && echo "next run dispatched" || echo "dispatch failed (cron backup will restart)"
fi
