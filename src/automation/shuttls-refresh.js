import { setTimeout as delay } from 'node:timers/promises';

export const SHUTTLS_SNAPSHOT_KEY = 'shuttls/latest-stats.json';
export const SHUTTLS_REFRESH_KEY = 'shuttls/refresh-state.json';
export const SHUTTLS_COOLDOWN_MS = 92 * 60 * 60 * 1000;
const endpoint = 'https://hytqucmpyvjgrzaofjdi.supabase.co/functions/v1/my-stats';
const day = 24 * 60 * 60 * 1000;
const maximumBytes = 10 * 1024 * 1024;

function retryAfter(value, now) {
  if (!value) return now + day;
  const seconds = /^\d+$/.test(value.trim()) ? Number(value) : null;
  const time = seconds === null ? Date.parse(value) : now + seconds * 1000;
  return Number.isFinite(time) && time > now ? time : now + day;
}

async function readStats(response) {
  if (Number(response.headers.get('content-length')) > maximumBytes) {
    await response.body?.cancel();
    throw new Error('Stats response too large.');
  }
  if (!response.body) throw new Error('Empty stats response.');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximumBytes) throw new Error('Stats response too large.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.byteLength; }
  const data = JSON.parse(new TextDecoder().decode(combined));
  // The provider's exact stats schema has not been sampled yet. Reject common
  // error envelopes rather than replacing the last good snapshot with one.
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.keys(data).length
    || data.error || (Array.isArray(data.errors) ? data.errors.length > 0 : data.errors)
    || data.success === false) throw new Error('Invalid stats response.');
  return data;
}

// Called only by the Shuttls workflow, whose configured concurrency is one.
export async function refreshShuttls(env, { fetchImpl = fetch, clock = Date.now, pause = delay } = {}) {
  if (!env.SHUTTLS_STATS_API_TOKEN) throw new Error('Set the SHUTTLS_STATS_API_TOKEN Worker secret.');
  const bucket = env.STREVY_DATA;
  if (!bucket) throw new Error('The STREVY_DATA R2 binding is missing.');
  const started = clock();
  const snapshot = await bucket.head(SHUTTLS_SNAPSHOT_KEY);
  const stateObject = await bucket.get(SHUTTLS_REFRESH_KEY);
  const previous = stateObject ? await stateObject.json() : null;
  const cachedTime = snapshot ? Date.parse(snapshot.customMetadata?.fetchedAt) : null;
  const retryTime = previous ? Date.parse(previous.nextAttemptAt) : null;
  if ((snapshot && !Number.isFinite(cachedTime)) || (previous && !Number.isFinite(retryTime))) {
    throw new Error('Shuttls cache timing metadata is invalid; no upstream request was made.');
  }
  const next = Math.max(snapshot ? cachedTime + SHUTTLS_COOLDOWN_MS : 0, previous ? retryTime : 0);
  if (started < next) return { status: 'cooldown', nextAttemptAt: new Date(next).toISOString() };

  const attemptedAt = new Date(started).toISOString();
  async function saveState(status, nextTime) {
    await bucket.put(SHUTTLS_REFRESH_KEY, JSON.stringify({
      schemaVersion: 1, attemptedAt, status, nextAttemptAt: new Date(nextTime).toISOString(),
    }), { httpMetadata: { contentType: 'application/json' } });
  }
  // Reserve the entire cooldown before the request. If the process stops or a
  // response is lost, the next run cannot accidentally consume another answer.
  await saveState('request-started', started + SHUTTLS_COOLDOWN_MS);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${env.SHUTTLS_STATS_API_TOKEN}`, Accept: 'application/json' },
    });
  } catch {
    return { status: 'request-failed', savedCopyRetained: Boolean(snapshot) };
  }

  if (response.status !== 200) {
    await response.body?.cancel();
    const status = response.status === 429 ? 'rate-limited' : 'http-error';
    const nextTime = response.status === 429 ? retryAfter(response.headers.get('retry-after'), clock()) : clock() + day;
    await saveState(status, Math.max(nextTime, snapshot ? cachedTime + SHUTTLS_COOLDOWN_MS : 0));
    return { status, httpStatus: response.status, savedCopyRetained: Boolean(snapshot) };
  }

  let data;
  try { data = await readStats(response); }
  catch { return { status: 'invalid-response', savedCopyRetained: Boolean(snapshot) }; }
  const fetched = clock();
  const fetchedAt = new Date(fetched).toISOString();
  const body = JSON.stringify({ schemaVersion: 1, fetchedAt, data });
  // Retrying storage uses this in-memory copy, never another upstream request.
  let saved = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await bucket.put(SHUTTLS_SNAPSHOT_KEY, body, {
        customMetadata: { fetchedAt }, httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
      });
      saved = true;
      break;
    } catch {
      if (attempt < 2) await pause(1_000 * (attempt + 1));
    }
  }
  if (!saved) throw new Error('Could not save Shuttls stats; the upstream request will not be retried automatically.');
  await saveState('updated', fetched + SHUTTLS_COOLDOWN_MS);
  return { status: 'updated', fetchedAt };
}

export async function queueShuttlsRefresh(env, id) {
  // Do not activate outbound requests until the owner configures the new secret.
  if (!env.SHUTTLS_STATS_API_TOKEN) return;
  try {
    await env.SHUTTLS_REFRESH.create({ id });
  } catch {
    try { await (await env.SHUTTLS_REFRESH.get(id)).status(); }
    catch { throw new Error('Could not queue the nightly Shuttls refresh.'); }
  }
}
