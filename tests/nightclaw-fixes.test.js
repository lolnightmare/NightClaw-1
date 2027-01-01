import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { isDreamOrMemoryMission, runNightclawLoop } from "../src/loop.js";
import { buildTurnMessage, localDayKey, nextLocalMidnight } from "../src/mission.js";
import { createToolExecutor } from "../src/tools.js";
import {
  RECENT_TYPED_LINE_WINDOW,
  isDuplicateTypedLine,
  validateTypedLineContent,
} from "../src/typeline.js";
import { resolveTypingStateFile } from "../src/typeline.js";
import { makeConfig, makeLoopPaths, makeTempDir } from "./helpers.js";

function clock(startMs) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    advance: (ms) => {
      nowMs += ms;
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

async function appendTypedLine(config, line) {
  await fs.mkdir(path.dirname(config.loop.typedLinesFile), { recursive: true });
  await fs.appendFile(config.loop.typedLinesFile, `${line}\n`, "utf8");
}

async function countTypedLines(config) {
  try {
    const text = await fs.readFile(config.loop.typedLinesFile, "utf8");
    return text.split(/\r?\n/u).filter((line) => line.trim() !== "").length;
  } catch {
    return 0;
  }
}

test("duplicate guard checks only the last 5 typed lines", () => {
  assert.equal(RECENT_TYPED_LINE_WINDOW, 5);
  const lines = Array.from({ length: 20 }, (_, index) => `local value${index} = {}`);
  assert.equal(isDuplicateTypedLine(lines[0], lines), false);
  assert.equal(isDuplicateTypedLine(lines[14], lines), false);
  assert.equal(isDuplicateTypedLine(lines[15], lines), true);
  assert.equal(isDuplicateTypedLine(`  ${lines[19]}  `, lines), true);
  const recent = lines.slice(-5);
  assert.equal(isDuplicateTypedLine(lines[0], recent), false);
  assert.equal(isDuplicateTypedLine(lines[19], recent), true);
});

test("relaxed typed-line guard accepts single-line Lua statements", () => {
  for (const line of [
    'local piece_type = "k"',
    "local from_r = math.floor(math.random() * 8) + 1",
    'local move = {r = "r", c = "c"}',
    "if move then",
    "-- a short comment",
    "move.c = 3",
    "end",
    "}",
    "42",
    "updateBoard(move)",
  ]) {
    assert.equal(validateTypedLineContent(line).ok, true, line);
  }
  assert.equal(validateTypedLineContent("local board = {}").ok, true);
  assert.equal(validateTypedLineContent("-- " + "x ".repeat(298)).ok, true);
  assert.equal(validateTypedLineContent("-- " + "x ".repeat(299)).ok, false);
});

test("typed-line guard keeps the hard junk blocks", () => {
  assert.equal(validateTypedLineContent("").ok, false);
  assert.equal(validateTypedLineContent("   ").ok, false);
  assert.equal(validateTypedLineContent("local a = 1\nlocal b = 2").ok, false);
  assert.equal(validateTypedLineContent("local a = 1\\nlocal b = 2").ok, false);
  assert.equal(validateTypedLineContent("local r = 4496").ok, false);
  assert.equal(validateTypedLineContent('local function ="k".."q"').ok, false);
  assert.equal(validateTypedLineContent("local foofoo = 1").ok, false);
  assert.equal(validateTypedLineContent("local col = 1").ok, true);
  assert.equal(validateTypedLineContent("local BOARD_SIZE = 8").ok, true);
  assert.equal(
    validateTypedLineContent('local START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1"').ok,
    true,
  );
  assert.equal(validateTypedLineContent("local function inside(r, c)").ok, true);
  assert.equal(validateTypedLineContent("if not inside(r, c) then return nil end").ok, true);
  assert.equal(validateTypedLineContent("local function inBounds(r, c)").ok, true);
  assert.equal(validateTypedLineContent("end end").ok, false);
  assert.equal(validateTypedLineContent("      end end end").ok, true);
});

test("typed-line guard accepts every real typed line in the fixture", async () => {
  const fixturePath = new URL("./fixtures/typed-real-lines.txt", import.meta.url);
  const text = await fs.readFile(fixturePath, "utf8");
  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "");
  assert.ok(lines.length > 0);
  const rejected = lines.filter((line) => !validateTypedLineContent(line).ok);
  assert.deepEqual(rejected, [], `${rejected.length} of ${lines.length} fixture lines rejected`);
});

test("turn message shows the real file tail and the open block count", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const workspaceDir = config.loop.workspaceDir;
    const target = "main.lua";
    const typed = Array.from({ length: 20 }, (_, index) => `local value${index} = ${index}`);
    typed.push("if move then", "function update()");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(workspaceDir, target), typed.join("\n") + "\n", "utf8");
    const typingStateFile = resolveTypingStateFile(config, paths);
    await fs.mkdir(path.dirname(typingStateFile), { recursive: true });
    await fs.writeFile(
      typingStateFile,
      JSON.stringify({ version: 1, currentFile: target }),
      "utf8",
    );
    const state = {
      dayKey: "2026-12-25",
      sessionId: "nightclaw-loop-2026-12-25",
      turnsToday: 3,
      lastOutput: "",
    };
    const message = buildTurnMessage("YOUR MISSION: build the app", state, 4, config, paths);
    assert.match(message, /Tail of current file main\.lua from disk:/);
    assert.match(message, /local value19 = 19/);
    assert.match(message, /if move then/);
    assert.match(message, /function update\(\)/);
    assert.doesNotMatch(message, /local value5 = 5/);
    assert.match(message, /Open blocks: 2 more function\/if\/for\/while\/do than end\. Close one before starting more\./);
    const openIndex = message.indexOf("Open blocks:");
    const tailIndex = message.indexOf("local value19 = 19");
    assert.ok(openIndex > tailIndex);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("turn message falls back to the typed-lines count when no target file is set", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const typedLinesFile = config.loop.typedLinesFile;
    const typed = Array.from({ length: 20 }, (_, index) => `local value${index} = ${index}`);
    typed.push("if move then", "function update()");
    await fs.mkdir(path.dirname(typedLinesFile), { recursive: true });
    await fs.writeFile(typedLinesFile, typed.join("\n") + "\n", "utf8");
    const state = { dayKey: "2026-12-25", sessionId: "nightclaw-loop-2026-12-25", turnsToday: 3, lastOutput: "" };
    const message = buildTurnMessage("YOUR MISSION: build the app", state, 4, config);
    assert.match(message, /Typed lines so far: 22\./);
    assert.match(message, /Open blocks: 2 more function\/if\/for\/while\/do than end/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("keyboard duplicate rejection does not echo the rejected line back", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    await appendTypedLine(config, "local board = {}");
    const executor = createToolExecutor({
      config,
      paths,
      cwd: config.loop.workspaceDir,
      env: { ...process.env, PATH: "" },
      platform: "linux",
      now: () => Date.parse("2026-12-25T10:00:00Z"),
    });
    const result = await executor.execute("keyboard", { action: "type", text: "local board = {}" });
    assert.equal(result.ok, false);
    assert.equal(result.duplicate, true);
    assert.equal(result.rejected, true);
    assert.equal(result.typed, false);
    assert.equal(result.line, null);
    assert.match(result.error, /already typed earlier/);
    assert.match(result.error, /Pick a different next line/);
    assert.doesNotMatch(result.error, /local board/);
    assert.doesNotMatch(result.error, /\{\}/);
    assert.equal(await countTypedLines(config), 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a turn with no typed-lines file growth is zero-line even when result.typedLines is positive", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    await appendTypedLine(config, "local existing = {}");
    const time = clock(Date.parse("2026-12-25T09:00:00Z"));
    const events = [];
    let turns = 0;
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      maxTurns: 2,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async () => {
        turns += 1;
        if (turns === 1) {
          return {
            output: "Reached the tool step limit (3). Stopping this turn.",
            exitCode: 0,
            typedLines: 3,
          };
        }
        return {
          output: "Reached the tool step limit (3). Stopping this turn.",
          exitCode: 0,
        };
      },
    });
    assert.equal(result.reason, "max-turns");
    assert.equal(turns, 2);
    const errors = events.filter((event) => event.type === "turn-error");
    assert.equal(errors.length, 1);
    assert.equal(errors.every((event) => event.zeroLines === true), true);
    const archived = events.find((event) => event.type === "session-archived");
    assert.ok(archived);
    assert.equal(archived.previousSessionId, "nightclaw-loop-2026-12-25");
    assert.equal(await countTypedLines(config), 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a turn whose typed-lines file grows is not zero-line even when result.typedLines is 0", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(Date.parse("2026-12-25T09:00:00Z"));
    const events = [];
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      maxTurns: 1,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async () => {
        await appendTypedLine(config, "local added = {}");
        return { output: "Working", exitCode: 0, typedLines: 0 };
      },
    });
    assert.equal(result.reason, "max-turns");
    assert.equal(events.some((event) => event.type === "turn-complete"), true);
    assert.equal(events.some((event) => event.type === "turn-error"), false);
    assert.equal(result.state.turnsToday, 1);
    assert.equal(result.state.zeroLineFailures, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("dream and memory-pass turns are not judged on typed lines", async () => {
  assert.equal(isDreamOrMemoryMission("YOUR MISSION: build the app"), false);
  assert.equal(isDreamOrMemoryMission("YOUR MISSION: run the dream pass"), true);
  assert.equal(isDreamOrMemoryMission("YOUR MISSION: memory pass"), true);
  assert.equal(
    isDreamOrMemoryMission("YOUR MISSION: update notes", "/box/nc-mission-dream.md"),
    true,
  );
  assert.equal(
    isDreamOrMemoryMission("YOUR MISSION: update notes", "/box/nc-mission-memory-pass.md"),
    true,
  );

  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    await appendTypedLine(config, "local existing = {}");
    const time = clock(Date.parse("2026-12-25T09:00:00Z"));
    const events = [];
    let turns = 0;
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: run the nightly dream pass and save memory notes",
      maxTurns: 3,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async () => {
        turns += 1;
        return { output: "Completed tool calls for the dream pass.", exitCode: 0 };
      },
    });
    assert.equal(result.reason, "max-turns");
    assert.equal(turns, 3);
    assert.equal(events.some((event) => event.type === "session-archived"), false);
    assert.equal(events.some((event) => event.type === "turn-error"), false);
    assert.equal(events.filter((event) => event.type === "turn-complete").length, 3);
    assert.equal(result.state.turnsToday, 3);
    assert.equal(result.state.zeroLineFailures, 0);
    assert.equal(result.state.sessionId, "nightclaw-loop-2026-12-25");
    assert.equal(await countTypedLines(config), 1);

    const memoryPaths = makeLoopPaths(path.join(tmp, "memory"), config);
    const memoryEvents = [];
    const memoryResult = await runNightclawLoop({
      config,
      paths: memoryPaths,
      mission: "YOUR MISSION: update notes from the last session",
      missionFile: "/box/nc-mission-memory.md",
      maxTurns: 2,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => memoryEvents.push(event),
      runTurn: async () => ({ output: "Saved memory notes.", exitCode: 0 }),
    });
    assert.equal(memoryResult.reason, "max-turns");
    assert.equal(memoryEvents.some((event) => event.type === "session-archived"), false);
    assert.equal(memoryEvents.some((event) => event.type === "turn-error"), false);
    assert.equal(memoryResult.state.turnsToday, 2);
    assert.equal(memoryResult.state.zeroLineFailures, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("day key and midnight use the Asia/Kolkata date", () => {
  assert.equal(localDayKey(Date.parse("2026-12-29T18:29:00Z")), "2026-12-29");
  assert.equal(localDayKey(Date.parse("2026-12-29T18:30:00Z")), "2026-12-30");
  assert.equal(localDayKey(Date.parse("2026-12-29T23:00:00Z")), "2026-12-30");
  const noonUtc = Date.parse("2026-12-29T12:00:00Z");
  assert.equal(nextLocalMidnight(noonUtc), Date.parse("2026-12-29T18:30:00Z"));
  assert.equal(localDayKey(nextLocalMidnight(noonUtc)), "2026-12-30");
  assert.equal(
    localDayKey(nextLocalMidnight(Date.parse("2026-12-29T18:30:00Z"))),
    "2026-12-31",
  );
});

test("a running loop rolls over to the new IST day and session at midnight", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    const time = clock(Date.parse("2026-12-29T18:25:00Z"));
    const events = [];
    const sessions = [];
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      maxTurns: 2,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async (request) => {
        sessions.push(request.sessionId);
        await appendTypedLine(config, "local step = {}");
        if (sessions.length === 1) {
          time.advance(10 * 60_000);
          return { output: "Working", exitCode: 0 };
        }
        return { output: "TASK COMPLETE", exitCode: 0 };
      },
    });
    assert.equal(result.reason, "TASK COMPLETE");
    assert.deepEqual(sessions, [
      "nightclaw-loop-2026-12-29",
      "nightclaw-loop-2026-12-30",
    ]);
    assert.equal(result.state.dayKey, "2026-12-30");
    assert.equal(result.state.sessionId, "nightclaw-loop-2026-12-30");
    assert.ok(
      events.some(
        (event) =>
          event.type === "session-start" &&
          event.previousDayKey === "2026-12-29" &&
          event.dayKey === "2026-12-30" &&
          event.sessionId === "nightclaw-loop-2026-12-30",
      ),
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("zero-line session rotation uses the new IST day key after midnight", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    await appendTypedLine(config, "local existing = {}");
    const time = clock(Date.parse("2026-12-29T18:29:00Z"));
    const events = [];
    let turns = 0;
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      maxTurns: 2,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async () => {
        turns += 1;
        if (turns === 2) {
          time.advance(10 * 60_000);
        }
        return {
          output: "Reached the tool step limit (3). Stopping this turn.",
          exitCode: 0,
          typedLines: 1,
        };
      },
    });
    assert.equal(result.reason, "max-turns");
    const archived = events.find((event) => event.type === "session-archived");
    assert.ok(archived);
    assert.equal(archived.previousSessionId, "nightclaw-loop-2026-12-29");
    assert.equal(archived.dayKey, "2026-12-30");
    assert.equal(archived.newSessionId, "nightclaw-loop-2026-12-30");
    assert.equal(result.state.dayKey, "2026-12-30");
    assert.equal(result.state.sessionId, "nightclaw-loop-2026-12-30");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a model-unavailable request is not a zero-line turn and does not rotate the session", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeLoopConfig(tmp);
    const paths = makeLoopPaths(tmp, config);
    await appendTypedLine(config, "local existing = {}");
    await fs.mkdir(path.dirname(paths.stateFile), { recursive: true });
    await fs.writeFile(
      paths.stateFile,
      JSON.stringify({
        version: 1,
        dayKey: "2026-12-25",
        sessionId: "nightclaw-loop-2026-12-25",
        turnsTotal: 0,
        turnsToday: 0,
        consecutiveErrors: 0,
        zeroLineFailures: 1,
        lastTurnAt: null,
        lastOutput: "",
        lastError: null,
        stopReason: null,
        wakeAt: null,
        restingUntil: null,
        workMsTotal: 0,
        workMsToday: 0,
        history: [],
      }),
      "utf8",
    );
    const time = clock(Date.parse("2026-12-25T09:00:00Z"));
    const events = [];
    let turns = 0;
    const result = await runNightclawLoop({
      config,
      paths,
      mission: "YOUR MISSION: build the app",
      maxTurns: 2,
      now: time.now,
      sleep: time.sleep,
      onEvent: (event) => events.push(event),
      runTurn: async () => {
        turns += 1;
        return {
          output: "",
          exitCode: null,
          error: "model request failed (HTTP 503): no slot available",
          modelUnavailable: true,
        };
      },
    });
    assert.equal(result.reason, "max-turns");
    assert.equal(turns, 2);
    const errors = events.filter((event) => event.type === "turn-error");
    assert.equal(errors.length, 2);
    assert.equal(errors.every((event) => event.zeroLines !== true), true);
    assert.equal(events.some((event) => event.type === "session-archived"), false);
    assert.equal(result.state.zeroLineFailures, 1);
    assert.equal(result.state.turnsToday, 0);
    assert.equal(await countTypedLines(config), 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
