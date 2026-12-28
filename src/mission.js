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
const RECENT_TYPED_LINES = 3;
const SHORT_PROMPT_ZERO_LINE_FAILURES = 2;

/**
 * Read the last count lines of a text file. Returns null when missing.
 * @param {string} filePath
 * @param {number} count
 * @returns {string[] | null}
 */
function readLastLines(filePath, count) {
  const text = readTextFileIfExistsSync(filePath);
  if (text === null) {
    return null;
  }
  const lines = text.split(/\r?\n/u).filter((line) => line.trim() !== "");
  return lines.slice(Math.max(0, lines.length - count));
}

/**
 * @param {number} timestampMs
 * @returns {string}
 */
export function localDayKey(timestampMs) {
  const date = new Date(timestampMs);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * @param {number} timestampMs
 * @returns {number}
 */
export function nextLocalMidnight(timestampMs) {
  const date = new Date(timestampMs);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime();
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
    "- Fix your own errors. Re-read the error, change the code or command, and test again.",
    "- Write a memory note before a pause or stop, and after a big decision.",
    "- Decide your own pauses with schedule_task. Set afterMinutes and the task to do on wake. Use afterMinutes 0 to cancel a scheduled pause.",
    "- Use tools for real work. Do not claim a check passed unless you ran it and saw the result.",
    "- End your final reply with exactly one stop marker only when it is true: QUOTA DONE, DAY DONE, or TASK COMPLETE.",
    "- Stop when the stop file exists or the loop stops. Do not work around a stop.",
    "- Start each turn by typing the next new line with the keyboard tool. Do not spend the first steps on shell or read_file.",
    "- A turn that types no line is a failed step. Say so and the loop will ask again with a firmer instruction.",
    "- Do not repeat a line that was already typed or rejected. If a line was rejected as a duplicate or repeat, write the next new line from the file you are on.",
    "- After three repeats of the same content in a row, ask for a different, specific next chunk.",
    "- The keyboard tool opens the current file from CODING_ORDER.md and appends at the end of it. Never merge all code into main.lua. Set nextFile=true only after the current file is finished.",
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
  const typedLines = readLastLines(typedLinesFile, RECENT_TYPED_LINES);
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
    const recent = typedLines.slice(-RECENT_TYPED_LINES).map((line) => line.trim());
    lines.push("", "Last typed lines (last " + recent.length + "):");
    for (const line of recent) {
      lines.push("- " + line);
    }
    lines.push("The next line must differ from all of these last typed lines.");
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
      ? typedLines.slice(-RECENT_TYPED_LINES).map((line) => String(line ?? "").trim())
      : [String(typingState?.lastTypedLine ?? "").trim()].filter(Boolean);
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
