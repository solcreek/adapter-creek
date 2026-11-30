#!/usr/bin/env bash
#
# E2E: a page that is not prerendered must render on demand in workerd, and a
# missing page must come back as the app's 404, on every Next.js minor the
# adapter supports.
#
# The gate for the bug where every on-demand render returned 500
# ({"error":"render_error", ... "reading 'get'"}): Next 16.4's IncrementalCache
# takes `prerenderManifest` and `previewProps` instead of a
# `getPrerenderManifest` getter, threw on the adapter's 16.2-shaped options,
# and left the request without a cache. Prerendered pages still served from
# assets, so only the on-demand paths broke: not-found pages above all.
#
# Builds the fixture once per Next version, with the adapter installed as the
# app's own dependency so it bundles THAT version's IncrementalCache.
#
# Usage: e2e/not-found/run.sh   (from the repo root; needs network + wrangler)
#        E2E_NEXT_VERSIONS="16.4.6" e2e/not-found/run.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FIXTURE_DIR="$REPO_ROOT/e2e/not-found/fixture"
PORT="${E2E_PORT:-8799}"
BASE="http://localhost:$PORT"
NEXT_VERSIONS="${E2E_NEXT_VERSIONS:-16.2.4 16.4.6}"
export WRANGLER_SEND_METRICS=false

log() { printf '\n\033[1m[e2e:not-found] %s\033[0m\n' "$*"; }
fail() { printf '\n\033[31m[e2e:not-found] FAIL: %s\033[0m\n' "$*" >&2; exit 1; }

log "Building adapter and packing tarball (the EXACT bytes npm would publish)"
cd "$REPO_ROOT"
pnpm build
TARBALL="$REPO_ROOT/$(npm pack --silent | tail -1)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/adapter-creek-not-found-e2e.XXXXXX")"
WRANGLER_PID=""
stop_wrangler() {
  if [ -n "$WRANGLER_PID" ]; then
    kill "$WRANGLER_PID" 2>/dev/null || true
    wait "$WRANGLER_PID" 2>/dev/null || true
    WRANGLER_PID=""
  fi
}
cleanup() {
  stop_wrangler
  rm -f "$TARBALL"
  rm -rf "$WORK"
}
trap cleanup EXIT

FAILED=0
# check <label> <expected status> <expected substring of the body> <url>
check() {
  local label="$1" status="$2" expect="$3" url="$4" out code body
  out="$(curl -sS -w $'\n%{http_code}' "$url" || true)"
  code="${out##*$'\n'}"; body="${out%$'\n'*}"
  if [ "$code" = "$status" ] && [[ "$body" == *"$expect"* ]]; then
    printf '  ok    %s\n' "$label"
  else
    printf '  FAIL  %s -> HTTP %s (want %s): %s\n' "$label" "$code" "$status" "${body:0:300}"
    FAILED=$((FAILED + 1))
  fi
}

for version in $NEXT_VERSIONS; do
  APP="$WORK/app-$version"
  log "[next $version] Fixture project: $APP"
  cp -R "$FIXTURE_DIR/." "$APP"
  cd "$APP"
  node -e "
    const fs = require('node:fs');
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    pkg.dependencies.next = process.argv[1];
    pkg.dependencies['@solcreek/adapter-creek'] = 'file:' + process.argv[2];
    fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2));
  " "$version" "$TARBALL"

  log "[next $version] Installing fixture deps"
  npm install --no-audit --no-fund --silent
  installed="$(node -p "require('next/package.json').version")"
  [ "$installed" = "$version" ] || fail "[next $version] installed next $installed"

  ADAPTER_PATH="$(node -p "require.resolve('@solcreek/adapter-creek')")"
  WRANGLER_ENTRY="$(node -e "
    const { createRequire } = require('node:module');
    const path = require('node:path');
    const fs = require('node:fs');
    let dir = path.dirname(process.argv[1]);
    while (!fs.existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir);
    const req = createRequire(path.join(dir, 'package.json'));
    const pkg = req.resolve('wrangler/package.json');
    const bin = JSON.parse(fs.readFileSync(pkg, 'utf8')).bin;
    console.log(path.join(path.dirname(pkg), typeof bin === 'string' ? bin : bin.wrangler));
  " "$ADAPTER_PATH")"
  test -f "$WRANGLER_ENTRY" || fail "wrangler entry not found at $WRANGLER_ENTRY"

  log "[next $version] Building the fixture: next build --webpack"
  NEXT_ADAPTER_PATH="$ADAPTER_PATH" npx next build --webpack
  server_dir="$APP/.creek/adapter-output/server"
  test -f "$server_dir/worker.js" || fail "[next $version] adapter did not emit worker.js"

  log "[next $version] Starting workerd via wrangler dev on :$PORT"
  # --no-bundle: serve the EMITTED worker.js as the upload does, not a re-bundle.
  (cd "$server_dir" && exec node "$WRANGLER_ENTRY" dev --port "$PORT" --no-bundle) >"$WORK/wrangler-$version.log" 2>&1 &
  WRANGLER_PID=$!
  for _ in $(seq 1 60); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' "$BASE/" 2>/dev/null || true)"
    [ -n "$code" ] && [ "$code" != "000" ] && break
    kill -0 "$WRANGLER_PID" 2>/dev/null || { cat "$WORK/wrangler-$version.log" >&2; fail "[next $version] wrangler dev exited before serving"; }
    sleep 2
  done

  log "[next $version] Checking routes"
  check "home, prerendered"                200 "home page"         "$BASE/"
  check "docs page, prerendered"           200 "docs page a"       "$BASE/docs/a"
  check "nested docs page, prerendered"    200 "docs page b/c"     "$BASE/docs/b/c"
  check "missing docs page -> notFound()"  404 "custom not found"  "$BASE/docs/missing"
  check "missing nested docs page"         404 "custom not found"  "$BASE/docs/x/y/z"
  check "missing top-level path"           404 "custom not found"  "$BASE/no-such-page"
  if grep -q "failed to construct IncrementalCache" "$WORK/wrangler-$version.log"; then
    printf '  FAIL  IncrementalCache was not constructed:\n'
    grep -m 2 -A 3 "failed to construct IncrementalCache" "$WORK/wrangler-$version.log" | sed 's/^/        /'
    FAILED=$((FAILED + 1))
  else
    printf '  ok    IncrementalCache constructed\n'
  fi
  # workerd's node:http ServerResponse rejects its own Response with
  # ERR_STREAM_PREMATURE_CLOSE when 'close' comes before it sent headers. The
  # adapter answers with its own Response and emits 'close' itself, so an
  # unremoved listener logs this error on every on-demand render.
  if grep -q "Premature close" "$WORK/wrangler-$version.log"; then
    printf '  FAIL  workerd logged a premature close:\n'
    grep -m 1 -A 4 "Premature close" "$WORK/wrangler-$version.log" | sed 's/^/        /'
    FAILED=$((FAILED + 1))
  else
    printf '  ok    no premature close logged\n'
  fi

  stop_wrangler
done

[ "$FAILED" -eq 0 ] || fail "$FAILED check(s) failed"
log "All checks passed"
