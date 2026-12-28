import { validateTypedLineContent } from "./typeline.js";

const KEYBOARD_ACTIONS = new Set(["type", "key", "hotkey"]);
const MOUSE_ACTIONS = new Set(["move", "click", "double_click", "right_click", "middle_click", "scroll", "drag"]);

/**
 * Unwrap a fenced or backtick wrapped tool call candidate.
 * @param {string} text
 * @returns {string}
 */
function unwrapCandidate(text) {
  let value = String(text ?? "").trim();
  if (value.startsWith("```")) {
    const match = /^```[A-Za-z]*\s*([\s\S]*?)\s*```$/.exec(value);
    if (match) {
      value = match[1].trim();
    }
  } else if (value.startsWith("`") && value.endsWith("`") && value.length > 2) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

/**
 * Parse a tool call written as `name(args)` where args is a JSON object
 * literal or keyword arguments.
 * @param {string} text
 * @param {Iterable<string>} knownToolNames
 * @returns {{ name: string, args: Record<string, unknown> } | null}
 */
export function parseTextToolCall(text, knownToolNames) {
  const names = knownToolNames instanceof Set ? knownToolNames : new Set(knownToolNames ?? []);
  const candidate = unwrapCandidate(text);
  if (!candidate) {
    return null;
  }
  /** @type {RegExpExecArray | null} */
  const callMatch = /^(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\s*\(([\s\S]*)\)$/.exec(candidate);
  if (!callMatch) {
    return null;
  }
  const name = callMatch[1];
  if (!names.has(name)) {
    return null;
  }
  const inner = callMatch[2].trim();
  /** @type {Record<string, unknown>} */
  let args = {};
  if (inner.startsWith("{")) {
    try {
      const parsed = JSON.parse(inner);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      args = parsed;
    } catch {
      return null;
    }
  } else {
    const parts = inner.split(",");
    for (const part of parts) {
      if (!part.trim()) {
        continue;
      }
      const kv = /^([A-Za-z_]\w*)\s*[=:]\s*(.*)$/u.exec(part.trim());
      if (!kv) {
        return null;
      }
      /** @type {string} */
      let value = kv[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      } else if (value === "true") {
        args[kv[1]] = true;
        continue;
      } else if (value === "false") {
        args[kv[1]] = false;
        continue;
      } else if (value !== "" && Number.isFinite(Number(value))) {
        args[kv[1]] = Number(value);
        continue;
      }
      args[kv[1]] = value;
    }
  }
  return { name, args };
}

/**
 * @param {string} text
 * @returns {Record<string, unknown> | null}
 */
function parseJsonObject(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return /** @type {Record<string, unknown>} */ (parsed);
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, unknown>} record
 * @param {string[]} omit
 * @returns {Record<string, unknown>}
 */
function copyArgs(record, omit) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(record)) {
    if (!omit.includes(key)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @returns {{ name: string, args: Record<string, unknown> }}
 */
function normalizeToolArgs(name, args) {
  const out = { ...args };
  if (name === "keyboard" && (typeof out.action !== "string" || !KEYBOARD_ACTIONS.has(out.action))) {
    if (typeof out.key === "string") {
      out.action = "key";
    } else if (Array.isArray(out.keys)) {
      out.action = "hotkey";
    } else {
      out.action = "type";
    }
  }
  if (name === "mouse" && typeof out.action !== "string") {
    out.action = "click";
  }
  return { name, args: out };
}

/**
 * Parse a JSON object tool call. Accepts a tool name in name/tool, an action
 * that names a tool (for example keyboard), a keyboard or mouse action, or a
 * single text field for keyboard type.
 * @param {string} candidate
 * @param {Set<string>} names
 * @returns {{ name: string, args: Record<string, unknown> } | null}
 */
function parseJsonToolCall(candidate, names) {
  const record = parseJsonObject(candidate);
  if (!record) {
    return null;
  }
  for (const key of ["name", "tool"]) {
    const value = record[key];
    if (typeof value === "string" && names.has(value)) {
      const rawArgs = record.arguments ?? record.args;
      let args;
      if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        args = { .../** @type {Record<string, unknown>} */ (rawArgs) };
      } else if (typeof rawArgs === "string" && rawArgs.trim()) {
        args = parseJsonObject(rawArgs) ?? {};
      } else {
        args = copyArgs(record, ["name", "tool", "arguments", "args"]);
      }
      return normalizeToolArgs(value, args);
    }
  }
  const action = typeof record.action === "string" ? record.action.trim() : "";
  if (action) {
    if (names.has(action)) {
      return normalizeToolArgs(action, copyArgs(record, ["action"]));
    }
    if (KEYBOARD_ACTIONS.has(action) && names.has("keyboard")) {
      return { name: "keyboard", args: { ...record } };
    }
    if (MOUSE_ACTIONS.has(action) && names.has("mouse")) {
      return { name: "mouse", args: { ...record } };
    }
    return null;
  }
  if (names.has("keyboard") && typeof record.text === "string") {
    const args = copyArgs(record, ["name", "tool"]);
    return normalizeToolArgs("keyboard", args);
  }
  return null;
}

/**
 * Drop a parsed keyboard call when its text fails the typed-line guard.
 * @param {{ name: string, args: Record<string, unknown> } | null} call
 * @returns {{ name: string, args: Record<string, unknown> } | null}
 */
function guardParsedCall(call) {
  if (!call) {
    return null;
  }
  if (
    call.name === "keyboard" &&
    typeof call.args?.text === "string" &&
    !validateTypedLineContent(call.args.text).ok
  ) {
    return null;
  }
  return call;
}

/**
 * Parse a model message that sends tool calls as text.
 * The whole text may hold one call or one plain Lua line.
 * Otherwise each line is parsed separately, so one reply may hold
 * several calls.
 * @param {string} text
 * @param {Iterable<string>} knownToolNames
 * @returns {Array<{ name: string, args: Record<string, unknown> }> | null}
 */
export function parseMessageTextToolCalls(text, knownToolNames) {
  const names = knownToolNames instanceof Set ? knownToolNames : new Set(knownToolNames ?? []);
  if (names.size === 0) {
    return null;
  }
  const trimmed = String(text ?? "").trim();
  if (!trimmed) {
    return null;
  }
  const single = parseMessageTextToolCall(trimmed, names);
  if (single) {
    return [single];
  }
  /** @type {Array<{ name: string, args: Record<string, unknown> }>} */
  const calls = [];
  for (const raw of String(text ?? "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    let call = parseTextToolCall(line, names) || parseJsonToolCall(line, names);
    call = guardParsedCall(call);
    if (call) {
      calls.push(call);
      continue;
    }
    if (names.has("keyboard") && validateTypedLineContent(line).ok) {
      calls.push({ name: "keyboard", args: { action: "type", text: line } });
    }
  }
  return calls.length > 0 ? calls : null;
}

/**
 * Parse a model message that sends tool calls as text.
 * The candidate must be the whole trimmed text.
 * Accepts name(args) calls, fenced or bare JSON objects, a keyboard object
 * with action missing or only a text field, and one plain Lua line.
 * @param {string} text
 * @param {Iterable<string>} knownToolNames
 * @returns {{ name: string, args: Record<string, unknown> } | null}
 */
function parseMessageTextToolCall(text, knownToolNames) {
  if (knownToolNames === null || knownToolNames === undefined) {
    return null;
  }
  const names = knownToolNames instanceof Set ? knownToolNames : new Set(knownToolNames ?? []);
  if (names.size === 0) {
    return null;
  }
  const candidate = unwrapCandidate(text);
  if (!candidate) {
    return null;
  }
  const call = guardParsedCall(parseTextToolCall(candidate, names));
  if (call) {
    return call;
  }
  const jsonCall = guardParsedCall(parseJsonToolCall(candidate, names));
  if (jsonCall) {
    return jsonCall;
  }
  if (names.has("keyboard") && !/[\r\n]/u.test(candidate)) {
    const line = candidate.trim();
    if (line && validateTypedLineContent(line).ok) {
      return { name: "keyboard", args: { action: "type", text: line } };
    }
  }
  return null;
}
