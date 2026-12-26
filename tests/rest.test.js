import test from "node:test";
import assert from "node:assert/strict";
import {
  MS_PER_HOUR,
  dailyMinimumReached,
  dailyQuotaReached,
  formatHours,
  hoursFromMs,
  normalizeQuota,
  summarizeQuota,
  totalGoalReached,
} from "../src/quota.js";
import {
  buildSystemPrompt,
  buildTurnMessage,
  detectStopMarker,
  extractMission,
  formatLoopMemoryNote,
  formatRestNote,
  localDayKey,
  nextLocalMidnight,
} from "../src/mission.js";
import { planRestRequest } from "../src/loop.js";

test("quota is off by default and opt-in when configured", () => {
  const unset = normalizeQuota({});
  assert.deepEqual(unset, { dailyHoursMin: 0, dailyHoursMax: 0, totalHoursGoal: 0 });
  assert.equal(dailyQuotaReached(500 * MS_PER_HOUR, {}), false);
  assert.equal(totalGoalReached(1000 * MS_PER_HOUR, {}), false);
  assert.equal(dailyMinimumReached(0, {}), true);
  const summary = summarizeQuota({ workMsToday: 5 * MS_PER_HOUR, workMsTotal: 100 * MS_PER_HOUR }, {});
  assert.equal(summary.hoursToday, 5);
  assert.equal(summary.hoursTotal, 100);
  assert.equal(summary.dailyQuotaSet, false);
  assert.equal(summary.totalQuotaSet, false);

  const loop = { dailyHoursMin: 10, dailyHoursMax: 13, totalHoursGoal: 184 };
  assert.equal(normalizeQuota(loop).totalHoursGoal, 184);
  assert.equal(hoursFromMs(MS_PER_HOUR), 1);
  assert.equal(formatHours(1.5 * MS_PER_HOUR), "1.50h");
  assert.equal(dailyQuotaReached(12 * MS_PER_HOUR, loop), false);
  assert.equal(dailyQuotaReached(13 * MS_PER_HOUR, loop), true);
  assert.equal(totalGoalReached(183 * MS_PER_HOUR, loop), false);
  assert.equal(totalGoalReached(184 * MS_PER_HOUR, loop), true);
  assert.equal(dailyMinimumReached(9 * MS_PER_HOUR, loop), false);
  assert.equal(dailyMinimumReached(10 * MS_PER_HOUR, loop), true);
  const configured = summarizeQuota(
    { workMsToday: 5 * MS_PER_HOUR, workMsTotal: 100 * MS_PER_HOUR },
    loop,
  );
  assert.equal(configured.dailyQuotaSet, true);
  assert.equal(configured.totalQuotaSet, true);
  assert.equal(configured.remainingTodayHours, 8);
  assert.equal(configured.remainingTotalHours, 84);
  assert.equal(normalizeQuota({ dailyHoursMin: 12, dailyHoursMax: 8 }).dailyHoursMax, 12);
});

test("rest plans honor schedule_task requests and cancel on zero or past times", () => {
  const now = 1_000_000;
  const plan = planRestRequest(
    { wakeAt: now + 30 * 60_000, minutes: 30, reason: "check build", at: now },
    now,
  );
  assert.deepEqual(plan, {
    cancel: false,
    wakeAt: now + 30 * 60_000,
    minutes: 30,
    reason: "check build",
  });
  const derived = planRestRequest({ minutes: 5, reason: "x", at: now }, now);
  assert.equal(derived?.wakeAt, now + 5 * 60_000);
  assert.equal(planRestRequest({ wakeAt: null, minutes: 0, reason: "cancel", at: now }, now)?.cancel, true);
  assert.equal(planRestRequest({ wakeAt: now - 1, minutes: 5, reason: "late", at: now }, now)?.cancel, true);
  assert.equal(planRestRequest(null, now), null);
});

test("mission extraction, stop markers, day boundaries and generic prompts", () => {
  const text = [
    "# Agent notes",
    "Intro text.",
    "",
    "## YOUR MISSION",
    "Do the task given in the user message.",
    "",
    "Fix your own errors.",
    "",
    "## Other section",
    "Ignore this.",
  ].join("\n");
  const mission = extractMission(text);
  assert.match(mission, /YOUR MISSION/);
  assert.match(mission, /Do the task given/);
  assert.match(mission, /Fix your own errors\./);
  assert.doesNotMatch(mission, /Ignore this/);
  assert.equal(extractMission("  Build the app.  "), "Build the app.");

  assert.equal(detectStopMarker("All done. QUOTA DONE"), "QUOTA DONE");
  assert.equal(detectStopMarker("TASK COMPLETE"), "TASK COMPLETE");
  assert.equal(detectStopMarker("DAY DONE and QUOTA DONE"), "QUOTA DONE");
  assert.equal(detectStopMarker("still working"), null);

  const noon = new Date(2026, 11, 25, 12, 0, 0).getTime();
  assert.equal(localDayKey(noon), "2026-12-25");
  assert.equal(localDayKey(nextLocalMidnight(noon)), "2026-12-26");

  const state = {
    version: 1,
    dayKey: "2026-12-25",
    sessionId: "nightclaw-loop-2026-12-25",
    turnsTotal: 2,
    turnsToday: 2,
    consecutiveErrors: 0,
    lastTurnAt: 1,
    lastOutput: "Fixed the timer.",
    lastError: null,
    stopReason: null,
    wakeAt: null,
    restingUntil: null,
    workMsTotal: 2 * MS_PER_HOUR,
    workMsToday: MS_PER_HOUR,
    history: [],
  };

  const plainConfig = { loop: { workspaceDir: "/work/app" } };
  const plainMessage = buildTurnMessage(
    "YOUR MISSION: ship\n\nKeep this blank line.",
    state,
    3,
    plainConfig,
  );
  assert.match(plainMessage, /YOUR MISSION: ship\n\nKeep this blank line\./);
  assert.match(plainMessage, /Fixed the timer\./);
  assert.match(plainMessage, /Completed turns today: 2/);
  assert.doesNotMatch(plainMessage, /Hours today:|Hours total:|Daily quota/);
  assert.doesNotMatch(
    plainMessage,
    /green timer|devlog|game loads|GitHub sync|Cupid|Chess Roulette|184|10 to 13/iu,
  );
  const plainSystem = buildSystemPrompt({
    config: plainConfig,
    paths: { stateDir: "/state" },
    cwd: "/work",
  });
  assert.match(plainSystem, /You are NightClaw/);
  assert.match(plainSystem, /\/work\/app/);
  assert.match(plainSystem, /schedule_task/);
  assert.match(plainSystem, /QUOTA DONE, DAY DONE, or TASK COMPLETE/);
  assert.match(plainSystem, /memory_note/);
  assert.doesNotMatch(plainSystem, /Daily quota|Total goal/);
  assert.doesNotMatch(
    plainSystem,
    /green timer|devlog|game loads|GitHub sync|Cupid|Chess Roulette/iu,
  );

  const quotaConfig = {
    loop: { dailyHoursMin: 10, dailyHoursMax: 13, totalHoursGoal: 184, workspaceDir: "/work/app" },
  };
  const message = buildTurnMessage("YOUR MISSION: ship", state, 3, quotaConfig);
  assert.match(message, /Daily quota: 10 to 13 hours/);
  assert.match(message, /Total goal: 184 hours/);
  assert.doesNotMatch(message, /Hours today:|Hours total:|remaining|1\.00h|2\.00h/iu);
  const maxOnly = buildTurnMessage(
    "YOUR MISSION: ship",
    state,
    3,
    { loop: { dailyHoursMax: 13 } },
  );
  assert.match(maxOnly, /Daily quota: 13 hours of work each day\./);
  assert.doesNotMatch(maxOnly, /Total goal:|Hours today:|Hours total:/);
  const minOnly = buildTurnMessage(
    "YOUR MISSION: ship",
    state,
    3,
    { loop: { dailyHoursMin: 10 } },
  );
  assert.match(minOnly, /Daily quota: 10 to 10 hours of work each day\./);
  assert.doesNotMatch(minOnly, /Total goal:|Hours today:|Hours total:/);
  const system = buildSystemPrompt({
    config: quotaConfig,
    paths: { stateDir: "/state" },
    cwd: "/work",
  });
  assert.match(system, /Daily quota: 10 to 13 hours/);
  assert.match(system, /Total goal: 184 hours/);

  const stopNote = formatLoopMemoryNote(
    { ...state, stopReason: "QUOTA DONE", wakeAt: 42 },
    "QUOTA DONE",
    1000,
    quotaConfig,
  );
  assert.match(stopNote, /Reason: QUOTA DONE/);
  assert.match(stopNote, /Daily quota: 10 to 13 hours/);
  assert.match(stopNote, /Total goal: 184 hours/);
  assert.doesNotMatch(stopNote, /Hours today:|Hours total:|1\.00h|2\.00h/iu);
  assert.match(stopNote, /Scheduled wake: 1970-01-01T00:00:00\.042Z/);
  const plainNote = formatLoopMemoryNote({ ...state, wakeAt: null }, "DAY DONE", 1000, plainConfig);
  assert.doesNotMatch(plainNote, /Hours today:|Hours total:|Daily quota|Total goal/);
  const restNote = formatRestNote(state, 1000, 2000, quotaConfig);
  assert.match(restNote, /rest memory note/);
  assert.match(restNote, /Scheduled wake: 1970-01-01T00:00:02\.000Z/);
});
