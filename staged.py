import os, time, subprocess, glob, signal, json, re, datetime

WS = "/data/workspace"
NODE = "/data/home/node24/bin/node" if os.path.exists("/data/home/node24/bin/node") else "/data/workspace/node24/bin/node"
TYPING = WS + "/nc-mission-type.md"
REVIEW = WS + "/nc-mission-review.md"
REVIEW_CODE = WS + "/nc-mission-review-code.md"
LOGF = WS + "/staged-loop.log"
LINES = WS + "/typed-lines.txt"
RESTS = WS + "/rests.json"

REVIEW_SECONDS = 90
REST_DEFAULT_MIN = 15
REST_MIN, REST_MAX = 10, 20
MIN_RESTS_PER_DAY = 3
MAX_TYPING_MINUTES = 100
STOP_AT = (0, 30)
START_AT = (7, 20)

REVIEW_MISSION = """# YOUR MISSION
Review the Lua code typed since the last review.
Fix errors and write real code lines with the keyboard tool.
Use read_file or shell to check the file when needed.
Continue from the shown file tail. One keyboard type call adds one line to the end of the current file.
Write complete functions, not empty stubs. Do not type a bare end unless it closes a shown open block.
Do not repeat an assignment already in the file tail.
Do not type a rest comment in this review turn.
Do not type a -- STOP comment in this review turn.
Use schedule_task for any pause request.
"""

IST = datetime.timezone(datetime.timedelta(hours=5, minutes=30))
ME = os.getpid()


def ist_now():
    return datetime.datetime.now(IST)


def log(msg):
    with open(LOGF, "a") as f:
        f.write(ist_now().strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")


def line_count():
    try:
        with open(LINES) as f:
            return f.read().count("\n")
    except Exception:
        return 0


def read_line(n):
    try:
        with open(LINES) as f:
            lines = f.read().splitlines()
        return lines[n] if 0 <= n < len(lines) else ""
    except Exception:
        return ""


def today():
    return ist_now().strftime("%Y-%m-%d")


def code_count():
    return sum(1 for i in range(line_count()) if is_real_code_line(read_line(i)))


def is_rest_comment(line):
    return bool(re.match(r"^\s*--\s*REST\s+\d+\s*$", line))


def is_real_code_line(line):
    text = line.strip()
    if not text or text.startswith("--"):
        return False
    return True


def rest_turns_since_code():
    count = 0
    for i in range(line_count() - 1, -1, -1):
        line = read_line(i)
        if is_rest_comment(line):
            count += 1
        elif is_real_code_line(line):
            break
    return count


def load_rests():
    try:
        with open(RESTS) as f:
            d = json.load(f)
        if isinstance(d, dict) and d.get("date") == today():
            d.setdefault("count", 0)
            d.setdefault("forced", 0)
            d.setdefault("streak", 0)
            d.setdefault("code", code_count())
            return d
    except Exception:
        pass
    return {"date": today(), "count": 0, "forced": 0, "streak": 0, "code": code_count()}


def current_rest_streak(state):
    if code_count() != state.get("code", code_count()):
        return 0
    return state.get("streak", 0)


def save_rests(d):
    tmp = RESTS + ".tmp"
    with open(tmp, "w") as f:
        json.dump(d, f)
    os.replace(tmp, RESTS)


def loop_pids():
    pids = []
    for p in glob.glob("/proc/[0-9]*/cmdline"):
        try:
            cl = open(p, "rb").read().replace(b"\x00", b" ").decode("utf-8", "ignore")
        except Exception:
            continue
        pid = int(p.split("/")[2])
        if pid == ME:
            continue
        if "nightclaw.mjs" in cl and "loop run" in cl:
            pids.append(pid)
    return pids


def running():
    return len(loop_pids()) > 0


def kill_loop():
    for pid in loop_pids():
        try:
            os.kill(pid, signal.SIGKILL)
        except Exception:
            pass


def start_loop(mission, allow_rest=True, allow_stop=False):
    env = dict(os.environ)
    env.update({"HOME": "/data/home", "DISPLAY": ":1", "NIGHTCLAW_TWO_TOOLS": "1", "NIGHTCLAW_SMALL_SHOT": "1"})
    env["NIGHTCLAW_ALLOW_REST"] = "1" if allow_rest else "0"
    env["NIGHTCLAW_ALLOW_STOP"] = "1" if allow_stop else "0"
    with open(WS + "/ncloop-run.log", "a") as out:
        subprocess.Popen(
            [NODE, "nightclaw.mjs", "loop", "run", "--mission-file", mission],
            cwd=WS + "/NightClaw-new", env=env, stdout=out, stderr=out, stdin=subprocess.DEVNULL,
            start_new_session=True,
        )
    log("START loop with " + os.path.basename(mission))


def night_time():
    d = ist_now()
    now = d.hour * 60 + d.minute
    return now >= STOP_AT[0] * 60 + STOP_AT[1] and now < START_AT[0] * 60 + START_AT[1]


def stop_window():
    d = ist_now()
    now = d.hour * 60 + d.minute
    stop = STOP_AT[0] * 60 + STOP_AT[1]
    return stop - 30 <= now <= stop


def write_review_mission():
    with open(REVIEW_CODE, "w") as f:
        f.write(REVIEW_MISSION)


def parse_rest(line):
    m = re.search(r"--\s*REST\s+(\d+)", line)
    if m:
        return max(REST_MIN, min(REST_MAX, int(m.group(1))))
    return None


def due_rests(state):
    # minimum rests expected by now, so 3 land in a day
    d = ist_now()
    now = d.hour * 60 + d.minute
    if now < 12 * 60:
        need = 0
    elif now < 16 * 60:
        need = 1
    elif now < 20 * 60:
        need = 2
    else:
        need = MIN_RESTS_PER_DAY
    return max(0, need - state["count"])


def main():
    phase = "typing"
    base = line_count()
    t0 = time.time()
    rest_until = 0
    rest_minutes = REST_DEFAULT_MIN
    base_review = base
    day = today()
    write_review_mission()
    log("SUPERVISOR start, lines=%d" % base)
    while True:
        try:
            if today() != day:
                day = today()
                base = line_count()
                t0 = time.time()
                log("NEW DAY " + day)
            if night_time():
                if running():
                    kill_loop()
                    log("NIGHT stop at 00:30")
                time.sleep(30)
                continue
            if phase == "typing":
                if not running():
                    start_loop(TYPING, allow_rest=True, allow_stop=stop_window())
                n = line_count()
                asked = None
                for i in range(n - 1, base - 1, -1):
                    r = parse_rest(read_line(i))
                    if r:
                        asked = r
                        break
                state = load_rests()
                if asked and (rest_turns_since_code() >= 3 or current_rest_streak(state) >= 2):
                    kill_loop()
                    log("REFUSE third rest before real code, TYPING only")
                    base = n
                    t0 = time.time()
                    time.sleep(2)
                    start_loop(TYPING, allow_rest=False, allow_stop=stop_window())
                elif asked:
                    kill_loop()
                    rest_minutes = asked
                    phase = "review"
                    t0 = time.time()
                    base_review = n
                    log("AGENT asked for rest %d min at line %d, REVIEW turn" % (asked, n))
                    time.sleep(2)
                    start_loop(REVIEW_CODE, allow_rest=False, allow_stop=stop_window())
                elif due_rests(state) > 0:
                    kill_loop()
                    rest_minutes = REST_DEFAULT_MIN
                    phase = "review"
                    t0 = time.time()
                    base_review = n
                    log("MIN RESTS due, forced rest, REVIEW turn")
                    time.sleep(2)
                    start_loop(REVIEW_CODE, allow_rest=False, allow_stop=stop_window())
                elif time.time() - t0 >= MAX_TYPING_MINUTES * 60:
                    kill_loop()
                    rest_minutes = REST_DEFAULT_MIN
                    phase = "review"
                    t0 = time.time()
                    base_review = n
                    log("LONG block %d min with no rest, REVIEW turn" % MAX_TYPING_MINUTES)
                    time.sleep(2)
                    start_loop(REVIEW_CODE, allow_rest=False, allow_stop=stop_window())
            elif phase == "review":
                if (not running()) or (time.time() - t0 >= REVIEW_SECONDS):
                    kill_loop()
                    n = line_count()
                    for i in range(base_review, n):
                        r = parse_rest(read_line(i))
                        if r:
                            rest_minutes = r
                    state = load_rests()
                    if code_count() == state.get("code", code_count()):
                        streak = state.get("streak", 0) + 1
                    else:
                        streak = 0
                    state["code"] = code_count()
                    if streak >= 3:
                        state["streak"] = 2
                        save_rests(state)
                        log("REFUSE third rest before real code, TYPING only")
                        phase = "typing"
                        base = n
                        t0 = time.time()
                        start_loop(TYPING, allow_rest=False, allow_stop=stop_window())
                    else:
                        state["streak"] = streak
                        state["count"] += 1
                        save_rests(state)
                        rest_until = time.time() + rest_minutes * 60
                        log("REST %d min (rest %d today) until %s" % (rest_minutes, state["count"], ist_now().strftime("%H:%M:%S")))
                        phase = "rest"
            elif phase == "rest":
                if time.time() >= rest_until:
                    phase = "typing"
                    base = line_count()
                    t0 = time.time()
                    start_loop(TYPING, allow_rest=True, allow_stop=stop_window())
                    log("TYPING resume, lines=%d" % base)
            time.sleep(5)
        except Exception as e:
            log("ERR " + repr(e))
            time.sleep(10)


if __name__ == "__main__":
    main()
