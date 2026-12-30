import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { readJsonFile, writeJsonFile } from "./util.js";

export const DEFAULT_TYPED_LINES_FILE = "/data/workspace/typed-lines.txt";
export const DEFAULT_NEXT_LINES_FILE = "/data/workspace/next-lines.txt";
export const DEFAULT_CODING_ORDER_FILE = "/data/workspace/CODING_ORDER.md";
export const TYPING_STATE_VERSION = 1;
export const REPEAT_BREAK_THRESHOLD = 3;
export const MAX_TYPED_LINE_CHARS = 100;
export const RECENT_TYPED_LINE_WINDOW = 25;
const TOOL_NAME_RE =
  /\b(?:screen_screenshot|mouse|keyboard|read_file|write_file|shell|memory_note|schedule_task)\b/iu;
const LUA_KEYWORD_RE =
  /\b(?:local|function|end|if|then|else|elseif|for|in|do|while|repeat|until|return|break|and|or|not|nil|true|false|goto)\b/u;
const LUA_OPERATOR_RE = /(?:==|~=|<=|>=|\.\.|[=+\-*/%^#<>])/u;
const LUA_CALL_RE = /[A-Za-z_][A-Za-z0-9_.:]*\(/u;

const FILE_EXTENSIONS =
  "lua|js|mjs|cjs|ts|tsx|jsx|py|json|md|html|css|scss|txt|rb|go|rs|java|kt|c|h|cpp|hpp|cs|sh|gd|sql|yml|yaml|toml|xml|ini|cfg";
const FILE_TOKEN_RE = new RegExp(
  `(?:[A-Za-z]:)?[A-Za-z0-9_@./\\\\-]+\\.(?:${FILE_EXTENSIONS})\\b`,
  "giu",
);

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeFileRef(value) {
  let text = String(value ?? "").trim();
  if (!text) {
    return "";
  }
  text = text.replace(/\\/gu, "/");
  while (text.startsWith("./")) {
    text = text.slice(2);
  }
  return text;
}

/**
 * @param {string} file
 * @returns {boolean}
 */
export function isMainLua(file) {
  return path.posix.basename(normalizeFileRef(file)).toLowerCase() === "main.lua";
}

/**
 * Read a text file and return null when it does not exist.
 * @param {string} filePath
 * @returns {Promise<string | null>}
 */
export async function readTextFileIfExists(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Read a text file synchronously and return null when it does not exist.
 * @param {string} filePath
 * @returns {string | null}
 */
export function readTextFileIfExistsSync(filePath) {
  try {
    return fsSync.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * @param {any} config
 * @returns {string}
 */
export function resolveTypedLinesFile(config) {
  const explicit = String(config?.loop?.typedLinesFile ?? "").trim();
  return explicit || DEFAULT_TYPED_LINES_FILE;
}

/**
 * @param {any} config
 * @returns {string}
 */
export function resolveNextLinesFile(config) {
  const explicit = String(config?.loop?.nextLinesFile ?? "").trim();
  return explicit || DEFAULT_NEXT_LINES_FILE;
}

/**
 * @param {any} config
 * @param {string} [cwd]
 * @returns {string}
 */
export function resolveCodingOrderFile(config, cwd) {
  const explicit = String(config?.loop?.codingOrderFile ?? "").trim();
  if (explicit) {
    return explicit;
  }
  const workspace = String(config?.loop?.workspaceDir || cwd || "").trim();
  if (workspace) {
    return path.join(workspace, "CODING_ORDER.md");
  }
  return DEFAULT_CODING_ORDER_FILE;
}

/**
 * @param {any} config
 * @param {any} [paths]
 * @returns {string}
 */
export function resolveTypingStateFile(config, paths) {
  const explicit = String(config?.loop?.typingStateFile ?? "").trim();
  if (explicit) {
    return explicit;
  }
  if (paths?.typingStateFile) {
    return String(paths.typingStateFile);
  }
  if (paths?.stateDir) {
    return path.join(String(paths.stateDir), "typing-state.json");
  }
  if (config?.stateDir) {
    return path.join(String(config.stateDir), "nightclaw-loop", "typing-state.json");
  }
  return "/data/workspace/typing-state.json";
}

/**
 * Extract the file list from CODING_ORDER.md text, in order.
 * @param {string} text
 * @returns {string[]}
 */
export function parseCodingOrder(text) {
  /** @type {string[]} */
  const files = [];
  const seen = new Set();
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    let line = rawLine.trim();
    if (!line) {
      continue;
    }
    line = line.replace(/\[([^\]]*)\]\(([^)]+)\)/gu, "$2");
    for (const match of line.matchAll(FILE_TOKEN_RE)) {
      const file = normalizeFileRef(match[0]);
      if (!file) {
        continue;
      }
      const key = file.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      files.push(file);
    }
  }
  return files;
}

/**
 * Choose the file to edit. Never pick main.lua when CODING_ORDER.md lists
 * another file to edit.
 * @param {string[]} order
 * @param {string | null | undefined} currentFile
 * @param {string | null | undefined} [requestedFile]
 * @returns {string | null}
 */
export function selectTargetFile(order, currentFile, requestedFile) {
  const list = order.map(normalizeFileRef).filter(Boolean);
  const hasNonMain = list.some((file) => !isMainLua(file));
  const accept = (/** @type {string} */ file) => {
    if (!file) {
      return "";
    }
    if (hasNonMain && isMainLua(file)) {
      return "";
    }
    return file;
  };
  const requested = accept(normalizeFileRef(requestedFile));
  if (requested) {
    return requested;
  }
  const current = accept(normalizeFileRef(currentFile));
  if (current && list.some((file) => file.toLowerCase() === current.toLowerCase())) {
    return current;
  }
  const firstNonMain = list.find((file) => !isMainLua(file));
  if (firstNonMain) {
    return firstNonMain;
  }
  if (list.length > 0) {
    return list[0];
  }
  return current || null;
}

/**
 * Pick the next file in CODING_ORDER.md after the current file.
 * @param {string[]} order
 * @param {string | null | undefined} currentFile
 * @returns {string | null}
 */
export function nextTargetFile(order, currentFile) {
  const list = order.map(normalizeFileRef).filter(Boolean);
  if (list.length === 0) {
    return selectTargetFile(order, currentFile);
  }
  const currentKey = normalizeFileRef(currentFile).toLowerCase();
  const index = list.findIndex((file) => file.toLowerCase() === currentKey);
  for (let offset = 1; offset <= list.length; offset += 1) {
    const candidate = list[(index + offset + list.length) % list.length];
    if (candidate && selectTargetFile(list, candidate) === candidate) {
      return candidate;
    }
  }
  return selectTargetFile(list, null);
}

/**
 * @param {string} filePath
 * @returns {Promise<string[]>}
 */
export async function readTypedLines(filePath) {
  const text = await readTextFileIfExists(filePath);
  if (text === null) {
    return [];
  }
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * @param {string} filePath
 * @param {string} line
 */
export async function appendTypedLine(filePath, line) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, `${line}\n`, "utf8");
}

/**
 * @param {string} line
 * @returns {string}
 */
export function canonicalTypedLine(line) {
  return String(line ?? "").trim();
}

/**
 * @param {string} line
 * @param {string[]} typedLines
 * @returns {boolean}
 */
export function isDuplicateTypedLine(line, typedLines) {
  const key = canonicalTypedLine(line);
  if (!key) {
    return false;
  }
  return typedLines
    .slice(-RECENT_TYPED_LINE_WINDOW)
    .some((typed) => canonicalTypedLine(typed) === key);
}

/**
 * @param {unknown} value
 */
export function normalizeTypingState(value) {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? /** @type {Record<string, any>} */ (value)
      : {};
  return {
    version: TYPING_STATE_VERSION,
    currentFile: typeof record.currentFile === "string" && record.currentFile ? record.currentFile : null,
    openedFile: typeof record.openedFile === "string" && record.openedFile ? record.openedFile : null,
    repeatContent: typeof record.repeatContent === "string" ? record.repeatContent : null,
    repeatCount: Math.max(0, Math.trunc(Number(record.repeatCount) || 0)),
    lastTypedLine: typeof record.lastTypedLine === "string" ? record.lastTypedLine : null,
    lastRejectedLine: typeof record.lastRejectedLine === "string" ? record.lastRejectedLine : null,
  };
}

/**
 * @param {string} filePath
 */
export async function readTypingState(filePath) {
  return normalizeTypingState(await readJsonFile(filePath, null));
}

/**
 * @param {string} filePath
 * @param {any} state
 */
export async function writeTypingState(filePath, state) {
  await writeJsonFile(filePath, state);
}

/**
 * Short instruction used when the same typed line repeats too many times.
 * @param {string | null | undefined} file
 * @returns {string}
 */
export function buildRepeatBreakInstruction(file) {
  const target = file ? `the current file ${file}` : "the current file from CODING_ORDER.md";
  return `The same line was rejected ${REPEAT_BREAK_THRESHOLD} times in a row because it was already typed. Stop repeating it. The next step must type a different, specific next chunk of ${target}. Do not reuse any line that was already typed.`;
}

/**
 * @param {string} text
 * @returns {boolean}
 */
export function hasLuaStructure(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) {
    return false;
  }
  return (
    LUA_CALL_RE.test(trimmed) ||
    LUA_KEYWORD_RE.test(trimmed) ||
    LUA_OPERATOR_RE.test(trimmed) ||
    /[{}]/u.test(trimmed)
  );
}

/**
 * Reject junk lines before the keyboard tool types them.
 * @param {string} line
 * @returns {{ ok: boolean, error: string }}
 */
export function validateTypedLineContent(line) {
  const text = String(line ?? "");
  const shown = JSON.stringify(text);
  if (text.trim().startsWith("--") || text.trim().startsWith("/*")) {
    return { ok: false, error: `Typed line rejected: ${shown}. Lua comments are not allowed.` };
  }
  if (/^(?:while|repeat|until|goto)\b/u.test(text.trim())) {
    return {
      ok: false,
      error: `Typed line rejected: ${shown}. Do not start a line with while, repeat, until or goto.`,
    };
  }
  if (text.length > MAX_TYPED_LINE_CHARS) {
    return {
      ok: false,
      error: `Typed line rejected: ${shown}. The line is longer than ${MAX_TYPED_LINE_CHARS} characters.`,
    };
  }
  // Reject numeric literals of 10 or more digits.
  if (/\b\d{10,}\b/u.test(text)) {
    return {
      ok: false,
      error: `Typed line rejected: Numeric literals of 10 or more digits are not allowed.`,
    };
  }
  // Reject mashed keywords where a keyword touches the next word with no space.
  if (/\b(?:local|function|if|then|else|elseif|for|in|do|while|repeat|until|return|break|and|or|not|nil|true|false|goto)[A-Za-z_]/u.test(text)) {
    return {
      ok: false,
      error: `Typed line rejected: Keyword mashed into following word with no space.`,
    };
  }
  // Reject a line that repeats the same identifier twice in a row without a space.
  if (/(\w{2,})\1/u.test(text)) {
    return {
      ok: false,
      error: `Typed line rejected: Same identifier repeated without a space.`,
    };
  }
  if (text.includes("\n") || text.includes("\r") || text.includes("\\n")) {
    return {
      ok: false,
      error: `Typed line rejected: ${shown}. Do not include a newline or a literal \\n escape.`,
    };
  }
  if (text.includes("```")) {
    return { ok: false, error: `Typed line rejected: ${shown}. Do not include code fences.` };
  }
  if (/\b(?:print|io\.write|os\.execute)\s*\(/u.test(text)) {
    return {
      ok: false,
      error: `Typed line rejected: ${shown}. Do not call print, io.write or os.execute.`,
    };
  }
  if (text.replace(/;\s*$/u, "").includes(";")) {
    return {
      ok: false,
      error: `Typed line rejected: ${shown}. Do not write more than one statement on one line.`,
    };
  }
  if (TOOL_NAME_RE.test(text)) {
    return { ok: false, error: `Typed line rejected: ${shown}. Do not type a tool name.` };
  }
  if (text.includes("?")) {
    return { ok: false, error: `Typed line rejected: ${shown}. Questions are not allowed.` };
  }
  if (/^[A-Z][a-z]+\s+[a-z]+\s/u.test(text.trim())) {
    return { ok: false, error: `Typed line rejected: ${shown}. Do not type an English sentence.` };
  }
  if (!hasLuaStructure(text)) {
    return {
      ok: false,
      error: `Typed line rejected: ${shown}. The line has no Lua structure. Use an assignment, a call, a Lua keyword, an operator or a brace.`,
    };
  }
  return { ok: true, error: "" };
}
