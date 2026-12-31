import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function runPython(code) {
  const { stdout } = await execFileAsync("python3", ["-c", code], { cwd: ROOT, timeout: 10000 });
  return stdout.trim();
}

test("staged.py uses IST and fills missing rest-state fields", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nc-staged-"));
  try {
    const rests = path.join(tmp, "rests.json");
    const lines = path.join(tmp, "typed-lines.txt");
    await fs.writeFile(rests, JSON.stringify({ date: "__today__" }), "utf8");
    await fs.writeFile(lines, "local x = 1\n-- REST 15\n", "utf8");
    const out = await runPython(`
import json, staged
staged.RESTS = ${JSON.stringify(rests)}
staged.LINES = ${JSON.stringify(lines)}
day = staged.today()
with open(staged.RESTS, "w") as f:
    json.dump({"date": day}, f)
state = staged.load_rests()
assert state["count"] == 0, state
assert state["forced"] == 0, state
assert state["streak"] == 0, state
state["count"] = 2
state["streak"] = 1
staged.save_rests(state)
with open(staged.RESTS) as f:
    saved = json.load(f)
assert saved["count"] == 2 and saved["streak"] == 1, saved
offset = staged.ist_now().utcoffset().total_seconds()
assert offset == 330 * 60, offset
old = stage_date = staged.today()
with open(staged.RESTS, "w") as f:
    json.dump({"date": "2000-01-01", "count": 3, "forced": 3, "streak": 2}, f)
fresh = staged.load_rests()
assert fresh["count"] == 0 and fresh["streak"] == 0, fresh
print("ok")
`);
    assert.equal(out, "ok");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
