import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import {
  MAX_TOOL_RESULT_CHARS,
  capToolResult,
  estimateMessageTokens,
  estimateTokens,
  resolveContextWindowTokens,
  runAgentTurn,
  trimMessages,
} from "../src/agent.js";
import { chatCompletion, resolveChatCompletionsUrl, normalizeAssistantMessage } from "../src/model.js";
import { downscalePng } from "../src/image.js";
import { parseMessageTextToolCalls } from "../src/texttoolcall.js";
import { readLoopState } from "../src/loop-state.js";
import { makeConfig, makeLoopPaths, makeTempDir } from "./helpers.js";

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

async function startFakeModel(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
    }
    const parsed = raw ? JSON.parse(raw) : null;
    requests.push({ headers: req.headers, body: parsed, url: req.url });
    await handler({ index: requests.length, request: parsed, res });
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined));
        server.closeAllConnections?.();
      }),
  };
}

test("model helpers resolve URLs and normalize tool calls", () => {
  assert.equal(resolveChatCompletionsUrl("http://127.0.0.1:8080/v1"), "http://127.0.0.1:8080/v1/chat/completions");
  assert.equal(resolveChatCompletionsUrl("http://127.0.0.1:8080"), "http://127.0.0.1:8080/v1/chat/completions");
  assert.equal(resolveChatCompletionsUrl("http://host/v1/chat/completions"), "http://host/v1/chat/completions");
  assert.throws(() => resolveChatCompletionsUrl("  "), /baseUrl is not set/);

  const normalized = normalizeAssistantMessage({
    content: [{ type: "text", text: "hello " }, { type: "text", text: "world" }],
    tool_calls: [{ id: "call_9", function: { name: "shell", arguments: "{\"command\":\"ls\"}" } }],
  });
  assert.equal(normalized.content, "hello world");
  assert.equal(normalized.tool_calls.length, 1);
  assert.equal(normalized.tool_calls[0].id, "call_9");
  assert.equal(normalized.tool_calls[0].function.name, "shell");
  assert.throws(() => normalizeAssistantMessage(null), /no message/);
});

test("agent turn calls the model, runs tools, saves transcript and keeps the session", async () => {
  const tmp = await makeTempDir();
  const model = await startFakeModel(({ request, res }) => {
    const messages = request.messages;
    const last = messages[messages.length - 1];
    if (last.role === "tool") {
      sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Done. DAY DONE" } }] });
      return;
    }
    const finished = messages.some(
      (message) => message.role === "assistant" && typeof message.content === "string" && message.content.includes("Done. DAY DONE"),
    );
    if (finished) {
      sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Second turn done." } }] });
      return;
    }
    sendJson(res, 200, {
      choices: [
        {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "write_file",
                  arguments: JSON.stringify({ path: "hello.txt", content: "hi from agent" }),
                },
              },
              {
                id: "call_2",
                type: "function",
                function: {
                  name: "memory_note",
                  arguments: JSON.stringify({ note: "wrote hello.txt", kind: "progress" }),
                },
              },
            ],
          },
        },
      ],
    });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "secret-key", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 6, turnTimeoutSeconds: 5, temperature: 0.1, maxTokens: 512 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    const sessionId = "nightclaw-loop-2026-12-25";
    const result = await runAgentTurn({
      config,
      paths,
      sessionId,
      message: "YOUR MISSION: write hello.txt",
      now: () => new Date(2026, 11, 25, 10, 0, 0).getTime(),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "Done. DAY DONE");

    assert.equal(model.requests.length, 2);
    assert.equal(model.requests[0].url, "/v1/chat/completions");
    assert.equal(model.requests[0].headers.authorization, "Bearer secret-key");
    assert.equal(model.requests[0].body.model, "test-model");
    assert.equal(model.requests[0].body.temperature, 0.1);
    assert.equal(model.requests[0].body.max_tokens, 512);
    assert.equal(model.requests[0].body.tools.length, 8);
    assert.equal(model.requests[0].body.messages[0].role, "system");
    assert.match(model.requests[0].body.messages[0].content, /You are NightClaw/);
    assert.equal(model.requests[0].body.messages[1].role, "user");
    assert.match(model.requests[0].body.messages[1].content, /YOUR MISSION: write hello.txt/);

    const toolMessages = model.requests[1].body.messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 2);
    assert.equal(toolMessages[0].tool_call_id, "call_1");
    assert.equal(JSON.parse(toolMessages[0].content).ok, true);
    assert.equal(JSON.parse(toolMessages[1].content).ok, true);

    assert.equal(
      await fs.readFile(path.join(config.loop.workspaceDir, "hello.txt"), "utf8"),
      "hi from agent",
    );
    const daily = await fs.readFile(path.join(paths.memoryDir, "2026-12-25.md"), "utf8");
    assert.match(daily, /wrote hello\.txt/);
    assert.match(await fs.readFile(paths.progressFile, "utf8"), /wrote hello\.txt/);
    const transcriptFile = path.join(paths.sessionsDir, `${sessionId}.json`);
    const transcript = JSON.parse(await fs.readFile(transcriptFile, "utf8"));
    assert.equal(transcript.sessionId, sessionId);
    assert.ok(transcript.messages.some((message) => message.role === "tool"));
    assert.ok(transcript.messages.some((message) => message.role === "assistant" && message.content === "Done. DAY DONE"));

    const second = await runAgentTurn({
      config,
      paths,
      sessionId,
      message: "NightClaw loop progress: turn 2",
      now: () => new Date(2026, 11, 25, 10, 5, 0).getTime(),
    });
    assert.equal(second.output, "Second turn done.");
    assert.equal(model.requests.length, 3);
    const sent = model.requests[2].body.messages;
    assert.ok(sent.some((message) => message.role === "assistant" && message.content === "Done. DAY DONE"));
    assert.ok(sent.some((message) => message.role === "tool" && message.tool_call_id === "call_1"));
    assert.equal(sent[sent.length - 1].role, "user");
    assert.match(sent[sent.length - 1].content, /turn 2/);
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("agent reports HTTP errors, tool step limits and timeouts", async () => {
  const tmp = await makeTempDir();
  let mode = "error";
  const model = await startFakeModel(({ request, res }) => {
    if (mode === "error") {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("model exploded");
      return;
    }
    if (mode === "loop") {
      sendJson(res, 200, {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { id: "call_x", type: "function", function: { name: "memory_note", arguments: "not-json" } },
              ],
            },
          },
        ],
      });
      return;
    }
    if (mode === "unknown") {
      sendJson(res, 200, {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                { id: "call_u", type: "function", function: { name: "not_a_tool", arguments: "{}" } },
              ],
            },
          },
        ],
      });
      return;
    }
    // Slow mode: keep the request open until the client aborts.
    res.on("close", () => undefined);
    void request;
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "test-model", timeoutMs: 1000 },
      agent: { maxToolSteps: 1, turnTimeoutSeconds: 1 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });

    const httpError = await runAgentTurn({
      config,
      paths,
      sessionId: "session-error",
      message: "do work",
      timeoutMs: 5000,
    });
    assert.equal(httpError.output, "");
    assert.equal(httpError.exitCode, null);
    assert.match(httpError.error, /HTTP 500/);
    assert.match(httpError.error, /model exploded/);

    mode = "loop";
    const stepLimit = await runAgentTurn({
      config,
      paths,
      sessionId: "session-loop",
      message: "do work",
      timeoutMs: 5000,
    });
    assert.equal(stepLimit.exitCode, 0);
    assert.match(stepLimit.output, /tool step limit \(1\)/);
    assert.notEqual(stepLimit.timedOut, true);

    mode = "unknown";
    const unknownTool = await runAgentTurn({
      config,
      paths,
      sessionId: "session-unknown",
      message: "do work",
      timeoutMs: 5000,
    });
    assert.equal(unknownTool.exitCode, 0);
    assert.match(unknownTool.output, /tool step limit \(1\)/);
    const unknownTranscript = JSON.parse(
      await fs.readFile(path.join(paths.sessionsDir, "session-unknown.json"), "utf8"),
    );
    const toolMessage = unknownTranscript.messages.find((message) => message.role === "tool");
    assert.match(toolMessage?.content ?? "", /Unknown tool: not_a_tool/);

    mode = "slow";
    const timedOut = await runAgentTurn({
      config,
      paths,
      sessionId: "session-slow",
      message: "wait forever",
      timeoutMs: 1000,
    });
    assert.equal(timedOut.timedOut, true);
    assert.match(timedOut.error, /timed out/);
    assert.equal(timedOut.output, "");
    const state = await readLoopState(paths.stateFile);
    assert.equal(state, null);
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("screen_screenshot attaches the PNG to the conversation and sends only the newest image", async () => {
  const tmp = await makeTempDir();
  const binDir = path.join(tmp, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const script = [
    "#!/bin/sh",
    'name="${0##*/}"',
    'for last in "$@"; do :; done',
    'if [ "$name" = "scrot" ]; then printf "\\211PNG\\r\\n\\032\\nfakepng" > "$last"; fi',
    "exit 0",
  ].join("\n");
  const scrot = path.join(binDir, "scrot");
  await fs.writeFile(scrot, script, "utf8");
  await fs.chmod(scrot, 0o755);
  let shots = 0;
  const model = await startFakeModel(({ request, res }) => {
    const toolReplies = request.messages.filter((message) => message.role === "tool");
    if (toolReplies.length >= 2) {
      sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "I can see the screen. TASK COMPLETE" } }] });
      return;
    }
    shots += 1;
    sendJson(res, 200, {
      choices: [
        {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: `call_shot_${shots}`,
                type: "function",
                function: { name: "screen_screenshot", arguments: "{}" },
              },
            ],
          },
        },
      ],
    });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "vision-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 6, turnTimeoutSeconds: 5, temperature: 0.1, maxTokens: 256 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    await fs.mkdir(paths.screenshotsDir, { recursive: true });
    const result = await runAgentTurn({
      config,
      paths,
      sessionId: "session-vision",
      message: "take a look",
      env: { PATH: binDir },
      platform: "linux",
      now: () => new Date(2026, 11, 25, 10, 0, 0).getTime(),
    });
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /I can see the screen/);
    assert.equal(model.requests.length, 3);

    const second = model.requests[1].body.messages;
    const imageUsers = second.filter((message) => message.role === "user" && Array.isArray(message.content));
    assert.equal(imageUsers.length, 1);
    const parts = imageUsers[0].content;
    assert.equal(parts[0].type, "text");
    assert.equal(parts[1].type, "image_url");
    assert.match(parts[1].image_url.url, /^data:image\/png;base64,/);
    assert.equal(second[second.length - 1], imageUsers[0]);

    const third = model.requests[2].body.messages;
    const imagesThird = third.filter((message) => message.role === "user" && Array.isArray(message.content));
    assert.equal(imagesThird.length, 1);
    const payloadText = JSON.stringify(third);
    assert.equal((payloadText.match(/data:image\/png;base64,/g) ?? []).length, 1);

    const transcriptFile = path.join(paths.sessionsDir, "session-vision.json");
    const savedText = await fs.readFile(transcriptFile, "utf8");
    assert.doesNotMatch(savedText, /data:image\/png/);
    assert.match(savedText, /screenshot image omitted/);
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("tool results are capped and add a clear note", () => {
  const big = "x".repeat(50_000);
  const capped = capToolResult(big);
  assert.ok(capped.length <= MAX_TOOL_RESULT_CHARS);
  assert.ok(capped.startsWith("xxxx"));
  assert.match(capped, /tool result truncated: \d+ characters omitted/);
  assert.equal(capToolResult("small result"), "small result");
});

test("conversation trims by tokens and keeps tool call pairs and the newest turn", () => {
  const messages = [{ role: "system", content: "system prompt" }];
  for (let turn = 1; turn <= 6; turn += 1) {
    messages.push({ role: "user", content: `turn ${turn} ${"u".repeat(1200)}` });
    messages.push({
      role: "assistant",
      content: "",
      tool_calls: [
        { id: `call_${turn}`, type: "function", function: { name: "shell", arguments: "{}" } },
      ],
    });
    messages.push({
      role: "tool",
      tool_call_id: `call_${turn}`,
      name: "shell",
      content: "r".repeat(2400),
    });
    messages.push({ role: "assistant", content: `done ${turn}` });
  }
  const newest = { role: "user", content: "newest turn prompt" };
  messages.push(newest);

  const systemTokens = estimateMessageTokens(messages[0]);
  const turnTokens = messages
    .slice(1, 5)
    .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  const budget = systemTokens + estimateMessageTokens(newest) + turnTokens * 2;
  const trimmed = trimMessages(messages, 160, budget);
  assert.equal(trimmed[0].role, "system");
  assert.equal(trimmed[1].role, "user");
  assert.match(trimmed[1].content, /turn 5/);
  assert.equal(trimmed[trimmed.length - 1], newest);
  const total = trimmed.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  assert.ok(total <= budget, `estimated tokens ${total} <= ${budget}`);
  const toolMessages = trimmed.filter((message) => message.role === "tool");
  assert.ok(toolMessages.length > 0);
  for (const toolMessage of toolMessages) {
    const hasCall = trimmed.some(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.tool_calls) &&
        message.tool_calls.some((call) => call.id === toolMessage.tool_call_id),
    );
    assert.equal(hasCall, true);
  }

  const tiny = trimMessages(messages, 160, 10);
  assert.equal(tiny[0].role, "system");
  assert.equal(tiny[tiny.length - 1], newest);
});

test("context window budget trims old history and caps large tool results", async () => {
  const tmp = await makeTempDir();
  const model = await startFakeModel(({ request, res }) => {
    const toolReplies = request.messages.filter((message) => message.role === "tool");
    if (toolReplies.length >= 1) {
      sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Done. DAY DONE" } }] });
      return;
    }
    sendJson(res, 200, {
      choices: [
        {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: "call_big",
                type: "function",
                function: { name: "read_file", arguments: JSON.stringify({ path: "big.txt" }) },
              },
            ],
          },
        },
      ],
    });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: {
        baseUrl: model.url,
        apiKey: "",
        model: "test-model",
        timeoutMs: 5000,
        contextWindowTokens: 8000,
      },
      agent: { maxToolSteps: 4, turnTimeoutSeconds: 5, maxTokens: 512 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    await fs.mkdir(paths.sessionsDir, { recursive: true });
    await fs.writeFile(path.join(config.loop.workspaceDir, "big.txt"), "z".repeat(50_000), "utf8");
    const sessionId = "session-context";
    const oldMessages = [];
    for (let turn = 1; turn <= 8; turn += 1) {
      oldMessages.push({ role: "user", content: `OLD-TURN-${turn} ${"u".repeat(4000)}` });
      oldMessages.push({ role: "assistant", content: `old reply ${turn} ${"a".repeat(1000)}` });
    }
    await fs.writeFile(
      path.join(paths.sessionsDir, `${sessionId}.json`),
      JSON.stringify({ sessionId, messages: oldMessages }),
      "utf8",
    );
    const result = await runAgentTurn({
      config,
      paths,
      sessionId,
      message: "YOUR MISSION: read big.txt",
      timeoutMs: 5000,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(model.requests.length, 2);
    assert.equal(resolveContextWindowTokens(config), 8000);

    const first = model.requests[0].body;
    const promptTokens = first.messages.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0,
    );
    const toolsTokens = estimateTokens(first.tools);
    assert.ok(promptTokens + toolsTokens + first.max_tokens + 512 <= 8000);
    assert.equal(first.messages[0].role, "system");
    assert.equal(first.messages[first.messages.length - 1].role, "user");
    assert.ok(!JSON.stringify(first.messages).includes("OLD-TURN-1"));
    assert.ok(JSON.stringify(first.messages).includes("OLD-TURN-8"));

    const toolMessage = model.requests[1].body.messages.find(
      (message) => message.role === "tool" && message.name === "read_file",
    );
    assert.ok(toolMessage);
    assert.ok(toolMessage.content.length <= MAX_TOOL_RESULT_CHARS);
    assert.match(toolMessage.content, /tool result truncated: \d+ characters omitted/);
    const transcript = JSON.parse(
      await fs.readFile(path.join(paths.sessionsDir, `${sessionId}.json`), "utf8"),
    );
    const savedTool = transcript.messages.find((message) => message.role === "tool");
    assert.ok(savedTool.content.length <= MAX_TOOL_RESULT_CHARS);
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("loaded tool results are capped and trimmed before they are sent", async () => {
  const tmp = await makeTempDir();
  const model = await startFakeModel(({ res }) => {
    sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Turn 2 done." } }] });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 4, turnTimeoutSeconds: 5 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(paths.sessionsDir, { recursive: true });
    const sessionId = "nightclaw-loop-2026-12-26";
    const oldMessages = [
      { role: "user", content: "YOUR MISSION: work" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "old_1", type: "function", function: { name: "shell", arguments: "{}" } },
          { id: "old_2", type: "function", function: { name: "shell", arguments: "{}" } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "old_1",
        name: "shell",
        content: JSON.stringify({ ok: true, stdout: "a".repeat(20_908) }),
      },
      {
        role: "tool",
        tool_call_id: "old_2",
        name: "shell",
        content: JSON.stringify({ ok: true, stdout: "b".repeat(18_801) }),
      },
      { role: "assistant", content: "Old turn done." },
    ];
    await fs.writeFile(
      path.join(paths.sessionsDir, `${sessionId}.json`),
      JSON.stringify({ sessionId, messages: oldMessages }),
      "utf8",
    );
    const result = await runAgentTurn({
      config,
      paths,
      sessionId,
      message: "Turn 2 prompt",
      timeoutMs: 5000,
    });
    assert.equal(result.exitCode, 0);
    const body = model.requests[0].body;
    const toolMessages = body.messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 2);
    for (const toolMessage of toolMessages) {
      assert.ok(toolMessage.content.length <= MAX_TOOL_RESULT_CHARS);
      assert.match(toolMessage.content, /tool result truncated: \d+ characters omitted/);
      const hasCall = body.messages.some(
        (message) =>
          message.role === "assistant" &&
          Array.isArray(message.tool_calls) &&
          message.tool_calls.some((call) => call.id === toolMessage.tool_call_id),
      );
      assert.equal(hasCall, true);
    }
    const promptTokens = body.messages.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0,
    );
    assert.ok(promptTokens + estimateTokens(body.tools) + body.max_tokens + 512 <= 32000);
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a 128 KB session file still sends a prompt inside the default 32k window", async () => {
  const tmp = await makeTempDir();
  const model = await startFakeModel(({ res }) => {
    sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Turn 2 done." } }] });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 4, turnTimeoutSeconds: 5 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    assert.equal(config.model.contextWindowTokens, 32000);
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(paths.sessionsDir, { recursive: true });
    const sessionId = "nightclaw-loop-2026-12-26";
    const oldMessages = [{ role: "user", content: "YOUR MISSION: work" }];
    for (let step = 0; step < 33; step += 1) {
      const size = step === 0 ? 20_908 : step === 1 ? 18_801 : 3_000;
      oldMessages.push({
        role: "assistant",
        content: "",
        tool_calls: [
          { id: `call_${step}`, type: "function", function: { name: "shell", arguments: "{}" } },
        ],
      });
      oldMessages.push({
        role: "tool",
        tool_call_id: `call_${step}`,
        name: "shell",
        content: JSON.stringify({ ok: true, stdout: "x".repeat(size) }),
      });
    }
    oldMessages.push({ role: "assistant", content: "Old turn done." });
    assert.equal(oldMessages.length, 68);
    const storedPath = path.join(paths.sessionsDir, `${sessionId}.json`);
    const storedText = JSON.stringify({ sessionId, messages: oldMessages });
    assert.ok(Buffer.byteLength(storedText) > 128 * 1024);
    await fs.writeFile(storedPath, storedText, "utf8");
    const result = await runAgentTurn({
      config,
      paths,
      sessionId,
      message: "Turn 2 prompt",
      timeoutMs: 5000,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "Turn 2 done.");
    const body = model.requests[0].body;
    const promptTokens = body.messages.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0,
    );
    assert.ok(promptTokens + estimateTokens(body.tools) + body.max_tokens + 512 <= 32000);
    assert.equal(body.messages[0].role, "system");
    assert.equal(body.messages[body.messages.length - 1].role, "user");
    assert.match(body.messages[body.messages.length - 1].content, /Turn 2 prompt/);
    for (const toolMessage of body.messages.filter((message) => message.role === "tool")) {
      assert.ok(toolMessage.content.length <= MAX_TOOL_RESULT_CHARS);
      const hasCall = body.messages.some(
        (message) =>
          message.role === "assistant" &&
          Array.isArray(message.tool_calls) &&
          message.tool_calls.some((call) => call.id === toolMessage.tool_call_id),
      );
      assert.equal(hasCall, true);
    }
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("a large newest turn drops old tool results but keeps each call with its reply", async () => {
  const tmp = await makeTempDir();
  const model = await startFakeModel(({ request, res }) => {
    const toolReplies = request.messages.filter((message) => message.role === "tool");
    if (toolReplies.length > 0) {
      sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Done. TASK COMPLETE" } }] });
      return;
    }
    const calls = Array.from({ length: 10 }, (_, index) => ({
      id: `call_${index}`,
      type: "function",
      function: { name: "read_file", arguments: JSON.stringify({ path: "big.txt" }) },
    }));
    sendJson(res, 200, {
      choices: [{ message: { role: "assistant", content: "", tool_calls: calls } }],
    });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 3, turnTimeoutSeconds: 5, maxTokens: 512 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    await fs.writeFile(path.join(config.loop.workspaceDir, "big.txt"), "z".repeat(50_000), "utf8");
    const result = await runAgentTurn({
      config,
      paths,
      sessionId: "session-large-turn",
      message: "YOUR MISSION: read files",
      timeoutMs: 5000,
    });
    assert.equal(result.exitCode, 0);
    assert.match(result.output, /TASK COMPLETE/);
    assert.equal(model.requests.length, 2);
    const body = model.requests[1].body;
    const promptTokens = body.messages.reduce(
      (sum, message) => sum + estimateMessageTokens(message),
      0,
    );
    assert.ok(promptTokens + estimateTokens(body.tools) + body.max_tokens + 512 <= 32000);
    const assistant = body.messages.find(
      (message) => message.role === "assistant" && Array.isArray(message.tool_calls),
    );
    assert.ok(assistant);
    assert.equal(assistant.tool_calls.length, 10);
    const toolMessages = body.messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 10);
    for (const toolMessage of toolMessages) {
      assert.ok(toolMessage.content.length <= MAX_TOOL_RESULT_CHARS);
      assert.ok(assistant.tool_calls.some((call) => call.id === toolMessage.tool_call_id));
    }
    assert.ok(
      toolMessages.some((message) => /omitted to fit the context window/.test(message.content)),
    );
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("chatCompletion reports a timeout that hits while reading the response body", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "", model: "test-model", timeoutMs: 1000 },
    });
    const fetchImpl = /** @type {typeof fetch} */ (
      /** @param {any} _url @param {any} init */ async (_url, init) => {
        const signal = init.signal;
        return {
          ok: true,
          json: () =>
            new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            }),
        };
      }
    );
    await assert.rejects(
      () =>
        chatCompletion({
          config,
          messages: [{ role: "user", content: "hi" }],
          timeoutMs: 1000,
          fetchImpl,
        }),
      /timed out/,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

function makeTestPng(width, height) {
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      raw[offset] = x & 255;
      raw[offset + 1] = y & 255;
      raw[offset + 2] = 128;
    }
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    return Buffer.concat([length, Buffer.from(type, "ascii"), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function pngDimensions(buffer) {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test("agent retries a busy model slot with short backoff and logs each retry", async () => {
  const tmp = await makeTempDir();
  let calls = 0;
  const model = await startFakeModel(({ res }) => {
    calls += 1;
    if (calls <= 2) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("no slot available");
      return;
    }
    sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Done. DAY DONE" } }] });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 4, turnTimeoutSeconds: 5 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    const waits = [];
    const result = await runAgentTurn({
      config,
      paths,
      sessionId: "session-slot-retry",
      message: "do work",
      timeoutMs: 5000,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "Done. DAY DONE");
    assert.equal(model.requests.length, 3);
    assert.deepEqual(waits, [2000, 4000]);
    const log = await fs.readFile(paths.logFile, "utf8");
    const retryLines = log.split("\n").filter((line) => line.includes("model-retry"));
    assert.equal(retryLines.length, 2);
    assert.match(retryLines[0], /attempt=1\/5/);
    assert.match(retryLines[0], /waitMs=2000/);
    assert.match(retryLines[0], /no slot available/);
    assert.match(retryLines[1], /waitMs=4000/);
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("agent stops retrying a busy model slot and marks the request unavailable", async () => {
  const tmp = await makeTempDir();
  const model = await startFakeModel(({ res }) => {
    res.writeHead(503, { "Content-Type": "text/plain" });
    res.end("no slot available");
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 4, turnTimeoutSeconds: 5 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    const waits = [];
    const result = await runAgentTurn({
      config,
      paths,
      sessionId: "session-slot-busy",
      message: "do work",
      timeoutMs: 5000,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    assert.equal(result.exitCode, null);
    assert.equal(result.modelUnavailable, true);
    assert.match(result.error, /HTTP 503/);
    assert.match(result.error, /no slot available/);
    assert.equal(model.requests.length, 5);
    assert.deepEqual(waits, [2000, 4000, 8000, 8000]);
    const log = await fs.readFile(paths.logFile, "utf8");
    assert.equal(log.split("\n").filter((line) => line.includes("model-retry")).length, 4);
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("agent retries a fetch failed model request and marks it unavailable", async () => {
  const tmp = await makeTempDir();
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 4, turnTimeoutSeconds: 5 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    let calls = 0;
    const waits = [];
    const result = await runAgentTurn({
      config,
      paths,
      sessionId: "session-fetch-failed",
      message: "do work",
      timeoutMs: 5000,
      fetchImpl: async () => {
        calls += 1;
        throw new TypeError("fetch failed");
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    assert.equal(calls, 5);
    assert.equal(result.modelUnavailable, true);
    assert.match(result.error, /fetch failed/);
    assert.deepEqual(waits, [2000, 4000, 8000, 8000]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("agent recovers a JSON tool call sent as plain text and keeps non-JSON text as a reply", async () => {
  const tmp = await makeTempDir();
  const model = await startFakeModel(({ request, res }) => {
    const toolReplies = request.messages.filter((message) => message.role === "tool");
    if (toolReplies.length >= 1) {
      sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Recovered. DAY DONE" } }] });
      return;
    }
    sendJson(res, 200, {
      choices: [
        {
          message: {
            role: "assistant",
            content: '{"action": "keyboard", "text": "local Replay = {end ==true}"}',
          },
        },
      ],
    });
  });
  const noteModel = await startFakeModel(({ res }) => {
    sendJson(res, 200, {
      choices: [{ message: { role: "assistant", content: "I am just thinking about the game." } }],
    });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "test-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 4, turnTimeoutSeconds: 5 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    const result = await runAgentTurn({
      config,
      paths,
      sessionId: "session-text-tool",
      message: "type the line",
      timeoutMs: 5000,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.output, "Recovered. DAY DONE");
    assert.equal(model.requests.length, 2);
    const toolMessage = model.requests[1].body.messages.find(
      (message) => message.role === "tool" && message.name === "keyboard",
    );
    assert.ok(toolMessage);
    assert.equal(JSON.parse(toolMessage.content).rejected, true);
    const transcript = JSON.parse(
      await fs.readFile(path.join(paths.sessionsDir, "session-text-tool.json"), "utf8"),
    );
    const assistantCall = transcript.messages.find(
      (message) => message.role === "assistant" && Array.isArray(message.tool_calls),
    );
    assert.equal(assistantCall.tool_calls[0].function.name, "keyboard");

    const noteConfig = { ...config, model: { ...config.model, baseUrl: noteModel.url } };
    const note = await runAgentTurn({
      config: noteConfig,
      paths,
      sessionId: "session-text-note",
      message: "just talk",
      timeoutMs: 5000,
    });
    assert.equal(note.exitCode, 0);
    assert.equal(note.output, "I am just thinking about the game.");
    assert.equal(noteModel.requests.length, 1);
    const noteTranscript = JSON.parse(
      await fs.readFile(path.join(paths.sessionsDir, "session-text-note.json"), "utf8"),
    );
    assert.equal(
      noteTranscript.messages.some((message) => message.role === "tool" || message.tool_calls),
      false,
    );
  } finally {
    await model.close();
    await noteModel.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("text tool recovery accepts action, name/arguments, tool_call and code block shapes", () => {
  const names = ["keyboard", "mouse"];
  const actionShape = parseMessageTextToolCalls(
    '{"action": "keyboard", "text": "local Replay = {end ==true}"}',
    names,
  );
  assert.deepEqual(actionShape, [
    { name: "keyboard", args: { action: "type", text: "local Replay = {end ==true}" } },
  ]);

  const openAiObject = parseMessageTextToolCalls(
    '{"name": "keyboard", "arguments": {"action": "type", "text": "\\"author\\": \\"NightC..."}}',
    names,
  );
  assert.deepEqual(openAiObject, [
    { name: "keyboard", args: { action: "type", text: '"author": "NightC...' } },
  ]);

  const openAiString = parseMessageTextToolCalls(
    '{"name": "keyboard", "arguments": "{\\"action\\":\\"type\\",\\"text\\":\\"local a = {}\\"}"}',
    names,
  );
  assert.deepEqual(openAiString, [
    { name: "keyboard", args: { action: "type", text: "local a = {}" } },
  ]);

  const wrapped = parseMessageTextToolCalls(
    '{"tool_call": {"name": "keyboard", "arguments": {"action": "type", "text": "local b = {}"}}}',
    names,
  );
  assert.deepEqual(wrapped, [
    { name: "keyboard", args: { action: "type", text: "local b = {}" } },
  ]);

  const wrappedString = parseMessageTextToolCalls(
    '{"tool_call": "{\\"name\\":\\"mouse\\",\\"arguments\\":{\\"action\\":\\"click\\",\\"x\\":10,\\"y\\":20}}"}',
    names,
  );
  assert.deepEqual(wrappedString, [{ name: "mouse", args: { action: "click", x: 10, y: 20 } }]);

  const codeBlock = parseMessageTextToolCalls(
    '```json\n{"name": "keyboard", "arguments": {"action": "type", "text": "local c = {}"}}\n```',
    names,
  );
  assert.deepEqual(codeBlock, [
    { name: "keyboard", args: { action: "type", text: "local c = {}" } },
  ]);

  assert.equal(
    parseMessageTextToolCalls('{"name": "keyboard", "arguments": {"action": "type", "text": "oops"', names),
    null,
  );
  assert.equal(
    parseMessageTextToolCalls('{"name": "keyboard", "arguments": "{bad json"}', names),
    null,
  );
});

test("downscalePng resizes a screenshot to imageMaxSide and keeps small images unchanged", () => {
  const png = makeTestPng(200, 100);
  assert.equal(downscalePng(png, 0), png);
  assert.deepEqual(pngDimensions(downscalePng(png, 0)), { width: 200, height: 100 });
  assert.deepEqual(pngDimensions(downscalePng(png, 64)), { width: 64, height: 32 });
  assert.deepEqual(pngDimensions(downscalePng(png, 500)), { width: 200, height: 100 });
});

test("agent sends a downscaled screenshot when agent.imageMaxSide is set", async () => {
  const tmp = await makeTempDir();
  const binDir = path.join(tmp, "bin");
  await fs.mkdir(binDir, { recursive: true });
  const shotPath = path.join(tmp, "source.png");
  await fs.writeFile(shotPath, makeTestPng(200, 100));
  const quotedShotPath = shotPath.replace(/'/gu, "'\\''");
  const script = [
    "#!/bin/sh",
    'name="${0##*/}"',
    'for last in "$@"; do :; done',
    `if [ "$name" = "scrot" ]; then cp '${quotedShotPath}' "$last"; fi`,
    "exit 0",
  ].join("\n");
  const scrot = path.join(binDir, "scrot");
  await fs.writeFile(scrot, script, "utf8");
  await fs.chmod(scrot, 0o755);
  let shots = 0;
  const model = await startFakeModel(({ request, res }) => {
    const toolReplies = request.messages.filter((message) => message.role === "tool");
    if (toolReplies.length >= 2) {
      sendJson(res, 200, { choices: [{ message: { role: "assistant", content: "Seen. TASK COMPLETE" } }] });
      return;
    }
    shots += 1;
    sendJson(res, 200, {
      choices: [
        {
          message: {
            role: "assistant",
            content: "",
            tool_calls: [
              {
                id: `call_shot_${shots}`,
                type: "function",
                function: { name: "screen_screenshot", arguments: "{}" },
              },
            ],
          },
        },
      ],
    });
  });
  try {
    const { config } = makeConfig(tmp, {
      model: { baseUrl: model.url, apiKey: "", model: "vision-model", timeoutMs: 5000 },
      agent: { maxToolSteps: 6, turnTimeoutSeconds: 5, maxTokens: 256, imageMaxSide: 64 },
      loop: { workspaceDir: path.join(tmp, "workspace"), idleMs: 10, waitForWake: false },
    });
    const paths = makeLoopPaths(tmp, config);
    await fs.mkdir(config.loop.workspaceDir, { recursive: true });
    await fs.mkdir(paths.screenshotsDir, { recursive: true });
    const result = await runAgentTurn({
      config,
      paths,
      sessionId: "session-vision-max-side",
      message: "take a look",
      env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}` },
      platform: "linux",
      now: () => new Date(2026, 11, 25, 10, 0, 0).getTime(),
    });
    assert.equal(result.exitCode, 0);
    const second = model.requests[1].body.messages;
    const imageUsers = second.filter((message) => message.role === "user" && Array.isArray(message.content));
    assert.equal(imageUsers.length, 1);
    const imageUrl = imageUsers[0].content[1].image_url.url;
    const base64 = imageUrl.slice("data:image/png;base64,".length);
    assert.deepEqual(pngDimensions(Buffer.from(base64, "base64")), { width: 64, height: 32 });
  } finally {
    await model.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
