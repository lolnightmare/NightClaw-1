# NightClaw

NightClaw is a small autonomous coding agent with its own runtime. It has no
runtime npm dependencies. It needs only Node.js 20.18 or newer and a model
endpoint that speaks the OpenAI-compatible `/chat/completions` API.

## Quick start

```sh
node nightclaw.mjs --version
node nightclaw.mjs --help
node nightclaw.mjs loop run --mission-file AGENTS.md
node nightclaw.mjs loop status
node nightclaw.mjs gateway
```

The Control UI opens at `http://127.0.0.1:18789/` by default. It starts in dark
mode and shows the NightClaw logo, loop state, work hours, wake time, notes
and loop controls.

## Config

NightClaw reads `~/.nightclaw/nightclaw.json` (or the path in
`NIGHTCLAW_CONFIG_PATH`). The folder is `~/.nightclaw` by default. You can
change it with `NIGHTCLAW_HOME`.

On the first run, NightClaw copies an existing legacy folder (`~/.openclaw`,
including `openclaw.json`, memory files and loop state) into `~/.nightclaw`
when the new config file does not exist yet. Existing target files are never
overwritten. The old folder stays in place as a backup.

Minimal config:

```json
{
  "model": {
    "baseUrl": "http://127.0.0.1:8080/v1",
    "apiKey": "",
    "model": "local"
  },
  "gateway": { "host": "127.0.0.1", "port": 18789 },
  "loop": {
    "workspaceDir": "/path/to/workspace",
    "missionFile": "AGENTS.md"
  }
}
```

Quota is optional and off by default. Set `loop.dailyHoursMin`,
`loop.dailyHoursMax`, or `loop.totalHoursGoal` to a value above 0 to turn on a
daily limit or a total goal. A value of 0 means no quota.

Set `model.contextWindowTokens` to the model context window in tokens (default
32000). NightClaw trims old turns, caps tool results and leaves space for the
reply to stay inside this limit.

For LFM3-VL-2B, use `config/keyboard-stmt.gbnf` as the strict default grammar.
It allows one Lua statement in a keyboard call. `config/keyboard-lua.gbnf` is
the relaxed grammar. It also allows one-line `if ... then ... end` and
`for ... do ... end` lines. `config/keyboard.gbnf` stays as the loose variant.
Set `model.grammar` to the grammar text from `config/keyboard-stmt.gbnf` or
`config/keyboard-lua.gbnf`. NightClaw then sends the grammar without the
tools list. Tool calls are parsed from the reply text.
Keep `agent.maxTokens` at about 130. Leave `model.stopSequences` off.
Keep `model.chatTemplateKwargs` at `enable_thinking: false`.

Environment overrides: `NIGHTCLAW_HOME`, `NIGHTCLAW_CONFIG_PATH`,
`NIGHTCLAW_STATE_DIR`, `NIGHTCLAW_LOOP_STATE_DIR`, `NIGHTCLAW_GATEWAY_PORT`,
`NIGHTCLAW_GATEWAY_HOST`, `NIGHTCLAW_WORKSPACE_DIR`, `NIGHTCLAW_MODEL`,
`NIGHTCLAW_MODEL_BASE_URL`, `NIGHTCLAW_MODEL_API_KEY`.

## Loop

`nightclaw loop run|status|reset` runs the agent loop:

- One session per day (`nightclaw-loop-YYYY-MM-DD`). A session continues until
  it stops with a marker, so it can run past midnight. The daily work counter
  resets when a new session starts, not at midnight.
- It reads the `YOUR MISSION` section from `AGENTS.md` (or `--mission-file`).
- It tracks hours today and total hours. It stops with `QUOTA DONE` at the
  daily maximum. The agent stops with `TASK COMPLETE` at the total goal.
- The agent decides its own pauses with the `schedule_task` tool. The tool
  writes `rest-request.json` in the loop state folder. The loop wakes at the
  saved time.
- It writes a memory note before a rest or a stop and saves the wake time. By
  default `loop run` sleeps until the wake time. Pass `--exit-on-stop` to exit
  at once.
- On a failed or timed-out turn it backs off and retries. It does not restart
  any other process.
- `loop reset` removes only the state file. Memory files, progress notes and
  session transcripts stay safe.

## Agent tools

`screen_screenshot`, `mouse`, `keyboard`, `read_file`, `write_file`, `shell`,
`memory_note`, `schedule_task`.

`schedule_task` takes `afterMinutes` (integer 0 to 120) and `task` (what the
agent will do on wake). A value of 0 cancels a scheduled pause.

Desktop input uses system tools:

- Linux: `scrot` or `import` or `maim` or `grim` for screenshots, `xdotool`
  for mouse and keyboard.
- macOS: `screencapture` and `cliclick`.
- Windows: PowerShell screen capture and SendKeys.

## Data files

- `~/.nightclaw/nightclaw-loop/state.json`: loop state.
- `~/.nightclaw/nightclaw-loop/agent_decisions.log`: decision log.
- `~/.nightclaw/nightclaw-loop/memory-note.md`: rest and stop notes.
- `~/.nightclaw/nightclaw-loop/memory/YYYY-MM-DD.md`: daily notes from the
  `memory_note` tool.
- `~/.nightclaw/nightclaw-loop/progress.md`: progress notes.
- `~/.nightclaw/nightclaw-loop/sessions/`: one transcript per day.
- `~/.nightclaw/nightclaw-loop/screenshots/`: screen captures.

## Development

```sh
npm test
npm run typecheck
```
