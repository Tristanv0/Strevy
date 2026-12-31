import { validateHevyReport } from '../../scrapers/hevy/workout-data.mjs';

export { validateHevyReport } from '../../scrapers/hevy/workout-data.mjs';

export const HEVY_SNAPSHOT_KEY = 'hevy/latest-workouts.json';
export const HEVY_STAGING_KEY = 'hevy/.refresh/latest-workouts.json';

export function nightlyHevyRun(scheduledTime) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(scheduledTime)).map(part => [part.type, part.value]));
  if (parts.hour !== '23' || parts.minute !== '59') return null;
  return `hevy-${parts.year}-${parts.month}-${parts.day}`;
}

export function frontendDeployHook(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Set FRONTEND_DEPLOY_HOOK_URL to the frontend Workers Builds deploy hook.'); }
  if (url.origin !== 'https://api.cloudflare.com' || url.username || url.password
    || url.search || url.hash
    || !/^\/client\/v4\/workers\/builds\/deploy_hooks\/[a-zA-Z0-9_-]+$/.test(url.pathname)) {
    throw new Error('FRONTEND_DEPLOY_HOOK_URL must be a Cloudflare Workers Builds deploy hook URL.');
  }
  return url.href;
}


export async function publishHevyReport(bucket, report, { expectedEtag } = {}) {
  validateHevyReport(report);
  const current = await bucket.get(HEVY_SNAPSHOT_KEY);
  let previous = null;
  if (current) {
    try { previous = await current.json(); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    if (Date.parse(previous?.scrapedAt) > Date.parse(report.scrapedAt)) return { published: false };
  }
  if (expectedEtag !== undefined && current?.etag !== expectedEtag) {
    // A retry after a successful write is safe, but never replace history
    // assembled against an outdated baseline over a different newer upload.
    if (JSON.stringify(previous) === JSON.stringify(report)) return { published: true };
    return { published: false, reason: 'The saved Hevy data changed during this incremental scrape.' };
  }
  const result = await bucket.put(HEVY_SNAPSHOT_KEY, JSON.stringify(report, null, 2) + '\n', {
    httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    // A concurrent upload must not be overwritten between the read and write.
    onlyIf: current ? { etagMatches: current.etag } : { etagDoesNotMatch: '*' },
  });
  if (!result) throw new Error('The Hevy snapshot changed during upload; retrying the publish step.');
  return { published: true };
}

export async function triggerFrontendBuild(hook, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(hook, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // Fetch errors can contain the secret hook URL. Never propagate them.
    throw new Error('The frontend deploy hook request failed.');
  }
  try {
    if (!response.ok) throw new Error(`The frontend deploy hook returned HTTP ${response.status}.`);
  } finally {
    await response.body?.cancel();
  }
  return { buildRequested: true };
}

export async function refreshHevy({ env, step, scrape, now, fullRefresh = false, fetchImpl = fetch }) {
  const hook = frontendDeployHook(env.FRONTEND_DEPLOY_HOOK_URL);
  if (!env.HEVY_EMAIL || !env.HEVY_PASSWORD) throw new Error('Set the HEVY_EMAIL and HEVY_PASSWORD Worker secrets.');
  if (!env.STREVY_DATA) throw new Error('The STREVY_DATA R2 binding is missing.');
  const timeZone = env.HEVY_TIMEZONE || 'America/Toronto';
  new Intl.DateTimeFormat('en-CA', { timeZone }).format(now);

  const artifact = await step.do('scrape-hevy', {
    retries: { limit: 0, delay: '1 second', backoff: 'constant' }, timeout: '15 minutes',
  }, async () => {
    const baseline = await env.STREVY_DATA.get(HEVY_SNAPSHOT_KEY);
    let previousReport = null;
    if (baseline) {
      try { previousReport = await baseline.json(); }
      catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    const result = await scrape({
      email: env.HEVY_EMAIL, password: env.HEVY_PASSWORD, timeZone, now,
      previousReport, fullRefresh,
    });
    validateHevyReport(result);
    // A six-month report can exceed Workflows' 1 MiB step result limit.
    // Keep the complete report in R2 and persist only its reference in the step.
    await env.STREVY_DATA.put(HEVY_STAGING_KEY, JSON.stringify(result), {
      httpMetadata: { contentType: 'application/json', cacheControl: 'no-store' },
    });
    return {
      key: HEVY_STAGING_KEY, count: result.count, scrapedAt: result.scrapedAt,
      ...(result.sync?.mode === 'incremental' ? { expectedEtag: baseline?.etag ?? null } : {}),
      sync: result.sync ?? null,
    };
  });

  const { published, reason } = await step.do('publish-hevy-to-r2', {
    retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '1 minute',
  }, async () => {
    const stored = await env.STREVY_DATA.get(artifact.key);
    if (!stored) throw new Error('The staged Hevy report is missing; the previous snapshot was preserved.');
    const report = await stored.json();
    if (report.scrapedAt !== artifact.scrapedAt || report.count !== artifact.count) {
      throw new Error('The staged Hevy report changed; the previous snapshot was preserved.');
    }
    return publishHevyReport(env.STREVY_DATA, report, { expectedEtag: artifact.expectedEtag });
  });

  await step.do('cleanup-hevy-staging', {
    retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '1 minute',
  }, () => env.STREVY_DATA.delete(artifact.key));

  if (!published) return { published: false, buildRequested: false, reason: reason || 'A newer snapshot is already stored.' };
  await step.do('rebuild-frontend', {
    retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' }, timeout: '1 minute',
  }, () => triggerFrontendBuild(hook, fetchImpl));
  return { published: true, buildRequested: true, count: artifact.count, scrapedAt: artifact.scrapedAt, sync: artifact.sync };
}

export async function scheduleHevyRefresh(controller, env) {
  const id = nightlyHevyRun(controller.scheduledTime);
  if (!id) return;
  try {
    await env.HEVY_REFRESH.create({ id });
    console.log(`Queued Hevy refresh ${id}.`);
  } catch {
    // Cron delivery can repeat. Reuse the date's instance instead of logging in twice.
    try {
      const instance = await env.HEVY_REFRESH.get(id);
      await instance.status();
    } catch {
      throw new Error('Could not queue the nightly Hevy refresh.');
    }
    console.log(`Hevy refresh ${id} already exists.`);
  }
}
