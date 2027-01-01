import fs from "node:fs/promises";
import path from "node:path";
import { createToolExecutor } from "./tools.js";
import { chatCompletion } from "./model.js";
import { buildSystemPrompt } from "./mission.js";
import { parseMessageTextToolCalls } from "./texttoolcall.js";
import { downscalePng } from "./image.js";
import {
  appendTextFile,
  oneLine,
  readJsonFile,
  sanitizeId,
  sleep as defaultSleep,
  writeJsonFile,
} from "./util.js";

const SCREENSHOT_PLACEHOLDER = "[screenshot image omitted]";
const MODEL_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 8_000];
const MODEL_REQUEST_ATTEMPTS = MODEL_RETRY_DELAYS_MS.length + 1;

export const MAX_TOOL_RESULT_CHARS = 12_000;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 32_000;
const REPLY_SAFETY_TOKENS = 512;
const IMAGE_MESSAGE_TOKENS = 1024;
const MESSAGE_OVERHEAD_TOKENS = 4;
const CHARS_PER_TOKEN = 3;
const SHRUNK_TOOL_RESULT = "[older tool result omitted to fit the context window]";
const TOOL_RESULT_CUT_PREFIX = "\n…[tool result truncated: ";
const TOOL_RESULT_CUT_SUFFIX = " characters omitted]";

/**
 * @param {any} value
 * @returns {string}
 */
function safeOutput(value) {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Cut an oversized tool result and add a clear note about the cut.
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function capToolResult(text, maxChars = MAX_TOOL_RESULT_CHARS) {
  if (typeof text !== "string" || text.length <= maxChars) {
    return text;
  }
  let keep = Math.max(0, maxChars - 64);
  let note = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const omitted = text.length - keep;
    note = `${TOOL_RESULT_CUT_PREFIX}${omitted}${TOOL_RESULT_CUT_SUFFIX}`;
    keep = Math.max(0, maxChars - note.length);
  }
  const omitted = text.length - keep;
  note = `${TOOL_RESULT_CUT_PREFIX}${omitted}${TOOL_RESULT_CUT_SUFFIX}`;
  const body = text.slice(0, Math.max(0, maxChars - note.length));
  return `${body}${note}`;
}

/**
 * Estimate prompt tokens from text and message shape. Text uses a simple
 * four-characters-per-token estimate; images use a fixed estimate.
 * @param {unknown} value
 * @returns {number}
 */
export function estimateTokens(value) {
  if (typeof value === "string") {
    return Math.ceil(value.length / CHARS_PER_TOKEN);
  }
  if (Array.isArray(value)) {
    let total = 2;
    for (const item of value) {
      total += 1 + estimateTokens(item);
    }
    return total;
  }
  if (value && typeof value === "object") {
    const record = /** @type {Record<string, unknown>} */ (value);
    if (record.type === "image_url") {
      return IMAGE_MESSAGE_TOKENS;
    }
    let total = 2;
    for (const [key, item] of Object.entries(record)) {
      total += 2 + estimateTokens(key) + estimateTokens(item);
    }
    return total;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return 1;
  }
  return 0;
}

/**
 * @param {any} message
 * @returns {number}
 */
export function estimateMessageTokens(message) {
  return MESSAGE_OVERHEAD_TOKENS + estimateTokens(message);
}

/**
 * @param {any} config
 * @returns {number}
 */
export function resolveContextWindowTokens(config) {
  const value = Number(config?.model?.contextWindowTokens);
  return Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : DEFAULT_CONTEXT_WINDOW_TOKENS;
}

/**
 * @param {any} message
 * @returns {boolean}
 */
function hasImagePart(message) {
  return (
    Boolean(message) &&
    typeof message === "object" &&
    Array.isArray(message.content) &&
    message.content.some(
      (part) => part && typeof part === "object" && part.type === "image_url",
    )
  );
}

/**
 * Replace screenshot image parts with a short text placeholder.
 * @param {any} message
 * @param {string} placeholder
 * @returns {any}
 */
function replaceImages(message, placeholder) {
  if (!hasImagePart(message)) {
    return message;
  }
  return { ...message, content: placeholder };
}

/**
 * Remove base64 image data from every message before it is saved.
 * @param {any[]} messages
 * @returns {any[]}
 */
function sanitizeForStorage(messages) {
  return messages.map((message) => replaceImages(message, SCREENSHOT_PLACEHOLDER));
}

/**
 * Remove screenshot image parts from all messages already in the transcript,
 * so only the newest screenshot image is sent to the model.
 * @param {any[]} messages
 */
function stripEarlierImages(messages) {
  for (let index = 0; index < messages.length; index += 1) {
    if (hasImagePart(messages[index])) {
      messages[index] = replaceImages(messages[index], "[earlier screenshot omitted]");
    }
  }
}

/**
 * Load the saved transcript for a session and refresh its system prompt.
 * Cap loaded tool results and trim the loaded history with the same token
 * budget as the live turn before it is sent.
 * @param {string} transcriptFile
 * @param {string} systemPrompt
 * @param {number} maxMessages
 * @param {number} maxTokens
 */
async function loadTranscript(transcriptFile, systemPrompt, maxMessages, maxTokens) {
  const saved = await readJsonFile(transcriptFile, null);
  const history = Array.isArray(saved?.messages) ? saved.messages : [];
  const withoutSystem = history
    .filter((message) => message && typeof message === "object" && message.role !== "system")
    .map((message) => {
      const normalized = replaceImages(message, SCREENSHOT_PLACEHOLDER);
      if (normalized.role !== "tool") {
        return normalized;
      }
      const content =
        typeof normalized.content === "string"
          ? normalized.content
          : safeOutput(normalized.content ?? "");
      const capped = capToolResult(content);
      return capped === normalized.content ? normalized : { ...normalized, content: capped };
    });
  return trimMessages(
    [{ role: "system", content: systemPrompt }, ...withoutSystem],
    maxMessages,
    maxTokens,
  );
}

/**
 * @param {any} message
 * @returns {boolean}
 */
function isTurnStart(message) {
  return Boolean(message) && message.role === "user" && !hasImagePart(message);
}

/**
 * Trim old history from the front while keeping the system prompt and the
 * newest turn. Cuts only at turn boundaries (a user message), so an
 * assistant tool call is never separated from its tool reply. Applies both
 * the message count limit and the estimated prompt token budget.
 * @param {any[]} messages
 * @param {number} maxMessages
 * @param {number} [maxTokens]
 * @returns {any[]}
 */
export function trimMessages(messages, maxMessages, maxTokens = Infinity) {
  const system = messages.filter((message) => message.role === "system");
  const rest = messages.filter((message) => message.role !== "system");
  /** @type {number[]} */
  const turnStarts = [];
  for (let index = 0; index < rest.length; index += 1) {
    if (isTurnStart(rest[index])) {
      turnStarts.push(index);
    }
  }
  const latestTurnStart = turnStarts.length > 0 ? turnStarts[turnStarts.length - 1] : 0;
  const limit = Math.max(1, maxMessages - system.length);
  let start = 0;
  if (rest.length > limit) {
    const countStart = rest.length - limit;
    const nextStart = turnStarts.find((index) => index >= countStart);
    start = nextStart ?? latestTurnStart;
  }
  if (Number.isFinite(maxTokens) && maxTokens > 0) {
    const systemTokens = system.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    const prefix = new Array(rest.length + 1).fill(0);
    for (let index = 0; index < rest.length; index += 1) {
      prefix[index + 1] = prefix[index] + estimateMessageTokens(rest[index]);
    }
    while (start < latestTurnStart) {
      const total = systemTokens + prefix[rest.length] - prefix[start];
      if (total <= maxTokens) {
        break;
      }
      const nextStart = turnStarts.find((index) => index > start);
      if (nextStart === undefined || nextStart > latestTurnStart) {
        break;
      }
      start = nextStart;
    }
  }
  const trimmed = [...system, ...rest.slice(start)];
  for (let index = 0; index < trimmed.length; index += 1) {
    const message = trimmed[index];
    if (!message || message.role !== "tool") {
      continue;
    }
    const content =
      typeof message.content === "string" ? message.content : safeOutput(message.content ?? "");
    const capped = capToolResult(content);
    if (capped !== message.content) {
      trimmed[index] = { ...message, content: capped };
    }
  }
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    return trimmed;
  }
  let total = trimmed.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  if (total <= maxTokens) {
    return trimmed;
  }
  // The newest turn alone is too large. Shorten its oldest tool results
  // first, but keep every tool reply attached to its tool call.
  for (let index = 0; index < trimmed.length && total > maxTokens; index += 1) {
    const message = trimmed[index];
    if (!message || message.role !== "tool" || typeof message.content !== "string") {
      continue;
    }
    if (message.content.length <= SHRUNK_TOOL_RESULT.length) {
      continue;
    }
    const before = estimateMessageTokens(message);
    const replacement = { ...message, content: SHRUNK_TOOL_RESULT };
    trimmed[index] = replacement;
    total += estimateMessageTokens(replacement) - before;
  }
  return trimmed;
}

/**
 * Run one NightClaw agent turn with model calls and tool execution.
 *
 * @param {{
 *   config: any,
 *   paths: { sessionsDir: string, stateDir: string, logFile: string, memoryFile: string, memoryDir: string, progressFile: string, screenshotsDir: string, stopFile: string, stateFile: string },
 *   sessionId: string,
 *   message: string,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>,
 *   now?: () => number,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   homedir?: string,
 *   fetchImpl?: typeof fetch,
 *   platform?: string,
 *   executable?: (name: string) => Promise<string | null>
 * }} options
 */
export async function runAgentTurn(options) {
  const config = options.config;
  const paths = options.paths;
  let typedLinesThisTurn = 0;
  let keyboardTypeAttempts = 0;
  let noToolReplyFailures = 0;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = Math.max(
    1000,
    Number(options.timeoutMs ?? (Number(config.agent?.turnTimeoutSeconds) || 900) * 1000),
  );
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    controller.abort(options.signal.reason);
  } else {
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`turn timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const transcriptFile = path.join(paths.sessionsDir, `${sanitizeId(options.sessionId)}.json`);
  const systemPrompt = buildSystemPrompt({
    config,
    paths,
    cwd: options.cwd ?? config.loop?.workspaceDir ?? process.cwd(),
  });
  const tools = createToolExecutor({
    config,
    paths,
    cwd: options.cwd ?? config.loop?.workspaceDir ?? process.cwd(),
    env: options.env,
    homedir: options.homedir,
    signal: controller.signal,
    now,
    platform: options.platform,
    executable: options.executable,
  });
  const maxSteps = Math.max(1, Number(config.agent?.maxToolSteps ?? 24));
  const maxTranscriptMessages = Math.max(20, Number(config.agent?.maxTranscriptMessages ?? 160));
  const contextWindowTokens = resolveContextWindowTokens(config);
  const grammarMode = typeof config.model.grammar === "string" && config.model.grammar.trim() !== "";
  const replyTokens = Math.max(1, Number(config.agent?.maxTokens) || 130);
  const toolDefinitionTokens = estimateTokens(tools.definitions);
  const maxPromptTokens = Math.max(
    256,
    contextWindowTokens - replyTokens - REPLY_SAFETY_TOKENS - toolDefinitionTokens,
  );
  const messages = await loadTranscript(
    transcriptFile,
    systemPrompt,
    maxTranscriptMessages,
    maxPromptTokens,
  );
  messages.push({ role: "user", content: String(options.message ?? ""), createdAt: now() });

  const save = async () => {
    await writeJsonFile(transcriptFile, {
      sessionId: options.sessionId,
      updatedAt: now(),
      messages: sanitizeForStorage(trimMessages(messages, maxTranscriptMessages, maxPromptTokens)),
    });
  };

  /**
   * Send one model request. Retry a busy slot or failed connection with short
   * backoff. Each retry is logged as one line in the decision log.
   * @param {{ config: any, messages: any[], tools: any[] }} request
   */
  const requestModel = async (request) => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await chatCompletion({
          ...request,
          signal: controller.signal,
          fetchImpl: options.fetchImpl,
          timeoutMs,
        });
      } catch (error) {
        const record = /** @type {any} */ (error);
        const retryable = record?.slotBusy === true || record?.networkFailure === true;
        if (!retryable || attempt >= MODEL_REQUEST_ATTEMPTS || controller.signal.aborted) {
          throw error;
        }
        const delayMs =
          MODEL_RETRY_DELAYS_MS[Math.min(attempt - 1, MODEL_RETRY_DELAYS_MS.length - 1)];
        const reason = oneLine(error instanceof Error ? error.message : String(error), 240);
        await appendTextFile(
          paths.logFile,
          `${new Date(now()).toISOString()} session=${options.sessionId} model-retry attempt=${attempt}/${MODEL_REQUEST_ATTEMPTS} waitMs=${delayMs} reason=${JSON.stringify(reason)}\n`,
        );
        await sleep(delayMs, controller.signal);
        if (controller.signal.aborted) {
          throw error;
        }
      }
    }
  };

  try {
    for (let step = 0; step < maxSteps; step += 1) {
      if (controller.signal.aborted) {
        throw new Error(timedOut ? `turn timed out after ${timeoutMs}ms` : "turn aborted");
      }
      const assistant = await requestModel({
        config,
        messages: trimMessages(messages, maxTranscriptMessages, maxPromptTokens),
        tools:
          options.env?.NIGHTCLAW_TEXT_TOOLS === "1" || grammarMode ? [] : tools.definitions,
      });
      let toolCalls = Array.isArray(assistant.tool_calls) ? assistant.tool_calls : [];
      if (toolCalls.length === 0) {
        // Some models send tool calls as plain text. Parse them and turn
        // them into real tool calls. One reply may hold several calls.
        const toolNames = tools.definitions
          .map((definition) => definition?.function?.name)
          .filter((name) => typeof name === "string");
        const parsedCalls = parseMessageTextToolCalls(String(assistant.content ?? ""), toolNames);
        if (parsedCalls !== null) {
          for (const parsed of parsedCalls) {
            toolCalls.push({
              id: `text_call_${step}_${toolCalls.length}`,
              type: "function",
              function: { name: parsed.name, arguments: JSON.stringify(parsed.args) },
            });
          }
          assistant.tool_calls = toolCalls;
          assistant.content = "";
        }
      }
      if (toolCalls.length === 0) {
        const content = String(assistant.content ?? "");
        const finishReason = typeof assistant.finish_reason === "string" ? assistant.finish_reason : "";
        if (finishReason === "length" || content.trim() === "") {
          // A failed reply must never go into the transcript or the next
          // prompt. Drop it and retry the model call.
          noToolReplyFailures += 1;
          if (noToolReplyFailures < 2 && step < maxSteps - 1) {
            continue;
          }
          return {
            output: "",
            exitCode: 1,
            error:
              finishReason === "length"
                ? "model reply had no tool call and stopped at max_tokens"
                : "model reply had no tool call and no text",
            typedLines: typedLinesThisTurn,
            typingMode: options.env?.NIGHTCLAW_ONLY_KEYBOARD === "1" || keyboardTypeAttempts > 0,
          };
        }
        messages.push({ role: "assistant", content, createdAt: now() });
        await save();
        return {
          output: content,
          exitCode: 0,
          typedLines: typedLinesThisTurn,
          typingMode: options.env?.NIGHTCLAW_ONLY_KEYBOARD === "1" || keyboardTypeAttempts > 0,
        };
      }
      const { finish_reason: _finishReason, ...assistantMessage } = assistant;
      messages.push({ ...assistantMessage, createdAt: now() });
      await save();
      for (const call of toolCalls) {
        const name = String(call.function?.name ?? "");
        /** @type {Record<string, unknown>} */
        let args = {};
        let parseError = "";
        try {
          const rawArgs = call.function?.arguments;
          const parsed = typeof rawArgs === "string" && rawArgs.trim() ? JSON.parse(rawArgs) : {};
          args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
          if (parsed && (typeof parsed !== "object" || Array.isArray(parsed))) {
            parseError = "tool arguments must be a JSON object";
          }
        } catch (error) {
          parseError = `invalid tool arguments JSON: ${error instanceof Error ? error.message : String(error)}`;
        }
        let result;
        if (parseError) {
          result = { ok: false, error: parseError };
        } else {
          try {
            result = await tools.execute(name, args);
          } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : String(error) };
          }
        }
        if (name === "keyboard" && (args.action === "type" || result?.typed === true || result?.duplicate === true)) {
          keyboardTypeAttempts += 1;
        }
        if (name === "keyboard" && result && result.ok === true && result.typed === true) {
          typedLinesThisTurn += 1;
        }
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name,
          content: capToolResult(safeOutput(result)),
          createdAt: now(),
        });
        if (name === "keyboard" && result && typeof result.repeatCount === "number" && result.repeatCount >= 3) {
          const breakPrompt =
            typeof result.repeatWarning === "string" && result.repeatWarning
              ? result.repeatWarning
              : `The exact line ${JSON.stringify(result.line ?? "")} was rejected ${result.repeatCount} times in a row because it was already typed. Stop repeating it. The next step must type a different, specific next chunk of ${result.file ? `the current file ${result.file}` : "the current file"}. Do not reuse any line that was already typed.`;
          const nextStepMessage = `Next step: ${breakPrompt}`;
          const previous = messages[messages.length - 1];
          if (!previous || previous.content !== nextStepMessage) {
            messages.push({ role: "user", content: nextStepMessage, createdAt: now() });
          }
        }
        if (name === "screen_screenshot" && result && result.ok === true && typeof result.path === "string") {
          try {
            const png = await fs.readFile(result.path);
            const imageMaxSide = Number(config.agent?.imageMaxSide ?? 0);
            const imagePng =
              Number.isFinite(imageMaxSide) && imageMaxSide > 0
                ? downscalePng(png, imageMaxSide)
                : png;
            stripEarlierImages(messages);
            messages.push({
              role: "user",
              content: [
                { type: "text", text: `Screenshot from screen_screenshot (${result.path}).` },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${imagePng.toString("base64")}` },
                },
              ],
              createdAt: now(),
            });
          } catch {
            // Keep the tool result path even if the image cannot be read.
          }
        }
        await save();
      }
    }
    const limitMessage = `Reached the tool step limit (${maxSteps}). Stopping this turn.`;
    messages.push({ role: "assistant", content: limitMessage, createdAt: now() });
    await save();
    return {
      output: limitMessage,
      exitCode: 0,
      typedLines: typedLinesThisTurn,
      typingMode: options.env?.NIGHTCLAW_ONLY_KEYBOARD === "1" || keyboardTypeAttempts > 0,
    };
  } catch (error) {
    const abortedByUser = options.signal?.aborted === true;
    const message = timedOut
      ? `turn timed out after ${timeoutMs}ms`
      : error instanceof Error
        ? error.message
        : String(error);
    const record = /** @type {any} */ (error);
    return {
      output: "",
      exitCode: null,
      timedOut,
      error: abortedByUser && !timedOut ? "turn aborted" : message,
      modelUnavailable:
        !abortedByUser &&
        (record?.modelUnavailable === true ||
          record?.slotBusy === true ||
          record?.networkFailure === true),
      typedLines: typedLinesThisTurn,
      typingMode: options.env?.NIGHTCLAW_ONLY_KEYBOARD === "1" || keyboardTypeAttempts > 0,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
