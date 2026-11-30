/**
 * matn-chin.ir uptime checker.
 *
 * Runs on a Cloudflare cron trigger every minute, probes the public endpoints
 * from outside the origin, and opens (or closes) a GitHub issue when the state
 * changes. Incident state lives in Workers KV so a cron run and a manual run
 * cannot open two issues for the same outage.
 *
 * Bindings (see deploy.sh):
 *   STATE      KV namespace, incident state and last result
 *   GH_REPO    plain text, "owner/repo" that receives the issues
 *   GH_TOKEN   secret, GitHub token with Issues: read and write on GH_REPO
 *   RUN_TOKEN  secret, query-string token for the manual /run endpoint
 */

const ISSUE_TITLE = 'DOWN: matn-chin.ir failed its uptime check';
const STATE_KEY = 'state';

/** Two failed runs in a row before alerting: ~2 minutes, no single-blip pages. */
const FAILURES_TO_ALERT = 2;
/** Two clean runs in a row before closing: avoids flapping the issue. */
const PASSES_TO_RECOVER = 2;

const PROBE_ATTEMPTS = 2;
const PROBE_TIMEOUT_MS = 10000;
const PROBE_BACKOFF_MS = 4000;

const CHECKS = [
   {
      name: 'site /health',
      url: 'https://matn-chin.ir/health',
      expect: [200],
      contains: '"status":"ok"',
      follow: false,
   },
   { name: 'site /', url: 'https://matn-chin.ir/', expect: [200], follow: false },
   // www deliberately 301s to the apex; judge the final page.
   { name: 'www /', url: 'https://www.matn-chin.ir/', expect: [200], follow: true },
   // The panel redirects to /login; 401/403 still means the app answered.
   {
      name: 'panel /',
      url: 'https://dokpoly.matn-chin.ir/',
      expect: [200, 401, 403],
      follow: true,
   },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function json(data, status = 200) {
   return new Response(JSON.stringify(data, null, 2), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
   });
}

async function probe(check) {
   let last = { ok: false, status: 0, error: 'not attempted' };

   for (let attempt = 0; attempt < PROBE_ATTEMPTS; attempt++) {
      try {
         const res = await fetch(check.url, {
            redirect: check.follow ? 'follow' : 'manual',
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            headers: { 'user-agent': 'matn-uptime/1.0 (+github.com/mavidev93/matn-chin-uptime)' },
            cf: { cacheTtl: 0, cacheEverything: false },
         });

         const statusOk = check.expect.includes(res.status);
         let bodyOk = true;
         if (check.contains) {
            bodyOk = (await res.text()).includes(check.contains);
         }

         last = {
            ok: statusOk && bodyOk,
            status: res.status,
            error: !statusOk ? `HTTP ${res.status}` : bodyOk ? '' : 'body mismatch',
         };
         if (last.ok) return last;
      } catch (err) {
         last = {
            ok: false,
            status: 0,
            error: err?.name === 'TimeoutError' ? 'timeout' : String(err?.message ?? err),
         };
      }

      if (attempt + 1 < PROBE_ATTEMPTS) await sleep(PROBE_BACKOFF_MS);
   }

   return last;
}

async function readState(env) {
   const stored = await env.STATE.get(STATE_KEY, 'json');
   return (
      stored ?? {
         down: false,
         since: null,
         issue: null,
         failStreak: 0,
         okStreak: 0,
         last: null,
      }
   );
}

function github(env, path, init = {}) {
   return fetch(`https://api.github.com/repos/${env.GH_REPO}${path}`, {
      ...init,
      headers: {
         authorization: `Bearer ${env.GH_TOKEN}`,
         accept: 'application/vnd.github+json',
         'user-agent': 'matn-uptime-worker',
         'content-type': 'application/json',
         ...(init.headers ?? {}),
      },
   });
}

function describe(failures) {
   return failures
      .map((f) => `- **${f.name}** — ${f.error || 'failed'}${f.status ? ` (HTTP ${f.status})` : ''}`)
      .join('\n');
}

/** Reuses an open issue with the same title, so the Actions monitor and this
 *  worker never file two issues for one outage. */
async function openIncident(env, failures, at) {
   let number = null;

   try {
      const res = await github(env, '/issues?state=open&per_page=50');
      if (res.ok) {
         const issues = await res.json();
         const existing = issues.find((i) => !i.pull_request && i.title === ISSUE_TITLE);
         if (existing) number = existing.number;
      }
   } catch {
      /* fall through and try to create one */
   }

   const body = [
      `@mavidev93 the public checks failed at **${at}**.`,
      '',
      describe(failures),
      '',
      '- monitor: Cloudflare Worker cron, every minute (external to the origin)',
      '- first response: `docker service ls`, then `ss -lntp \'sport = :3000\'` on the node',
      '',
      'This issue closes itself once two consecutive checks pass.',
   ].join('\n');

   const payload = { title: ISSUE_TITLE, body };

   try {
      if (number) {
         await github(env, `/issues/${number}/comments`, {
            method: 'POST',
            body: JSON.stringify({ body: `Still failing at **${at}**.\n\n${describe(failures)}` }),
         });
         return number;
      }

      // The label lets the Actions backstop find and close this issue too. If it
      // was deleted, file the issue without it rather than not at all.
      let res = await github(env, '/issues', {
         method: 'POST',
         body: JSON.stringify({ ...payload, labels: ['uptime'] }),
      });
      if (res.status === 422) {
         res = await github(env, '/issues', { method: 'POST', body: JSON.stringify(payload) });
      }
      if (res.ok) return (await res.json()).number;
   } catch {
      /* alerting failed; the next run retries while state.issue is null */
   }

   return null;
}

async function closeIncident(env, issue, at) {
   if (!issue) return;
   try {
      await github(env, `/issues/${issue}/comments`, {
         method: 'POST',
         body: JSON.stringify({ body: `Recovered: all checks passed at **${at}**.` }),
      });
      await github(env, `/issues/${issue}`, {
         method: 'PATCH',
         body: JSON.stringify({ state: 'closed' }),
      });
   } catch {
      /* leave it open; the next run retries */
   }
}

async function run(env, trigger) {
   const started = Date.now();
   const results = [];
   for (const check of CHECKS) {
      results.push({ name: check.name, url: check.url, ...(await probe(check)) });
   }

   const failures = results.filter((r) => !r.ok);
   const at = new Date().toISOString();
   const state = await readState(env);

   state.last = { at, trigger, ok: failures.length === 0, results };

   if (failures.length === 0) {
      state.failStreak = 0;
      state.okStreak = (state.okStreak ?? 0) + 1;
      if (state.down && state.okStreak >= PASSES_TO_RECOVER) {
         await closeIncident(env, state.issue, at);
         state.down = false;
         state.since = null;
         state.issue = null;
      }
   } else {
      state.okStreak = 0;
      state.failStreak = (state.failStreak ?? 0) + 1;
      if (!state.down && state.failStreak >= FAILURES_TO_ALERT) {
         state.issue = await openIncident(env, failures, at);
         state.down = true;
         state.since = at;
      } else if (state.down && state.issue === null) {
         // GitHub was unreachable when the outage started; keep trying.
         state.issue = await openIncident(env, failures, at);
      }
   }

   await env.STATE.put(STATE_KEY, JSON.stringify(state), { expirationTtl: 60 * 60 * 24 * 30 });

   return {
      ok: failures.length === 0,
      failures: failures.map((f) => `${f.name}: ${f.error}`),
      down: state.down,
      issue: state.issue,
      ms: Date.now() - started,
      results,
   };
}

export default {
   async scheduled(controller, env, ctx) {
      ctx.waitUntil(run(env, 'cron'));
   },

   async fetch(request, env) {
      const url = new URL(request.url);

      // Manual trigger for testing: /run?token=...
      const token = url.searchParams.get('token');
      if (url.pathname === '/run' && token && token === env.RUN_TOKEN) {
         return json(await run(env, 'manual'));
      }

      // Status page: cached state only, never probes on a public GET.
      const state = await readState(env);
      return json(
         {
            down: state.down,
            since: state.since,
            issue: state.issue,
            last: state.last,
         },
         state.down ? 503 : 200,
      );
   },
};
