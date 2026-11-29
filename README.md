# matn-chin.ir uptime monitor

[![uptime](https://github.com/mavidev93/matn-chin-uptime/actions/workflows/uptime.yml/badge.svg)](https://github.com/mavidev93/matn-chin-uptime/actions/workflows/uptime.yml)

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
