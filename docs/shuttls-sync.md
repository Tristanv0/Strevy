# Scheduled Shuttls stats retrieval

The existing Worker cron now also starts `strevy-shuttls-refresh` once per day
at 23:59 America/Toronto. The two UTC cron times remain unchanged; the Worker's
Toronto time check selects just one. This is separate from the Hevy workflow.
It does not launch a browser or depend on the iPhone exporter.

## Activate

Replace the bearer key that was shared in chat, then run these commands from the
Strevy root:

```sh
npm run test:shuttls
npm run deploy
npx wrangler secret put SHUTTLS_STATS_API_TOKEN
```

Paste the **replacement** Shuttls bearer key at the secret prompt, without quotes
or the `Bearer` prefix. This is the Shuttls API key, not a Cloudflare API token.
Do not put it in `wrangler.jsonc`, browser JavaScript, or Git. The nightly queue
does nothing until this Worker secret is configured. The running job uses R2
and Workflow bindings; no Cloudflare API token is needed at runtime.

After configuration, a manual real run is available:

```sh
npm run refresh:shuttls
npx wrangler workflows instances describe strevy-shuttls-refresh latest --no-step-output
```

A successful real call consumes the provider's 92-hour answer allowance.
The manual run uses the same cooldown as the nightly run. To inspect scheduled
runs, open **Cloudflare → Workflows → strevy-shuttls-refresh → Instances**.

## Saved data and rate limiting

`shuttls/latest-stats.json` is one private R2 object containing `fetchedAt` (UTC)
and `data` (the returned JSON). New valid answers replace the complete snapshot;
no snapshot history accumulates. `shuttls/refresh-state.json` contains only attempt
timing and status. These are independent of existing badminton and Hevy objects.

The daily job skips the upstream call until at least 92 hours after the last
answer. In practice it normally fetches every four daily runs. An HTTP 429 keeps
the saved snapshot and follows `Retry-After` if present, otherwise waiting until
the next day. Other HTTP failures also keep the saved snapshot. A network failure,
invalid successful response, or interrupted run reserves the full 92 hours because
the server might already have consumed its answer allowance. Workflow-level
retries are disabled, and workflow concurrency is one. R2 writes alone can retry
using the already fetched response, without requesting another answer.

No upstream response bodies, request headers, or secrets are logged. After
deploying the new route, `GET /api/shuttls` serves the complete cached provider
response under `data`, alongside its UTC `fetchedAt` and `schemaVersion`.
Like the other website data endpoints, this is public and uses the configured
website CORS origins. It returns HTTP 503 when no snapshot exists and HTTP 500
for an invalid saved snapshot. It never calls the private provider endpoint or
reads its bearer key, and sends `Cache-Control: no-store` so a new R2 snapshot
is available without redeploying the API.

```js
const response = await fetch('https://api.tristancheng.com/api/shuttls');
if (!response.ok) throw new Error('Could not load Shuttls stats');
const { fetchedAt, data } = await response.json();
```

The existing `/api/badminton` endpoint continues serving the Apple Health daily
summaries and six-month retention format. `/api/shuttls` returns the provider
payload without trimming its sessions or games. These jobs do not mix the two
histories or trigger frontend builds; a static frontend still needs its next
build to incorporate refreshed stats.

## Preview the endpoint locally

To use a real saved snapshot with `npm run dev`, download the existing R2 copy:

```sh
mkdir -p imports/shuttls/output
npx wrangler r2 object get strevy-data/shuttls/latest-stats.json --remote --file imports/shuttls/output/latest-stats.json
npm run dev
```

Open `http://127.0.0.1:3001/api/shuttls` (or the port printed by the server).
The output directory is gitignored. Downloading the R2 copy does not request a
new answer from Shuttls or consume its 92-hour allowance. `npm run dev:worker`
reads the equivalent key from local R2 instead.

`npm run test:shuttls` uses fake responses and a fake bucket. It tests success,
cooldown, HTTP 429, errors, invalid JSON, storage failures, and duplicate cron
delivery without calling the private endpoint or consuming the allowance.
