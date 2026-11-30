#!/usr/bin/env bash
# Deploy the uptime checker to Cloudflare Workers without wrangler.
#
# Required environment:
#   CLOUDFLARE_API_TOKEN   token with: Workers Scripts:Edit, Workers KV Storage:Edit,
#                          Account Settings:Read
#   CLOUDFLARE_ACCOUNT_ID  optional; inferred when the token sees exactly one account
#   GH_TOKEN_MONITOR       GitHub token with Issues: read and write on GH_REPO
#   RUN_TOKEN              shared secret for the manual /run endpoint (any random string)
#
# Optional:
#   SCRIPT_NAME (default matn-uptime), GH_REPO (default mavidev93/matn-chin-uptime),
#   KV_TITLE (default matn-uptime-state), CRON (default "* * * * *"),
#   COMPAT_DATE (default 2026-11-01)
#
# Usage:
#   set -a; . ../../.opencode/deploy-secrets.env; set +a
#   ./deploy.sh
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API="https://api.cloudflare.com/client/v4"

SCRIPT_NAME="${SCRIPT_NAME:-matn-uptime}"
GH_REPO="${GH_REPO:-mavidev93/matn-chin-uptime}"
KV_TITLE="${KV_TITLE:-matn-uptime-state}"
CRON="${CRON:-* * * * *}"
COMPAT_DATE="${COMPAT_DATE:-2026-11-01}"

: "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
GH_TOKEN="${GH_TOKEN:-${GH_TOKEN_MONITOR:-}}"
: "${GH_TOKEN:?set GH_TOKEN_MONITOR (Issues: read and write on $GH_REPO)}"
: "${RUN_TOKEN:?set RUN_TOKEN to any random string}"

die() { echo "error: $*" >&2; exit 1; }

# Cloudflare wraps every response in {"success":bool,"result":...,"errors":[...]}.
cf() { # cf <method> <path> [json-body]
   local method="$1" path="$2" body="${3:-}"
   if [ -n "$body" ]; then
      curl -sS -X "$method" "$API$path" \
         -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
         -H "Content-Type: application/json" \
         --data "$body"
   else
      curl -sS -X "$method" "$API$path" \
         -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"
   fi
}

# print <python-expression> <json-on-stdin>
py() {
   python3 -c 'import json,sys
d = json.load(sys.stdin)
if not d.get("success", True):
    print("cloudflare error: " + json.dumps(d.get("errors")), file=sys.stderr); sys.exit(1)
r = d.get("result")
print(eval(sys.argv[1], {"d": d, "r": r}))' "$1"
}

if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
   accounts="$(cf GET /accounts)"
   CLOUDFLARE_ACCOUNT_ID="$(printf '%s' "$accounts" | python3 -c 'import json,sys
d = json.load(sys.stdin)
if not d.get("success", True):
    print("cloudflare error: " + json.dumps(d.get("errors")), file=sys.stderr); sys.exit(1)
r = d["result"]
if len(r) != 1:
    print("token sees %d accounts; set CLOUDFLARE_ACCOUNT_ID" % len(r), file=sys.stderr)
    for a in r: print("  %s  %s" % (a["id"], a["name"]), file=sys.stderr)
    sys.exit(1)
print(r[0]["id"])')" || die "could not determine the account id"
fi
echo "account:  $CLOUDFLARE_ACCOUNT_ID"

# --- KV namespace ------------------------------------------------------------
namespaces="$(cf GET "/accounts/$CLOUDFLARE_ACCOUNT_ID/storage/kv/namespaces?per_page=100")"
KV_ID="$(printf '%s' "$namespaces" | python3 -c 'import json,sys
d = json.load(sys.stdin)
if not d.get("success", True):
    print("cloudflare error: " + json.dumps(d.get("errors")), file=sys.stderr); sys.exit(1)
want = sys.argv[1]
print(next((n["id"] for n in d["result"] if n["title"] == want), ""))' "$KV_TITLE")" || die "could not list KV namespaces"

if [ -z "$KV_ID" ]; then
   KV_ID="$(cf POST "/accounts/$CLOUDFLARE_ACCOUNT_ID/storage/kv/namespaces" \
      "$(python3 -c 'import json,sys; print(json.dumps({"title": sys.argv[1]}))' "$KV_TITLE")" \
      | py 'r["id"]')" || die "could not create KV namespace"
   echo "kv:       created $KV_TITLE ($KV_ID)"
else
   echo "kv:       reusing $KV_TITLE ($KV_ID)"
fi

# --- worker script + bindings ------------------------------------------------
metadata="$(python3 - "$KV_ID" "$GH_REPO" "$GH_TOKEN" "$RUN_TOKEN" "$COMPAT_DATE" <<'PY'
import json, sys
kv, repo, gh_token, run_token, compat = sys.argv[1:6]
print(json.dumps({
    "main_module": "worker.js",
    "compatibility_date": compat,
    "observability": {"enabled": True},
    "bindings": [
        {"type": "kv_namespace", "name": "STATE", "namespace_id": kv},
        {"type": "plain_text", "name": "GH_REPO", "text": repo},
        {"type": "secret_text", "name": "GH_TOKEN", "text": gh_token},
        {"type": "secret_text", "name": "RUN_TOKEN", "text": run_token},
    ],
}))
PY
)"

upload="$(curl -sS -X PUT "$API/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$SCRIPT_NAME" \
   -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
   -F "metadata=$metadata;type=application/json" \
   -F "worker.js=@$DIR/worker.js;type=application/javascript+module")"

printf '%s' "$upload" | py '"uploaded"' >/dev/null || die "worker upload failed"
echo "worker:   $SCRIPT_NAME uploaded"

# --- cron trigger ------------------------------------------------------------
cf PUT "/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$SCRIPT_NAME/schedules" \
   "$(python3 -c 'import json,sys; print(json.dumps({"crons": sys.argv[1:]}))' "$CRON")" \
   | py 'json.dumps(r["schedules"])' >/dev/null || die "could not set the cron trigger"
echo "cron:     $CRON"

# --- public endpoint ---------------------------------------------------------
cf POST "/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$SCRIPT_NAME/subdomain" \
   '{"enabled":true,"previews_enabled":false}' | py '"ok"' >/dev/null \
   || echo "warning: could not enable the workers.dev route"

SUBDOMAIN="$(cf GET "/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | py 'r["subdomain"]' 2>/dev/null || true)"
if [ -n "$SUBDOMAIN" ]; then
   echo "status:   https://$SCRIPT_NAME.$SUBDOMAIN.workers.dev"
else
   echo "warning: no workers.dev subdomain on this account; the cron still runs"
fi
