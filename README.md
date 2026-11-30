# matn-chin.ir uptime monitor

[![uptime](https://github.com/mavidev93/matn-chin-uptime/actions/workflows/uptime.yml/badge.svg)](https://github.com/mavidev93/matn-chin-uptime/actions/workflows/uptime.yml)

Two layers watch `matn-chin.ir` from outside the origin:

| Layer | Trigger | Frequency | Role |
| --- | --- | --- | --- |
| **Cloudflare Worker** (`worker.js`) | Cloudflare cron trigger | every minute | primary |
| **GitHub Actions** (`uptime.yml`) | GitHub cron | every 5 minutes | backstop |

The Worker is primary because Cloudflare's cron is dependable, while GitHub's
scheduler is best effort: a new five-minute schedule was observed firing twice in
17 hours (6.5 h and 11.5 h late) during a documented platform incident. Both
layers open the same issue title, so a single outage produces a single issue.

## Cloudflare Worker

`worker.js` runs on a `* * * * *` cron trigger. Each run probes:

| Check | Passes when |
| --- | --- |
| `https://matn-chin.ir/health` | 200 and body contains `"status":"ok"` |
| `https://matn-chin.ir/` | 200 |
| `https://www.matn-chin.ir/` | redirect chain ends in 200 (www 301s to the apex) |
| `https://dokpoly.matn-chin.ir/` | redirect chain ends in 200, 401, or 403 |

Each probe retries once after 4 s. Two consecutive failed runs open the issue, two
consecutive passing runs close it, so a single dropped connection neither pages
anyone nor flaps the issue. Incident state lives in Workers KV, so the cron run
and a manual run cannot both open an issue.

`GET /` returns the cached state as JSON (`503` while down) and never probes, so
it is safe to expose. `GET /run?token=...` performs a real check — that is the
end-to-end test.

### Deploying

Needs a Cloudflare API token with **Workers Scripts:Edit**, **Workers KV
Storage:Edit**, and **Account Settings:Read**, plus a GitHub token with **Issues:
read and write** on this repository.

```bash
set -a; . ../../.opencode/deploy-secrets.env; set +a   # CLOUDFLARE_API_TOKEN, GH_TOKEN_MONITOR, RUN_TOKEN
export GH_REPO=mavidev93/matn-chin-uptime
./deploy.sh
```

`deploy.sh` creates or reuses the KV namespace, uploads the script with its
bindings, sets the cron trigger, enables the `workers.dev` route, and prints the
status URL. Re-running it is safe and is how you ship changes.

## GitHub Actions layer

External uptime checks for the `matn-chin.ir` stack, run from GitHub Actions
runners every 5 minutes. Nothing runs on the production server, so a dead host,
a dead container, a bad TLS certificate, or a broken Traefik route all show up
the same way: the check fails and an issue is opened in this repository, which
notifies the owner by email.

| Check | Passes when |
| --- | --- |
| `https://matn-chin.ir/health` | HTTP 200 and body contains `"status":"ok"` |
| `https://matn-chin.ir/` | HTTP 200 |
| `https://www.matn-chin.ir/` | redirect chain ends in HTTP 200 (www 301s to the apex) |
| `https://dokpoly.matn-chin.ir/` | redirect chain ends in 200, 401, or 403 (panel or its login page) |

Each check is retried 3 times, 15 seconds apart, so a single dropped connection
does not page anyone.

Behaviour:

- **Any check fails** → an issue labelled `uptime` is opened (or commented on if
  one is already open). The workflow run also fails, which sends a second
  notification.
- **All checks pass** → an open `uptime` issue is closed automatically.
- **No open issue, all green** → the run is silent.

Manual run: Actions → Uptime → Run workflow. Set `simulate_failure` to force the
DOWN path and confirm alerts still reach you.

## Why a separate public repository

Scheduled workflows in a private repository consume Actions minutes; every-5-minute
checks would use ~8,600 minutes a month against the 2,000-minute free allowance and
starve the real CI. Public repositories get unlimited scheduled-run minutes, so the
monitor lives here and stays out of the application repo's budget.

## Caveats

- GitHub's scheduler is best effort: runs can be delayed by several minutes under
  load, so treat detection latency as minutes, not seconds.
- GitHub disables scheduled workflows after 60 days without repository activity.
  The `keepalive` job commits `heartbeat.txt` once a month to prevent that. If
  the cron ever does stop, re-enable the workflow from the Actions tab.
