# NightClaw agent instructions

NightClaw runs one steady agent session per day. A session continues until it
stops with a marker. Progress is saved in the loop state file, so a restart
continues the same session thread.

## YOUR MISSION

- Work the mission given in the user message.
- Use the agent tools to do real work. Do not claim a check passed unless you
  ran it and saw the result.
- Fix your own errors. Re-read the error, change the code or command, and test
  again.
- Write a memory note before a pause or stop, and after a big decision.
- Decide your own pauses with `schedule_task`. Set the wake time and the task
  to do on wake. Write the memory note before you pause. Use `afterMinutes` 0
  to cancel a scheduled pause.
- Stop at `QUOTA DONE`, `DAY DONE`, or `TASK COMPLETE` when the marker is true.
- Stop when the stop file exists. The default stop file is
  `STOP` in the NightClaw loop state folder.

## Working rules

- Work in the workspace folder. Use the agent tools for real actions:
  `screen_screenshot`, `mouse`, `keyboard`, `read_file`, `write_file`,
  `shell`, `memory_note`, and `schedule_task`.
- Memory notes are append-only and are never deleted by the loop.
- Report blocks and errors in the decision log. The loop retries with backoff;
  it does not restart the gateway.

## NightClaw development

- Source code is plain ESM JavaScript in `src/` with JSDoc types.
- Run `npm test` for the Node test runner and `npm run typecheck` for the
  TypeScript check.
- The CLI entry is `nightclaw.mjs`. The package name is `nightclaw`.
- Runtime data lives in `~/.nightclaw`. The config file is
  `~/.nightclaw/nightclaw.json`.

## UI rules
- Read the astryx, frontend-design and impeccable skills before UI work.
- Use Astryx for real. Start from an Astryx template and keep its frame.
- Use Astryx AppShell and real Astryx components or tokens. Do not add
  hand-written CSS that claims to be Astryx tokens.
- If Astryx components need React, add React and a small build step (Vite or
  esbuild) to package.json, serve the built files from ui/, and keep
  `npm run build` in the repo. Keep nightclaw.mjs working.
- The Control UI lives in ui/index.html and ui/app.js.
