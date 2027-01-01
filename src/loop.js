import fs from "node:fs/promises";
import {
  appendTextFile,
  fileExists,
  oneLine,
  readJsonFile,
  sanitizeId,
  sleep as defaultSleep,
  truncate,
  writeJsonFile,
} from "./util.js";
import { createLoopPaths } from "./config.js";
import {
  buildTurnMessage,
  detectStopMarker,
  formatLoopMemoryNote,
  formatRestNote,
  localDayKey,
  nextLocalMidnight,
  SHORT_PROMPT_ZERO_LINE_FAILURES,
} from "./mission.js";
import {
  createFreshState,
  readLoopState,
  writeLoopState,
} from "./loop-state.js";
import {
  resolveTypedLinesFile,
  resolveTypingStateFile,
  readTypingState,
  writeTypingState,
  normalizeTypingState,
  readTextFileIfExistsSync,
  readTypedLines,
} from "./typeline.js";
import { dailyMinimumReached, dailyQuotaReached } from "./quota.js";

const DEFAULT_SESSION_PREFIX = "nightclaw-loop";
const DEFAULT_TURN_TIMEOUT_MS = 900_000;
const DEFAULT_IDLE_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
const MAX_HISTORY_ENTRIES = 50;
const MAX_LAST_OUTPUT_CHARS = 4_000;
const MAX_SUMMARY_CHARS = 240;

/**
 * @param {string} reason
 * @returns {boolean}
 */
function isMarker(reason) {
  return reason === "QUOTA DONE" || reason === "DAY DONE" || reason === "TASK COMPLETE";
}

/**
 * A dream or memory pass does not type Lua lines. Do not judge it on typed lines.
 * @param {string} mission
 * @param {string} [missionFile]
 * @returns {boolean}
 */
export function isDreamOrMemoryMission(mission, missionFile = "") {
  const text = String(mission ?? "");
  if (/\bdream(?:ing)?\b|\bmemory[\s_-]+(?:pass|cycle|consolidation)\b/iu.test(text)) {
    return true;
  }
  const file = String(missionFile ?? "").replace(/\\/gu, "/");
  const base = file.slice(file.lastIndexOf("/") + 1);
  return /(?:^|[._-])(?:dream(?:ing)?|memory(?:[._-]?pass)?)(?:[._-]|$)/iu.test(base);
}

/**
 * Turn a rest-request.json record into a rest plan. A non-positive
 * afterMinutes value, or a wake time that is not in the future, cancels the
 * rest.
 * @param {any} request
 * @param {number} nowMs
 */
export function planRestRequest(request, nowMs) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return null;
  }
  const record = /** @type {Record<string, any>} */ (request);
  const minutes = Number(record.minutes);
  const at = Number(record.at);
  let wakeAt =
    typeof record.wakeAt === "number" && Number.isFinite(record.wakeAt) ? record.wakeAt : null;
  if (wakeAt === null && Number.isFinite(minutes) && minutes > 0 && Number.isFinite(at)) {
    wakeAt = at + minutes * 60_000;
  }
  if (!Number.isFinite(minutes) || minutes <= 0 || wakeAt === null || wakeAt <= nowMs) {
    return { cancel: true, wakeAt: null, minutes: 0, reason: String(record.reason ?? "") };
  }
  return {
    cancel: false,
    wakeAt,
    minutes,
    reason: String(record.reason ?? "").trim() || "scheduled task",
  };
}

/**
 * Run the persistent NightClaw agent loop with one steady session per day.
 *
 * @param {{
 *   config?: any,
 *   paths?: ReturnType<typeof createLoopPaths>,
 *   stateDir?: string,
 *   mission: string,
 *   missionFile?: string,
 *   runTurn: (request: { sessionId: string, message: string, timeoutMs: number, turn: number }) => Promise<{ output: string, exitCode?: number | null, timedOut?: boolean, error?: string, modelUnavailable?: boolean, typedLines?: number, typingMode?: boolean }>,
 *   now?: () => number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   onEvent?: (event: any) => void,
 *   signal?: AbortSignal,
 *   turnTimeoutMs?: number,
 *   idleMs?: number,
 *   maxTurns?: number,
 *   once?: boolean,
 *   waitForWake?: boolean
 * }} options
 */
export async function runNightclawLoop(options) {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const emit = options.onEvent ?? (() => undefined);
  const config = options.config ?? {};
  const paths = options.paths ?? createLoopPaths(options.stateDir ?? config.stateDir ?? ".", config);
  const loopConfig = config.loop ?? {};
  const sessionPrefix =
    String(config.agent?.sessionPrefix || "").trim() || DEFAULT_SESSION_PREFIX;
  const turnTimeoutMs = Math.max(
    1_000,
    options.turnTimeoutMs ??
      (Number(config.agent?.turnTimeoutSeconds ?? 900) || 900) * 1_000,
  );
  const idleMs = Math.max(0, options.idleMs ?? Number(loopConfig.idleMs ?? DEFAULT_IDLE_MS));
  const maxTurns = Math.max(0, options.maxTurns ?? 0);
  const once = options.once === true;
  const waitForWake = options.waitForWake === true;
  const mission = String(options.mission ?? "").trim();
  if (!mission) {
    throw new Error("nightclaw agent loop requires a non-empty mission prompt");
  }
  const dreamOrMemoryMission = isDreamOrMemoryMission(mission, options.missionFile);

  /** @type {any} */
  let state = await readLoopState(paths.stateFile);
  let turnsRun = 0;
  const signal = options.signal;

  /**
   * Reset the per-session counters and start a new session for the day of
   * `timestampMs`.
   * @param {any} current
   * @param {number} timestampMs
   */
  const startSession = async (current, timestampMs) => {
    const previousDayKey = current.dayKey;
    const previousSessionId = current.sessionId;
    const dayKey = localDayKey(timestampMs);
    current.dayKey = dayKey;
    current.sessionId = `${sessionPrefix}-${dayKey}`;
    current.turnsToday = 0;
    current.workMsToday = 0;
    current.restingUntil = null;
    current.stopReason = null;
    current.wakeAt = null;
    current.consecutiveErrors = 0;
    current.zeroLineFailures = 0;
    current.lastError = null;
    await writeLoopState(paths.stateFile, current);
    emit({
      type: "session-start",
      previousDayKey,
      previousSessionId,
      dayKey,
      sessionId: current.sessionId,
    });
  };

  /**
   * @param {string} reason
   * @param {number} at
   * @param {any} current
   * @param {{ skipNote?: boolean }} [extra]
   */
  const finish = async (reason, at, current, extra = {}) => {
    current.stopReason = reason;
    await writeLoopState(paths.stateFile, current);
    if (!extra.skipNote && isMarker(reason)) {
      await appendTextFile(
        paths.memoryFile,
        `${formatLoopMemoryNote(current, reason, at, config)}\n`,
      );
    }
    emit({ type: "stop", reason, wakeAt: current.wakeAt });
    return {
      stopped: true,
      reason,
      state: current,
      sessionId: current.sessionId,
      turnsRun,
    };
  };

  /**
   * Record a marker stop. When waitForWake is on and the wake time is in the
   * future, write the memory note, sleep until the wake, then start a new
   * session and continue. Returns null when the loop must continue.
   * @param {"QUOTA DONE" | "DAY DONE" | "TASK COMPLETE"} reason
   * @param {number} at
   * @param {any} current
   * @param {number | null} wakeAt
   */
  const stopOrWait = async (reason, at, current, wakeAt) => {
    current.stopReason = reason;
    current.wakeAt = wakeAt;
    await writeLoopState(paths.stateFile, current);
    await appendTextFile(
      paths.memoryFile,
      `${formatLoopMemoryNote(current, reason, at, config)}\n`,
    );
    await appendTextFile(
      paths.logFile,
      `${new Date(at).toISOString()} session=${current.sessionId} marker=${reason} wake=${wakeAt ? new Date(wakeAt).toISOString() : "-"}\n`,
    );
    emit({ type: "stop", reason, wakeAt });
    if (waitForWake && wakeAt !== null && wakeAt > at && !signal?.aborted) {
      emit({ type: "idle", sleepMs: wakeAt - at });
      await sleep(wakeAt - at, signal);
      if (signal?.aborted) {
        return null;
      }
      await startSession(current, now());
      return null;
    }
    return {
      stopped: true,
      reason,
      state: current,
      sessionId: current.sessionId,
      turnsRun,
    };
  };

  /**
   * Rest until wakeAt when the time is still in the future.
   * @param {any} current
   * @param {number} wakeAt
   * @param {string} reason
   * @returns {Promise<boolean>} false when the loop was aborted
   */
  const restUntil = async (current, wakeAt, reason) => {
    const at = now();
    if (wakeAt <= at) {
      current.restingUntil = null;
      await writeLoopState(paths.stateFile, current);
      return true;
    }
    current.restingUntil = wakeAt;
    await writeLoopState(paths.stateFile, current);
    await appendTextFile(
      paths.memoryFile,
      `${formatRestNote(current, at, wakeAt, config)}\n`,
    );
    await appendTextFile(
      paths.logFile,
      `${new Date(at).toISOString()} session=${current.sessionId} rest=${new Date(wakeAt).toISOString()} reason=${JSON.stringify(reason)}\n`,
    );
    emit({ type: "rest-start", wakeAt, reason });
    await sleep(Math.max(0, wakeAt - now()), signal);
    if (signal?.aborted) {
      return false;
    }
    current.restingUntil = null;
    await writeLoopState(paths.stateFile, current);
    emit({ type: "rest-end", at: now() });
    return true;
  };

  /**
   * Take the saved schedule from rest-request.json, if any. The file is
   * removed after it is read.
   * @returns {Promise<any>}
   */
  const takeRestRequest = async () => {
    if (!paths.restRequestFile) {
      return null;
    }
    const request = await readJsonFile(paths.restRequestFile, null);
    if (request !== null) {
      await fs.rm(paths.restRequestFile, { force: true }).catch(() => undefined);
    }
    return request;
  };

  /**
   * Apply a saved rest request. Returns false when the loop was aborted.
   * @param {any} current
   * @param {number} at
   */
  const applyRestRequest = async (current, at) => {
    const request = await takeRestRequest();
    const plan = planRestRequest(request, at);
    if (!plan) {
      return true;
    }
    if (plan.cancel || plan.wakeAt === null) {
      if (typeof current.restingUntil === "number") {
        current.restingUntil = null;
        await writeLoopState(paths.stateFile, current);
      }
      return true;
    }
    return restUntil(current, plan.wakeAt, plan.reason);
  };

  while (true) {
    const nowMs = now();
    const dayKey = localDayKey(nowMs);
    if (!state) {
      state = createFreshState(dayKey, sessionPrefix);
    }
    const current = state;

    if (signal?.aborted) {
      return finish("aborted", now(), current, { skipNote: true });
    }

    // Honor a stop marker saved by an earlier process. The mission stays
    // complete until the state file is reset. Quota and day stops wait for
    // their wake time and then start a new session.
    if (current.stopReason && isMarker(current.stopReason)) {
      if (current.stopReason === "TASK COMPLETE" && current.wakeAt === null) {
        emit({ type: "stop", reason: "TASK COMPLETE", wakeAt: null });
        return {
          stopped: true,
          reason: "TASK COMPLETE",
          state: current,
          sessionId: current.sessionId,
          turnsRun,
        };
      }
      if (typeof current.wakeAt === "number" && current.wakeAt > nowMs) {
        emit({ type: "idle", sleepMs: current.wakeAt - nowMs });
        await sleep(current.wakeAt - nowMs, signal);
        if (signal?.aborted) {
          return finish("aborted", now(), current, { skipNote: true });
        }
        await startSession(current, now());
        continue;
      }
      await startSession(current, now());
      continue;
    } else if (current.stopReason) {
      current.stopReason = null;
      current.wakeAt = null;
    }

    // Roll over to the new session when the IST day changes while running.
    if (current.dayKey !== dayKey) {
      await startSession(current, nowMs);
      continue;
    }

    // Honor a rest schedule saved by an earlier process.
    if (typeof current.restingUntil === "number") {
      if (current.restingUntil > nowMs) {
        emit({ type: "idle", sleepMs: current.restingUntil - nowMs });
        await sleep(current.restingUntil - nowMs, signal);
        if (signal?.aborted) {
          return finish("aborted", now(), current, { skipNote: true });
        }
      }
      current.restingUntil = null;
      await writeLoopState(paths.stateFile, current);
      emit({ type: "rest-end", at: now() });
      continue;
    }

    // Honor a rest request saved by an earlier process before the next turn.
    await applyRestRequest(current, now());
    if (signal?.aborted) {
      return finish("aborted", now(), current, { skipNote: true });
    }

    if (paths.stopFile && (await fileExists(paths.stopFile))) {
      return finish("stop-file", now(), current, { skipNote: true });
    }

    if (dailyQuotaReached(current.workMsToday, loopConfig)) {
      const stopped = await stopOrWait("QUOTA DONE", now(), current, nextLocalMidnight(now()));
      if (stopped) {
        return stopped;
      }
      if (signal?.aborted) {
        return finish("aborted", now(), current, { skipNote: true });
      }
      continue;
    }
    if (maxTurns > 0 && turnsRun >= maxTurns) {
      return finish("max-turns", now(), current, { skipNote: true });
    }
    if (once && turnsRun >= 1) {
      return finish("once", now(), current, { skipNote: true });
    }

    if (dreamOrMemoryMission && Number(current.zeroLineFailures ?? 0) !== 0) {
      current.zeroLineFailures = 0;
      await writeLoopState(paths.stateFile, current);
    }
    const turnNumber = current.turnsToday + 1;
    let message = buildTurnMessage(mission, current, turnNumber, config, paths);
    try {
      const pending = await readJsonFile(paths.chatInputFile, []);
      const inputs = Array.isArray(pending)
        ? pending
            .map((entry) => (entry && typeof entry.text === "string" ? entry.text.trim() : ""))
            .filter(Boolean)
        : [];
      if (inputs.length > 0) {
        message += `\n\n---\nUser messages since last turn:\n${inputs
          .map((text, index) => `${index + 1}. ${text}`)
          .join("\n")}`;
      }
      await writeJsonFile(paths.chatInputFile, []);
    } catch {
      // Keep the turn running even if the chat input file is unreadable.
    }
    emit({ type: "turn-start", dayKey: current.dayKey, sessionId: current.sessionId, turn: turnNumber });
    const turnStartedAt = now();
    const typedLinesFile = resolveTypedLinesFile(config);
    const typedLinesBefore = (await readTypedLines(typedLinesFile)).length;
    /** @type {{ output: string, exitCode?: number | null, timedOut?: boolean, error?: string, modelUnavailable?: boolean, typedLines?: number, typingMode?: boolean }} */
    let result;
    try {
      result = await options.runTurn({
        sessionId: current.sessionId,
        message,
        timeoutMs: turnTimeoutMs,
        turn: turnNumber,
      });
    } catch (error) {
      result = { output: "", error: error instanceof Error ? error.message : String(error) };
    }
    turnsRun += 1;
    const finishedAt = now();
    const elapsedMs = Math.max(0, finishedAt - turnStartedAt);

    const failed =
      result.timedOut === true ||
      Boolean(result.error) ||
      (typeof result.exitCode === "number" && result.exitCode !== 0);
    const typedLinesAfter = (await readTypedLines(typedLinesFile)).length;
    // A request that never reached the model is not a zero-line turn and
    // must not push the session toward rotation.
    const modelUnavailable = result.modelUnavailable === true;
    const typedZeroLines =
      !dreamOrMemoryMission && !modelUnavailable && typedLinesAfter <= typedLinesBefore;

    if (failed || typedZeroLines) {
      current.consecutiveErrors += 1;
      if (failed) {
        current.lastError = result.timedOut
          ? `turn timed out after ${turnTimeoutMs}ms`
          : result.error ?? `agent turn exited with code ${result.exitCode}`;
      } else {
        current.lastError = "turn typed zero lines";
      }
      if (typedZeroLines) {
        current.zeroLineFailures = Number(current.zeroLineFailures ?? 0) + 1;
        // After 2 turns with zero lines, archive this session and start fresh.
        if (Number(current.zeroLineFailures ?? 0) >= SHORT_PROMPT_ZERO_LINE_FAILURES) {
          const archivedDay = current.dayKey;
          const archivedSessionId = current.sessionId;
          const archivedTurnsToday = current.turnsToday;
          const typingStateFile = resolveTypingStateFile(config, paths);
          const typingState = normalizeTypingState(await readTypingState(typingStateFile));
          const archivedCurrentFile = typingState.currentFile ?? "";
          const lastTyped = readTextFileIfExistsSync(typedLinesFile);
          const lastTypedLines = lastTyped
            ? lastTyped
                .split(/\r?\n/u)
                .filter((l) => l.trim() !== "")
                .slice(-3)
                .map((l) => l.trim())
                .filter((l) => l !== String(typingState.repeatContent ?? "").trim())
            : [];
          const progressSummary = [
            "# NightClaw session archived",
            "",
            `- Day: ${archivedDay}`,
            `- Session: ${archivedSessionId}`,
            `- Turns today: ${archivedTurnsToday}`,
            `- Current file: ${archivedCurrentFile}`,
            `- Turn: ${turnNumber}`,
            "",
            "## Last typed lines (minus rejected line)",
            ...lastTypedLines.map((l) => `- ${l}`),
            "",
            "## State reset",
            "- Repeat count reset to 0",
            "- repeatContent cleared",
          ].join("\n");
          await appendTextFile(paths.memoryFile, progressSummary + "\n");
          // Archive the session transcript file.
          const sessionFile = `${paths.sessionsDir}/${sanitizeId(archivedSessionId)}.json`;
          const archivedFile = `${paths.sessionsDir}/${sanitizeId(archivedSessionId)}_archived.json`;
          try {
            await fs.rename(sessionFile, archivedFile);
          } catch {
            // Ignore rename errors (file may not exist).
          }
          // Reset typing-state repeat counters.
          typingState.repeatCount = 0;
          typingState.repeatContent = null;
          typingState.lastRejectedLine = null;
          await writeTypingState(typingStateFile, typingState);
          // Start a fresh session with the current IST day key. Keep the
          // daily counters when the day did not change.
          const nextDayKey = localDayKey(finishedAt);
          const dayChanged = nextDayKey !== archivedDay;
          current.dayKey = nextDayKey;
          current.sessionId = `${sessionPrefix}-${current.dayKey}`;
          current.turnsToday = dayChanged ? 0 : current.turnsToday;
          current.workMsToday = dayChanged ? 0 : current.workMsToday;
          current.restingUntil = null;
          current.stopReason = null;
          current.wakeAt = null;
          current.consecutiveErrors = 0;
          current.zeroLineFailures = 0;
          current.lastError = null;
          await writeLoopState(paths.stateFile, current);
          await appendTextFile(
            paths.logFile,
            `${new Date(finishedAt).toISOString()} session=${archivedSessionId} archived day=${archivedDay} zeroLines=2\n`,
          );
          emit({
            type: "session-archived",
            dayKey: current.dayKey,
            previousSessionId: archivedSessionId,
            newSessionId: current.sessionId,
          });
          continue;
        }
      }
      // Never feed a failed reply into the next prompt.
      current.lastOutput = "";
      current.lastTurnAt = finishedAt;
      await writeLoopState(paths.stateFile, current);
      await appendTextFile(
        paths.logFile,
        `${new Date(finishedAt).toISOString()} session=${current.sessionId} turn=${turnNumber} day=${current.dayKey} error=${JSON.stringify(current.lastError)}${typedZeroLines ? " zeroLines=true" : ""}\n`,
      );
      const retryInMs = Math.min(
        Math.max(idleMs, 1_000) * 2 ** Math.min(current.consecutiveErrors - 1, 6),
        MAX_BACKOFF_MS,
      );
      emit({
        type: "turn-error",
        dayKey: current.dayKey,
        sessionId: current.sessionId,
        turn: turnNumber,
        error: current.lastError,
        timedOut: result.timedOut === true,
        zeroLines: typedZeroLines,
        retryInMs,
      });
      await sleep(retryInMs, signal);
      continue;
    }

    current.workMsToday += elapsedMs;
    current.workMsTotal += elapsedMs;

    const markerRaw = detectStopMarker(result.output);
    // A QUOTA DONE marker counts only after the configured daily minimum.
    const marker =
      markerRaw === "QUOTA DONE" && !dailyMinimumReached(current.workMsToday, loopConfig)
        ? null
        : markerRaw;
    const summary = oneLine(result.output, MAX_SUMMARY_CHARS);
    current.consecutiveErrors = 0;
    current.zeroLineFailures = 0;
    current.lastError = null;
    current.lastTurnAt = finishedAt;
    current.lastOutput = truncate(result.output, MAX_LAST_OUTPUT_CHARS);
    current.turnsTotal += 1;
    current.turnsToday += 1;
    current.history = [
      ...current.history,
      { dayKey: current.dayKey, turn: turnNumber, at: finishedAt, summary },
    ].slice(-MAX_HISTORY_ENTRIES);
    await writeLoopState(paths.stateFile, current);
    await appendTextFile(
      paths.logFile,
      `${new Date(finishedAt).toISOString()} session=${current.sessionId} turn=${turnNumber} day=${current.dayKey} marker=${marker ?? "-"} output=${JSON.stringify(summary)}\n`,
    );
    emit({
      type: "turn-complete",
      dayKey: current.dayKey,
      sessionId: current.sessionId,
      turn: turnNumber,
      marker,
      output: summary,
    });

    // Honor a schedule_task request before any stop marker. A scheduled rest
    // wins even when the turn output also has a stop marker.
    const restPlan = planRestRequest(await takeRestRequest(), finishedAt);
    if (restPlan && !restPlan.cancel && restPlan.wakeAt !== null) {
      const rested = await restUntil(current, restPlan.wakeAt, restPlan.reason);
      if (!rested) {
        return finish("aborted", now(), current, { skipNote: true });
      }
      continue;
    }

    if (marker) {
      const wakeAt = marker === "TASK COMPLETE" ? null : nextLocalMidnight(finishedAt);
      const stopped = await stopOrWait(marker, finishedAt, current, wakeAt);
      if (stopped) {
        return stopped;
      }
      if (signal?.aborted) {
        return finish("aborted", now(), current, { skipNote: true });
      }
      continue;
    }

    if (dailyQuotaReached(current.workMsToday, loopConfig)) {
      const stopped = await stopOrWait("QUOTA DONE", finishedAt, current, nextLocalMidnight(finishedAt));
      if (stopped) {
        return stopped;
      }
      if (signal?.aborted) {
        return finish("aborted", now(), current, { skipNote: true });
      }
      continue;
    }

    if (once) {
      return finish("once", finishedAt, current, { skipNote: true });
    }

    emit({ type: "idle", sleepMs: idleMs });
    await sleep(idleMs, signal);
  }
}
