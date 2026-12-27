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
const MAX_TYPED_LINES_INJECT = 25;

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
