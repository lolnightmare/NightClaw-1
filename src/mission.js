import { formatHours, normalizeQuota } from "./quota.js";
import { truncate } from "./util.js";
import {
  REPEAT_BREAK_THRESHOLD,
  buildRepeatBreakInstruction,
  normalizeTypingState,
  parseCodingOrder,
  readTextFileIfExistsSync,
  resolveCodingOrderFile,
  resolveNextLinesFile,
  resolveTypedLinesFile,
  resolveTypingStateFile,
} from "./typeline.js";

export const STOP_MARKERS = ["QUOTA DONE", "DAY DONE", "TASK COMPLETE"];
const RECENT_TYPED_LINES = 12;
export const SHORT_PROMPT_ZERO_LINE_FAILURES = 2;

/**
 * Read all non-empty lines of a text file. Returns null when missing.
 * @param {string} filePath
 * @returns {string[] | null}
 */
function readAllLines(filePath) {
  const text = readTextFileIfExistsSync(filePath);
  if (text === null) {
    return null;
  }
  return text.split(/\r?\n/u).filter((line) => line.trim() !== "");
}

/**
 * Count open Lua blocks in typed lines: function/if/for/while/do minus end.
 * @param {string[]} typedLines
 * @returns {number}
 */
export function countOpenLuaBlocks(typedLines) {
  const text = (Array.isArray(typedLines) ? typedLines : []).join("\n");
  const openers = (text.match(/\b(?:function|if|for|while|do)\b/gu) ?? []).length;
  const ends = (text.match(/\bend\b/gu) ?? []).length;
  return openers - ends;
}

/**
 * Build one short prompt line that reports the open Lua block count.
 * @param {number} openBlocks
 * @returns {string}
 */
export function formatOpenBlocksLine(openBlocks) {
  const open = Math.trunc(Number(openBlocks) || 0);
  if (open > 0) {
    return `Open blocks: ${open} more function/if/for/while/do than end. Close one before starting more.`;
  }
  if (open < 0) {
    return `Open blocks: ${-open} more end than function/if/for/while/do.`;
  }
  return "Open blocks: 0. All blocks are closed.";
}

const IST_TIME_ZONE = "Asia/Kolkata";
const IST_OFFSET_MS = 330 * 60_000;
const IST_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: IST_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * @param {number} timestampMs
 * @returns {{ year: number, month: number, day: number }}
 */
function istDateParts(timestampMs) {
  const parts = IST_DATE_FORMATTER.formatToParts(new Date(timestampMs));
  const value = (/** @type {Intl.DateTimeFormatPartTypes} */ type) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: value("year"), month: value("month"), day: value("day") };
}

/**
 * @param {number} timestampMs
 * @returns {string}
 */
export function localDayKey(timestampMs) {
  const { year, month, day } = istDateParts(timestampMs);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * @param {number} timestampMs
 * @returns {number}
 */
export function nextLocalMidnight(timestampMs) {
  const { year, month, day } = istDateParts(timestampMs);
  return Date.UTC(year, month - 1, day + 1, 0, 0, 0, 0) - IST_OFFSET_MS;
}

/**
 * @param {string} text
 * @returns {"QUOTA DONE" | "DAY DONE" | "TASK COMPLETE" | null}
 */
export function detectStopMarker(text) {
  const upper = String(text ?? "").toUpperCase();
  /** @type {{ marker: "QUOTA DONE" | "DAY DONE" | "TASK COMPLETE", index: number } | null} */
  let best = null;
  for (const marker of STOP_MARKERS) {
    const index = upper.lastIndexOf(marker);
    if (index < 0) {
      continue;
    }
    if (!best || index > best.index) {
      best = { marker: /** @type {"QUOTA DONE" | "DAY DONE" | "TASK COMPLETE"} */ (marker), index };
    }
  }
  return best?.marker ?? null;
}

/**
 * Extract the YOUR MISSION section from AGENTS.md. Falls back to the full text
 * when no section heading exists.
 * @param {string} text
 * @returns {string}
 */
export function extractMission(text) {
  const lines = String(text ?? "").split(/\r?\n/u);
  const startIndex = lines.findIndex((line) => /^\s{0,3}#{0,6}\s*YOUR MISSION\b/iu.test(line));
  if (startIndex < 0) {
    return String(text ?? "").trim();
  }
  const heading = (lines[startIndex] ?? "").match(/^\s{0,3}(#{1,6})\s+/u);
  const level = heading ? (heading[1]?.length ?? 0) : 0;
  let endIndex = lines.length;
  if (level > 0) {
    for (let index = startIndex + 1; index < lines.length; index += 1) {
      const match = (lines[index] ?? "").match(/^\s{0,3}(#{1,6})\s+/u);
      if (match && (match[1]?.length ?? 0) <= level) {
        endIndex = index;
        break;
      }
    }
  }
  return lines.slice(startIndex, endIndex).join("\n").trim();
}

/**
 * @param {{ dailyHoursMin: number, dailyHoursMax: number, totalHoursGoal: number }} quota
 * @returns {boolean}
 */
function hasDailyQuota(quota) {
  return quota.dailyHoursMin > 0 || quota.dailyHoursMax > 0;
}

/**
 * @param {any} state
 * @param {{ dailyHoursMin: number, dailyHoursMax: number, totalHoursGoal: number }} quota
 * @returns {string[]}
 */
function hoursSummaryLines(state, quota) {
  const lines = [];
  if (hasDailyQuota(quota)) {
    const cap = quota.dailyHoursMax > 0 ? ` of ${quota.dailyHoursMax}h daily cap` : " today";
    const minimum = quota.dailyHoursMin > 0 ? ` (minimum ${quota.dailyHoursMin}h)` : "";
    lines.push(`Hours today: ${formatHours(state.workMsToday ?? 0)}${cap}${minimum}`);
  }
  if (quota.totalHoursGoal > 0) {
    lines.push(`Hours total: ${formatHours(state.workMsTotal ?? 0)} of ${quota.totalHoursGoal}h goal`);
  }
  return lines;
}

/**
 * @param {{ config?: any, paths: { stateDir: string }, cwd?: string }} context
 * @returns {string}
 */
export function buildSystemPrompt(context) {
  const loop = context.config?.loop ?? {};
  const quota = normalizeQuota(loop);
  const workspaceDir = loop.workspaceDir || context.cwd || process.cwd();
  const lines = [
    "You are NightClaw, an autonomous coding agent.",
    `Workspace: ${workspaceDir}`,
    `Loop state folder: ${context.paths.stateDir}`,
  ];
  if (hasDailyQuota(quota)) {
    lines.push(
      quota.dailyHoursMin > 0 && quota.dailyHoursMax > 0
        ? `Daily quota: ${quota.dailyHoursMin} to ${quota.dailyHoursMax} hours of work each day.`
        : quota.dailyHoursMax > 0
          ? `Daily quota: ${quota.dailyHoursMax} hours of work each day.`
          : `Daily quota: at least ${quota.dailyHoursMin} hours of work each day.`,
    );
  }
  if (quota.totalHoursGoal > 0) {
    lines.push(`Total goal: ${quota.totalHoursGoal} hours.`);
  }
  lines.push(
    "",
    "Rules:",
    "- Follow the YOUR MISSION section in the user message.",
    "- One keyboard tool call per reply.",
    "- That call types one Lua line.",
    "- No questions and no choices in the reply.",
    "- No comments, print, io.write, os.execute, while, repeat, until, or goto.",
    "- End your final reply with exactly one stop marker only when it is true: QUOTA DONE, DAY DONE, or TASK COMPLETE.",
    "- Stop when the stop file exists or the loop stops. Do not work around a stop.",
    "",
    "Tools: screen_screenshot, mouse, keyboard, read_file, write_file, shell, memory_note, schedule_task.",
  );
  const codingOrderFile = resolveCodingOrderFile(context.config, context.cwd);
  const codingOrder = parseCodingOrder(readTextFileIfExistsSync(codingOrderFile) ?? "");
  if (codingOrder.length > 0) {
    lines.push("", `Coding order from ${codingOrderFile}: ${codingOrder.join(", ")}`);
  }
  const nextLinesFile = resolveNextLinesFile(context.config);
  const nextLines = readTextFileIfExistsSync(nextLinesFile);
  if (nextLines !== null && nextLines.trim() !== "") {
    lines.push("", "Next lines from " + nextLinesFile + ":");
    for (const line of nextLines.trim().split(/\r?\n/u)) {
      if (line.trim() !== "") {
        lines.push("- " + line.trim());
      }
    }
  }
  return lines.join("\n");
}

/**
 * @param {string} mission
 * @param {any} state
 * @param {number} turnNumber
 * @param {any} [config]
 * @param {any} [paths]
 * @returns {string}
 */
export function buildTurnMessage(mission, state, turnNumber, config, paths) {
  const loop = config?.loop ?? {};
  const quota = normalizeQuota(loop);
  const typedLinesFile = resolveTypedLinesFile(config);
  const allTypedLines = readAllLines(typedLinesFile);
  const typedLines =
    allTypedLines === null
      ? null
      : allTypedLines.slice(Math.max(0, allTypedLines.length - RECENT_TYPED_LINES));
  const openBlocks = countOpenLuaBlocks(allTypedLines ?? []);
  const typingState = normalizeTypingState(typingStateFromLoopSync(config, paths));
  if (Number(state.zeroLineFailures ?? 0) >= SHORT_PROMPT_ZERO_LINE_FAILURES) {
    return buildShortTurnPrompt(mission, typedLines, typingState);
  }
  const lastResult = String(state.lastOutput ?? "").trim();
  const focus = String(config?.agent?.focus ?? "").trim();
  const lines = [
    String(mission).trim(),
    ...(focus
      ? ["", `Focus task: ${focus}`, "Stay on this task. Do not switch to a different project."]
      : []),
    "",
    "---",
    "NightClaw loop progress:",
    `Day: ${state.dayKey}`,
    `Session: ${state.sessionId}`,
    `Turn: ${turnNumber}`,
    `Completed turns today: ${state.turnsToday}`,
    ...hoursSummaryLines(state, quota),
    lastResult ? `Last turn result:\n${truncate(lastResult, 1_500)}` : "Last turn result: none yet",
  ];
  if (typeof state.wakeAt === "number") {
    lines.push(`Scheduled wake: ${new Date(state.wakeAt).toISOString()}`);
  }
  lines.push(
    "",
    "Continue the mission from this progress without repeating finished work.",
    "Fix your own errors. Use tools for real work. Do not claim a check passed unless you ran it and saw the result.",
    "Reply with a short status. End with QUOTA DONE, DAY DONE, or TASK COMPLETE only when it is true for this mission.",
  );
  if (typedLines !== null && typedLines.length > 0) {
    const recent = typedLines
      .slice(-RECENT_TYPED_LINES)
      .map((line) => line.trim())
      .filter((line) => line !== String(typingState.repeatContent ?? "").trim());
    if (recent.length > 0) {
      lines.push("", "Last typed lines (last " + recent.length + "):");
      for (const line of recent) {
        lines.push("- " + line);
      }
      lines.push(formatOpenBlocksLine(openBlocks));
      lines.push("The next line must differ from all of these last typed lines.");
    }
  }
  if (typingState.currentFile) {
    lines.push(`Current file from CODING_ORDER.md: ${typingState.currentFile}`);
  }
  if (typingState.repeatCount >= REPEAT_BREAK_THRESHOLD && typingState.repeatContent) {
    lines.push(
      `Rejected line ${JSON.stringify(typingState.repeatContent)} was already typed and repeated ${typingState.repeatCount} times in a row.`,
      buildRepeatBreakInstruction(typingState.currentFile),
    );
  }
  if (Number(state.zeroLineFailures ?? 0) > 0) {
    lines.push(
      "",
      `FIRMER INSTRUCTION: The last turn typed zero lines. That failed step has repeated ${Number(state.zeroLineFailures)} time(s). Your first action this turn must be keyboard action "type" with one new line from the next lines. Do not start with shell or read_file. Do not repeat a line that was already typed.`,
    );
  }
  return lines.join("\n");
}

/**
 * Build the short retry prompt used after two turns in a row typed no line.
 * @param {string} mission
 * @param {string[] | null} typedLines
 * @param {any} typingState
 * @returns {string}
 */
function buildShortTurnPrompt(mission, typedLines, typingState) {
  const missionHead = String(mission ?? "")
    .trim()
    .split(/\r?\n/u)
    .slice(0, 2)
    .join("\n");
  const recentTyped =
    typedLines && typedLines.length > 0
      ? typedLines.slice(-RECENT_TYPED_LINES).map((line) => String(line ?? "").trim()).filter((line) => line !== String(typingState.repeatContent ?? "").trim())
      : [String(typingState?.lastTypedLine ?? "").trim()].filter(Boolean).filter((line) => line !== String(typingState.repeatContent ?? "").trim());
  return [
    missionHead,
    "",
    recentTyped.length > 0
      ? ["Last typed lines:", ...recentTyped.map((line) => `- ${line}`)].join("\n")
      : "Last typed lines: none yet",
    "",
    'Type the next new line of the current file with keyboard action "type". It must differ from all of these last typed lines.',
  ].join("\n");
}

/**
 * Read the typing state without async work for prompt building.
 * @param {any} config
 * @param {any} [paths]
 * @returns {any}
 */
function typingStateFromLoopSync(config, paths) {
  const stateFile = resolveTypingStateFile(config, paths);
  const text = readTextFileIfExistsSync(stateFile);
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @param {any} state
 * @param {string} reason
 * @param {number} at
 * @param {any} [config]
 * @returns {string}
 */
export function formatLoopMemoryNote(state, reason, at, config) {
  const quota = normalizeQuota(config?.loop ?? {});
  return [
    "# NightClaw loop memory note",
    "",
    `- Day: ${state.dayKey}`,
    `- Session: ${state.sessionId}`,
    `- Stopped at: ${new Date(at).toISOString()}`,
    `- Reason: ${reason}`,
    `- Turns today: ${state.turnsToday} (total ${state.turnsTotal})`,
    ...hoursSummaryLines(state, quota).map((line) => `- ${line}`),
    state.wakeAt
      ? `- Scheduled wake: ${new Date(state.wakeAt).toISOString()}`
      : "- Scheduled wake: none",
    "",
    "## Last result",
    String(state.lastOutput ?? "").trim() || "(none)",
    "",
  ].join("\n");
}

/**
 * @param {any} state
 * @param {number} at
 * @param {number} wakeAt
 * @param {any} [config]
 * @returns {string}
 */
export function formatRestNote(state, at, wakeAt, config) {
  const quota = normalizeQuota(config?.loop ?? {});
  return [
    "# NightClaw rest memory note",
    "",
    `- Day: ${state.dayKey}`,
    `- Session: ${state.sessionId}`,
    `- Rest started at: ${new Date(at).toISOString()}`,
    `- Scheduled wake: ${new Date(wakeAt).toISOString()}`,
    `- Turns today: ${state.turnsToday} (total ${state.turnsTotal})`,
    ...hoursSummaryLines(state, quota).map((line) => `- ${line}`),
    "",
    "## Last result",
    String(state.lastOutput ?? "").trim() || "(none)",
    "",
  ].join("\n");
}
