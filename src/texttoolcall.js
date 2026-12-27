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
 * Parse a model message that sends tool calls as text.
 * The candidate must be the whole trimmed text.
 * @param {string} text
 * @param {Iterable<string>} knownToolNames
 * @returns {{ name: string, args: Record<string, unknown> } | null}
 */
export function parseMessageTextToolCall(text, knownToolNames) {
  if (knownToolNames === null || knownToolNames === undefined) {
    return null;
  }
  const names = knownToolNames instanceof Set ? knownToolNames : new Set(knownToolNames ?? []);
  if (names.size === 0) {
    return null;
  }
  return parseTextToolCall(text, names);
}
