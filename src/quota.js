export const MS_PER_HOUR = 3_600_000;

/**
 * @param {number} ms
 * @returns {number}
 */
export function hoursFromMs(ms) {
  return Math.max(0, Number(ms) || 0) / MS_PER_HOUR;
}

/**
 * @param {number} ms
 * @returns {string}
 */
export function formatHours(ms) {
  return `${hoursFromMs(ms).toFixed(2)}h`;
}

/**
 * @param {Record<string, any>} [loop]
 */
export function normalizeQuota(loop = {}) {
  const dailyHoursMin = Number(loop.dailyHoursMin ?? 0);
  const dailyHoursMaxRaw = Number(loop.dailyHoursMax ?? 0);
  const totalHoursGoal = Number(loop.totalHoursGoal ?? 0);
  const dailyHoursMinValue = Number.isFinite(dailyHoursMin) ? Math.max(0, dailyHoursMin) : 0;
  return {
    dailyHoursMin: dailyHoursMinValue,
    dailyHoursMax: Number.isFinite(dailyHoursMaxRaw)
      ? Math.max(dailyHoursMinValue, dailyHoursMaxRaw)
      : dailyHoursMinValue,
    totalHoursGoal: Number.isFinite(totalHoursGoal) ? Math.max(0, totalHoursGoal) : 0,
  };
}

/**
 * @param {number} workMsToday
 * @param {Record<string, any>} [loop]
 */
export function dailyQuotaReached(workMsToday, loop) {
  const quota = normalizeQuota(loop);
  return quota.dailyHoursMax > 0 && workMsToday >= quota.dailyHoursMax * MS_PER_HOUR;
}

/**
 * True when the configured daily minimum is reached, or when no daily minimum
 * is configured.
 * @param {number} workMsToday
 * @param {Record<string, any>} [loop]
 */
export function dailyMinimumReached(workMsToday, loop) {
  const quota = normalizeQuota(loop);
  return quota.dailyHoursMin <= 0 || workMsToday >= quota.dailyHoursMin * MS_PER_HOUR;
}

/**
 * @param {number} workMsTotal
 * @param {Record<string, any>} [loop]
 */
export function totalGoalReached(workMsTotal, loop) {
  const quota = normalizeQuota(loop);
  return quota.totalHoursGoal > 0 && workMsTotal >= quota.totalHoursGoal * MS_PER_HOUR;
}

/**
 * @param {{ workMsToday?: number, workMsTotal?: number }} state
 * @param {Record<string, any>} [loop]
 */
export function summarizeQuota(state, loop) {
  const quota = normalizeQuota(loop);
  const workMsToday = Math.max(0, Number(state.workMsToday) || 0);
  const workMsTotal = Math.max(0, Number(state.workMsTotal) || 0);
  const remainingTodayMs = Math.max(0, quota.dailyHoursMax * MS_PER_HOUR - workMsToday);
  const remainingTotalMs = Math.max(0, quota.totalHoursGoal * MS_PER_HOUR - workMsTotal);
  return {
    ...quota,
    hoursToday: hoursFromMs(workMsToday),
    hoursTotal: hoursFromMs(workMsTotal),
    remainingTodayHours: hoursFromMs(remainingTodayMs),
    remainingTotalHours: hoursFromMs(remainingTotalMs),
    dailyQuotaSet: quota.dailyHoursMin > 0 || quota.dailyHoursMax > 0,
    totalQuotaSet: quota.totalHoursGoal > 0,
    dailyReached: dailyQuotaReached(workMsToday, loop),
    totalReached: totalGoalReached(workMsTotal, loop),
  };
}
