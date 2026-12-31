import { validateHevyReport, workoutHistoryWindow, workoutOverlapStart, workoutReport } from './workout-data.mjs';

export function hevyRefreshPlan(previous, {
  now = new Date(), timeZone = 'America/Toronto', fullRefresh = false, weightUnit = 'kg',
} = {}) {
  const period = workoutHistoryWindow(now, timeZone);
  const full = { mode: 'full', start: period.start, previous: null };
  if (fullRefresh || !previous) return full;
  // Older five-workout reports and damaged/incompatible snapshots bootstrap
  // from the website instead of being treated as a complete historical cache.
  try { validateHevyReport(previous); } catch { return full; }
  if (Date.parse(previous.scrapedAt) > Date.parse(period.end)) {
    throw new Error('The saved Hevy scrape time is in the future; previous data was preserved.');
  }
  const unit = /^lb(s)?$/i.test(weightUnit) ? 'lb' : 'kg';
  if (previous.period.timeZone !== timeZone || previous.workouts.some(workout => workout.volume?.unit !== unit)) return full;
  const start = new Date(Math.max(Date.parse(period.start), Date.parse(workoutOverlapStart(previous.scrapedAt, timeZone)))).toISOString();
  if (start === period.start) return full;
  return { mode: 'incremental', start, previous };
}

export function mergeHevyWorkouts(workouts, { plan, completeHistory = false, ...options }) {
  const fresh = workoutReport(workouts, options);
  if (plan.previous && plan.previous.username !== fresh.username) {
    throw new Error('The cached Hevy report belongs to a different account; previous data was preserved.');
  }
  const start = Date.parse(fresh.period.start);
  const end = Date.parse(fresh.period.end);
  const retained = plan.mode === 'incremental' && !completeHistory
    ? plan.previous.workouts.filter(workout => {
      const time = Date.parse(workout.startTime);
      // Replace the entire refreshed window, including removals, rather than
      // only appending. Older records age out of the rolling six-month window.
      return time >= start && time < Date.parse(plan.start) && time <= end;
    }) : [];
  const merged = new Map(retained.map(workout => [workout.id, workout]));
  for (const workout of fresh.workouts) merged.set(workout.id, workout);
  const ordered = [...merged.values()].sort((a, b) => Date.parse(b.startTime) - Date.parse(a.startTime));
  const incomingIds = new Set(fresh.workouts.map(workout => workout.id));
  const report = {
    ...fresh, count: ordered.length, detailedCount: ordered.length, workouts: ordered,
    sync: {
      mode: plan.mode, refreshedFrom: plan.start,
      previousScrapedAt: plan.previous?.scrapedAt ?? null,
      fetchedCount: fresh.count,
      retainedCount: retained.filter(workout => !incomingIds.has(workout.id)).length,
    },
  };
  validateHevyReport(report);
  return report;
}
