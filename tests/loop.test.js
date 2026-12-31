import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { runNightclawLoop } from "../src/loop.js";
import { normalizeLoopState, readLoopState, writeLoopState } from "../src/loop-state.js";
import { localDayKey, nextLocalMidnight } from "../src/mission.js";
import { makeConfig, makeLoopPaths, makeTempDir } from "./helpers.js";

function clock(startMs) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    advance: (ms) => {
      nowMs += ms;
    },
    set: (ms) => {
      nowMs = ms;
    },
    sleep: async (ms) => {
      nowMs += ms;
    },
  };
}

function makeLoopConfig(tmp, overrides = {}) {
  const loop = {
    workspaceDir: path.join(tmp, "workspace"),
    idleMs: 10,
    waitForWake: false,
    typedLinesFile: path.join(tmp, "workspace", "typed-lines.txt"),
    ...(overrides.loop ?? {}),
  };
  return makeConfig(tmp, { ...overrides, loop });
}

async function typeNextLine(config) {
  await fs.mkdir(path.dirname(config.loop.typedLinesFile), { recursive: true });
  await fs.appendFile(config.loop.typedLinesFile, "local value = {}\n", "utf8");
}

test("a session keeps its daily counter past midnight and stops on QUOTA DONE", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(new Date(2026, 11, 25, 23, 59, 0).getTime());
    const requests = [];
    const outputs = ["Working on step 1", "Working on step 2", "QUOTA DONE for today"];
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      now: time.now,
      sleep: time.sleep,
      runTurn: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          time.advance(60_000);
        }
        await typeNextLine(config);
        return { output: outputs[requests.length - 1] ?? "", exitCode: 0 };
      },
    });
    assert.equal(result.stopped, true);
    assert.equal(result.reason, "QUOTA DONE");
    assert.equal(requests.length, 3);
    // All turns stay in the session for the IST day 2026-12-26, even past UTC midnight.
    assert.equal(requests[0]?.sessionId, "nightclaw-loop-2026-12-26");
    assert.equal(requests[1]?.sessionId, "nightclaw-loop-2026-12-26");
    assert.equal(requests[2]?.sessionId, "nightclaw-loop-2026-12-26");
    assert.equal(result.state.dayKey, "2026-12-26");
    assert.equal(result.state.turnsToday, 3);
    assert.equal(result.state.workMsToday, 60_000);
    assert.equal(result.state.wakeAt, nextLocalMidnight(time.now()));
    const memoryNote = await fs.readFile(paths.memoryFile, "utf8");
    assert.match(memoryNote, /Reason: QUOTA DONE/);
    assert.match(memoryNote, /Scheduled wake:/);
    const log = await fs.readFile(paths.logFile, "utf8");
    assert.match(log, /marker=QUOTA DONE/);
    const saved = await readLoopState(paths.stateFile);
    assert.equal(saved?.sessionId, "nightclaw-loop-2026-12-26");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("failed turns do not count as work hours and the loop retries without a restart", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const requests = [];
    const events = [];
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async (request) => {
        requests.push(request);
        if (requests.length === 1) {
          time.advance(60_000);
          return { output: "partial", exitCode: null, timedOut: true, error: "turn timed out" };
        }
        await typeNextLine(config);
        return { output: "Recovered and finished. TASK COMPLETE", exitCode: 0 };
      },
    });
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.sessionId, requests[1]?.sessionId);
    const errorEvent = events.find((event) => event.type === "turn-error");
    assert.equal(errorEvent?.timedOut, true);
    assert.equal(errorEvent?.retryInMs, 1000);
    assert.equal(result.reason, "TASK COMPLETE");
    assert.equal(result.state.lastError, null);
    assert.equal(result.state.wakeAt, null);
    assert.equal(result.state.workMsToday, 0);
    assert.equal(result.state.workMsTotal, 0);
    assert.match(await fs.readFile(paths.logFile, "utf8"), /error=/);
    assert.equal(result.state.consecutiveErrors, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("stops immediately when a stop file exists", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(path.dirname(paths.stopFile), { recursive: true });
    await fs.writeFile(paths.stopFile, "stop", "utf8");
    let called = false;
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      runTurn: async () => {
        called = true;
        return { output: "", exitCode: 0 };
      },
    });
    assert.equal(called, false);
    assert.equal(result.reason, "stop-file");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("stops on TASK COMPLETE with no scheduled wake and does not restart until reset", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      runTurn: async () => {
        await typeNextLine(config);
        return { output: "TASK COMPLETE", exitCode: 0 };
      },
    });
    assert.equal(result.reason, "TASK COMPLETE");
    assert.equal(result.state.wakeAt, null);
    let called = false;
    const again = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      runTurn: async () => {
        called = true;
        return { output: "", exitCode: 0 };
      },
    });
    assert.equal(again.reason, "TASK COMPLETE");
    assert.equal(called, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("honors a schedule_task rest request even when the turn ends with a stop marker", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const events = [];
    let turns = 0;
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push({ ...event, at: time.now() }),
      runTurn: async () => {
        turns += 1;
        if (turns === 1) {
          await fs.writeFile(
            paths.restRequestFile,
            JSON.stringify({
              wakeAt: time.now() + 30 * 60_000,
              minutes: 30,
              reason: "check the build",
              at: time.now(),
            }),
            "utf8",
          );
          await typeNextLine(config);
          return { output: "DAY DONE", exitCode: 0 };
        }
        await typeNextLine(config);
        return { output: "TASK COMPLETE", exitCode: 0 };
      },
    });
    assert.equal(turns, 2);
    assert.equal(result.reason, "TASK COMPLETE");
    const restStart = events.find((event) => event.type === "rest-start");
    assert.ok(restStart);
    assert.equal(restStart.reason, "check the build");
    assert.ok(restStart.wakeAt > restStart.at);
    const restEndIndex = events.findIndex((event) => event.type === "rest-end");
    const secondTurnIndex = events.findIndex((event) => event.type === "turn-start" && event.turn === 2);
    assert.ok(restEndIndex >= 0 && secondTurnIndex > restEndIndex);
    const memoryNote = await fs.readFile(paths.memoryFile, "utf8");
    assert.match(memoryNote, /rest memory note/);
    assert.match(memoryNote, /Reason: TASK COMPLETE/);
    const logText = await fs.readFile(paths.logFile, "utf8");
    assert.match(logText, /check the build/);
    await assert.rejects(() => fs.access(paths.restRequestFile));
    const saved = await readLoopState(paths.stateFile);
    assert.equal(saved?.restingUntil, null);
    assert.equal(saved?.workMsToday, 0);
    assert.equal("workMsSinceRest" in (saved ?? {}), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a cancel request (afterMinutes 0) does not rest", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const events = [];
    let turns = 0;
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async () => {
        turns += 1;
        if (turns === 1) {
          await fs.writeFile(
            paths.restRequestFile,
            JSON.stringify({ wakeAt: null, minutes: 0, reason: "cancel", at: time.now() }),
            "utf8",
          );
          await typeNextLine(config);
          return { output: "Working", exitCode: 0 };
        }
        await typeNextLine(config);
        return { output: "TASK COMPLETE", exitCode: 0 };
      },
    });
    assert.equal(turns, 2);
    assert.equal(result.reason, "TASK COMPLETE");
    assert.equal(events.some((event) => event.type === "rest-start"), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("stops automatically at the daily cap but not at the total goal", async () => {
  const tmp = await makeTempDir();
  try {
    const daily = makeLoopConfig(tmp, {
      loop: {
        workspaceDir: path.join(tmp, "workspace"),
        idleMs: 10,
        waitForWake: false,
        dailyHoursMin: 0,
        dailyHoursMax: 0.001,
        totalHoursGoal: 0,
      },
    });
    const dailyPaths = makeLoopPaths(path.join(tmp, "daily"), daily.config);
    const dailyTime = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const dailyResult = await runNightclawLoop({
      config: daily.config,
      paths: dailyPaths,
      mission: "YOUR MISSION: build the app",
      now: dailyTime.now,
      sleep: dailyTime.sleep,
      runTurn: async () => {
        dailyTime.advance(5_000);
        await typeNextLine(daily.config);
        return { output: "Working", exitCode: 0 };
      },
    });
    assert.equal(dailyResult.reason, "QUOTA DONE");
    assert.equal(dailyResult.turnsRun, 1);
    assert.match(await fs.readFile(dailyPaths.memoryFile, "utf8"), /Reason: QUOTA DONE/);

    const total = makeLoopConfig(tmp, {
      loop: {
        workspaceDir: path.join(tmp, "workspace"),
        idleMs: 10,
        waitForWake: false,
        dailyHoursMin: 0,
        dailyHoursMax: 13,
        totalHoursGoal: 0.001,
      },
    });
    const totalPaths = makeLoopPaths(path.join(tmp, "total"), total.config);
    const totalTime = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const totalResult = await runNightclawLoop({
      config: total.config,
      paths: totalPaths,
      mission: "YOUR MISSION: build the app",
      maxTurns: 1,
      now: totalTime.now,
      sleep: totalTime.sleep,
      runTurn: async () => {
        totalTime.advance(5_000);
        await typeNextLine(total.config);
        return { output: "Working", exitCode: 0 };
      },
    });
    assert.equal(totalResult.reason, "max-turns");
    assert.ok(totalResult.state.workMsTotal >= 0.001 * 3_600_000);
    assert.notEqual(totalResult.state.stopReason, "TASK COMPLETE");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a QUOTA DONE marker is accepted only after the configured daily minimum", async () => {
  const tmp = await makeTempDir();
  try {
    const configFor = (name) =>
      makeLoopConfig(tmp, {
        loop: {
          workspaceDir: path.join(tmp, "workspace"),
          idleMs: 10,
          waitForWake: false,
          dailyHoursMin: 10,
          dailyHoursMax: 13,
          totalHoursGoal: 0,
        },
      });
    const early = configFor("early");
    const earlyPaths = makeLoopPaths(path.join(tmp, "early"), early.config);
    const earlyTime = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const earlyEvents = [];
    let earlyTurns = 0;
    const earlyResult = await runNightclawLoop({
      config: early.config,
      paths: earlyPaths,
      mission: "YOUR MISSION: build the app",
      now: earlyTime.now,
      sleep: earlyTime.sleep,
      onEvent: (event) => earlyEvents.push(event),
      runTurn: async () => {
        earlyTurns += 1;
        if (earlyTurns === 1) {
          earlyTime.advance(3_600_000);
          await typeNextLine(early.config);
          return { output: "QUOTA DONE", exitCode: 0 };
        }
        await typeNextLine(early.config);
        return { output: "TASK COMPLETE", exitCode: 0 };
      },
    });
    assert.equal(earlyTurns, 2);
    assert.equal(earlyResult.reason, "TASK COMPLETE");
    const earlyComplete = earlyEvents.find((event) => event.type === "turn-complete");
    assert.equal(earlyComplete?.marker, null);

    const reached = configFor("reached");
    const reachedPaths = makeLoopPaths(path.join(tmp, "reached"), reached.config);
    const reachedTime = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const reachedResult = await runNightclawLoop({
      config: reached.config,
      paths: reachedPaths,
      mission: "YOUR MISSION: build the app",
      now: reachedTime.now,
      sleep: reachedTime.sleep,
      runTurn: async () => {
        reachedTime.advance(10 * 3_600_000);
        await typeNextLine(reached.config);
        return { output: "QUOTA DONE", exitCode: 0 };
      },
    });
    assert.equal(reachedResult.reason, "QUOTA DONE");
    assert.equal(reachedResult.turnsRun, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("waitForWake sleeps until next midnight and starts a new session", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp, {
      loop: {
        workspaceDir: path.join(tmp, "workspace"),
        idleMs: 10,
        waitForWake: true,
        dailyHoursMin: 0,
        dailyHoursMax: 0.001,
        totalHoursGoal: 0,
      },
    });
    const paths = makeLoopPaths(tmp, config);
    const start = new Date(2026, 11, 25, 9, 0, 0).getTime();
    const time = clock(start);
    const sessions = [];
    const events = [];
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      waitForWake: true,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async (request) => {
        sessions.push(request.sessionId);
        if (sessions.length === 1) {
          time.advance(5_000);
          await typeNextLine(config);
          return { output: "Working", exitCode: 0 };
        }
        await typeNextLine(config);
        return { output: "TASK COMPLETE", exitCode: 0 };
      },
    });
    assert.equal(result.reason, "TASK COMPLETE");
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0], "nightclaw-loop-2026-12-25");
    assert.equal(sessions[1], "nightclaw-loop-2026-12-26");
    assert.ok(events.some((event) => event.type === "session-start" && event.dayKey === "2026-12-26"));
    assert.equal(localDayKey(time.now()), "2026-12-26");
    assert.equal(result.state.turnsToday, 1);
    assert.equal(result.state.dayKey, "2026-12-26");
    const memoryNote = await fs.readFile(paths.memoryFile, "utf8");
    assert.match(memoryNote, /Reason: QUOTA DONE/);
    assert.match(memoryNote, /Reason: TASK COMPLETE/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("once mode and maxTurns stop cleanly, and mission is required", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(new Date(2026, 11, 25, 9, 0, 0).getTime());
    const once = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      once: true,
      now: time.now,
      sleep: time.sleep,
      runTurn: async () => {
        await typeNextLine(config);
        return { output: "working", exitCode: 0 };
      },
    });
    assert.equal(once.reason, "once");
    assert.equal(once.turnsRun, 1);

    const paths2 = makeLoopPaths(path.join(tmp, "max"), config);
    const limited = await runNightclawLoop({
      config,
      paths: paths2,
      mission: "YOUR MISSION: build the app",
      maxTurns: 2,
      now: time.now,
      sleep: time.sleep,
      runTurn: async () => {
        await typeNextLine(config);
        return { output: "working", exitCode: 0 };
      },
    });
    assert.equal(limited.reason, "max-turns");
    assert.equal(limited.turnsRun, 2);

    await assert.rejects(
      () =>
        runNightclawLoop({
          config,
          paths,
          mission: "   ",
          runTurn: async () => ({ output: "", exitCode: 0 }),
        }),
      /non-empty mission prompt/,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("normalizes old version 1 loop states and keeps memory notes safe", async () => {
  const oldState = {
    version: 1,
    dayKey: "2026-12-24",
    sessionId: "nightclaw-loop-2026-12-24",
    turnsTotal: 4,
    turnsToday: 2,
    consecutiveErrors: 1,
    lastTurnAt: 10,
    lastOutput: "previous output",
    lastError: "old error",
    stopReason: "DAY DONE",
    wakeAt: 20,
    workMsSinceRest: 5000,
    history: [{ dayKey: "2026-12-24", turn: 1, at: 5, summary: "one" }, { bad: true }],
  };
  const normalized = normalizeLoopState(oldState);
  assert.equal(normalized?.turnsTotal, 4);
  assert.equal(normalized?.workMsTotal, 0);
  assert.equal(normalized?.workMsToday, 0);
  assert.equal(normalized?.restingUntil, null);
  assert.equal("workMsSinceRest" in (normalized ?? {}), false);
  assert.equal(normalized?.history.length, 1);
  assert.equal(normalizeLoopState({ version: 2 }), null);
  const clamped = normalizeLoopState({
    ...oldState,
    turnsTotal: -4,
    turnsToday: 2.9,
    consecutiveErrors: -1,
    zeroLineFailures: -2,
  });
  assert.equal(clamped?.turnsTotal, 0);
  assert.equal(clamped?.turnsToday, 2);
  assert.equal(clamped?.consecutiveErrors, 0);
  assert.equal(clamped?.zeroLineFailures, 0);
});

test("a same-day zero-line session archive keeps daily turns and hours", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(Date.parse("2026-12-25T09:00:00Z"));
    const { writeLoopState, createFreshState } = await import("../src/loop-state.js");
    const state = createFreshState("2026-12-25", "nightclaw-loop");
    state.turnsToday = 4;
    state.workMsToday = 3_600_000;
    state.workMsTotal = 7_200_000;
    await writeLoopState(paths.stateFile, state);
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      maxTurns: 2,
      now: time.now,
      sleep: time.sleep,
      runTurn: async () => ({
        output: "Reached the tool step limit (3). Stopping this turn.",
        exitCode: 0,
        typedLines: 1,
      }),
    });
    assert.equal(result.reason, "max-turns");
    assert.equal(result.state.turnsToday, 4);
    assert.equal(result.state.workMsToday, 3_600_000);
    assert.equal(result.state.workMsTotal, 7_200_000);
    assert.equal(result.state.sessionId, "nightclaw-loop-2026-12-25");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
