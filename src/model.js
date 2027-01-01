const SLOT_BUSY_PATTERN =
  /no\s+slots?\s+(?:is\s+)?available|slot\s+(?:is\s+)?(?:busy|in\s+use)|server\s+(?:is\s+)?busy/iu;
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/**
 * @param {string} message
 * @param {Record<string, unknown>} [flags]
 * @returns {Error}
 */
function modelRequestError(message, flags = {}) {
  const error = new Error(message);
  Object.assign(error, flags);
  return error;
}

/**
 * Resolve an OpenAI-compatible chat completions URL from a base URL.
 * @param {string} baseUrl
 * @returns {string}
 */
export function resolveChatCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl ?? "").trim().replace(/\/+$/u, "");
  if (!trimmed) {
    throw new Error("Model baseUrl is not set");
  }
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/chat/completions`;
  }
  return `${trimmed}/v1/chat/completions`;
}

/**
 * @param {unknown} content
 * @returns {string}
 */
function normalizeContent(content) {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") {
          return part;
        }
        if (part && typeof part === "object" && typeof (/** @type {any} */ (part).text) === "string") {
          return /** @type {any} */ (part).text;
        }
        return "";
      })
      .join("");
  }
  if (content === null || content === undefined) {
    return "";
  }
  return String(content);
}

/**
 * Normalize an OpenAI-compatible assistant message.
 * @param {any} message
 * @param {string} [finishReason]
 */
export function normalizeAssistantMessage(message, finishReason) {
  if (!message || typeof message !== "object") {
    throw new Error("model response has no message");
  }
  const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const toolCalls = rawCalls
    .filter((call) => call && typeof call === "object")
    .map((call, index) => {
      const fn = call.function && typeof call.function === "object" ? call.function : {};
      const name = typeof fn.name === "string" ? fn.name : "";
      const args =
        typeof fn.arguments === "string"
          ? fn.arguments
          : JSON.stringify(fn.arguments ?? {});
      return {
        id: typeof call.id === "string" && call.id ? call.id : `call_${index + 1}`,
        type: "function",
        function: { name, arguments: args },
      };
    })
    .filter((call) => call.function.name);
  const content = normalizeContent(message.content);
  const reasoning = normalizeContent(message.reasoning_content);
  /** @type {any} */
  // Keep extra fields (extra_content and similar) from the model message.
  const normalized = {
    ...message,
    role: "assistant",
    // Only use reasoning text when there is a real tool call. A reply with
    // reasoning only and no tool call is failed and must not be stored.
    content: content.trim() ? content : toolCalls.length > 0 && reasoning.trim() ? reasoning : "",
  };
  delete normalized.reasoning_content;
  if (toolCalls.length > 0) {
    normalized.tool_calls = toolCalls;
  } else {
    delete normalized.tool_calls;
  }
  if (typeof finishReason === "string" && finishReason) {
    normalized.finish_reason = finishReason;
  }
  return normalized;
}

/**
 * Call the configured OpenAI-compatible chat completions endpoint.
 * @param {{
 *   config: any,
 *   messages: any[],
 *   tools?: any[],
 *   signal?: AbortSignal,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number
 * }} options
 */
export async function chatCompletion(options) {
  const config = options.config;
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = resolveChatCompletionsUrl(config.model.baseUrl);
  const timeoutMs = Math.max(1000, Number(options.timeoutMs ?? config.model.timeoutMs ?? 120000));
  const controller = new AbortController();
  const onAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) {
    controller.abort(options.signal.reason);
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`model request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  /** @type {Record<string, string>} */
  const headers = { "Content-Type": "application/json" };
  if (config.model.apiKey) {
    headers.Authorization = `Bearer ${config.model.apiKey}`;
  }
  /** @type {Record<string, any>} */
  const body = {
    model: config.model.model,
    messages: options.messages,
    stream: false,
    temperature: config.agent?.temperature ?? 0.2,
    max_tokens: config.agent?.maxTokens ?? 130,
  };
  const chatTemplateKwargs = config.model.chatTemplateKwargs;
  if (
    chatTemplateKwargs &&
    typeof chatTemplateKwargs === "object" &&
    !Array.isArray(chatTemplateKwargs) &&
    Object.keys(chatTemplateKwargs).length > 0
  ) {
    body.chat_template_kwargs = chatTemplateKwargs;
  }
  const hasGrammar = typeof config.model.grammar === "string" && config.model.grammar.trim() !== "";
  if (hasGrammar) {
    body.grammar = config.model.grammar;
  }
  if (config.model.responseFormat !== undefined && config.model.responseFormat !== null) {
    body.response_format = config.model.responseFormat;
  }
  if (
    Array.isArray(config.model.stopSequences) &&
    config.model.stopSequences.length > 0 &&
    config.model.stopSequences.every((value) => typeof value === "string")
  ) {
    body.stop = config.model.stopSequences;
  }
  // llama.cpp rejects grammar constraints together with tools.
  if (options.tools && options.tools.length > 0 && !hasGrammar) {
    body.tools = options.tools;
    body.tool_choice = "auto";
  }

  try {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) {
        throw new Error("model request aborted");
      }
      if (timedOut) {
        throw new Error(`model request timed out after ${timeoutMs}ms`);
      }
      const message = error instanceof Error ? error.message : String(error);
      const cause = error && typeof error === "object" && "cause" in error ? error.cause : null;
      const causeCode =
        cause && typeof cause === "object" && "code" in cause ? String(cause.code ?? "") : "";
      const networkFailure = /fetch failed/iu.test(message) || NETWORK_ERROR_CODES.has(causeCode);
      throw modelRequestError(`model request failed (${url}): ${message}`, {
        networkFailure,
        modelUnavailable: networkFailure,
      });
    }
    if (!response.ok) {
      let detail = "";
      try {
        detail = (await response.text()).slice(0, 800);
      } catch {
        detail = "";
      }
      const slotBusy = SLOT_BUSY_PATTERN.test(detail);
      throw modelRequestError(
        `model request failed (HTTP ${response.status}): ${detail || response.statusText}`,
        { slotBusy, modelUnavailable: slotBusy },
      );
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      if (controller.signal.aborted) {
        throw new Error(timedOut ? `model request timed out after ${timeoutMs}ms` : "model request aborted");
      }
      throw new Error("model response is not valid JSON");
    }
    const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined;
    if (!choice || !choice.message) {
      throw new Error("model response has no choices[0].message");
    }
    return normalizeAssistantMessage(choice.message, choice.finish_reason);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}
