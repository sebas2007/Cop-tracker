#!/usr/bin/env python3
"""Logger loop: fetch Waze every few minutes and publish to GitHub.

Runs forever on an old phone (Termux) or any computer at home.
Data is pushed to a separate branch called `data` as ONE commit that gets
replaced each time, so the repo never grows. The map reads it from there.

Setup: put your GitHub token in logger/token.txt, then:  python run.py
"""
import os
import pathlib
import shutil
import subprocess
import sys
import time
import traceback

import cams
import fetch
import json
import urllib.request

# ---- settings ----
REPO = "sebas2007/Cop-tracker"   # your-username/your-repo
EVERY_MIN = 3                    # how often to fetch (daytime)
NIGHT_EVERY_MIN = 6              # 1am-5am New York time: fewer reports, save battery
HOTSPOTS_EVERY_MIN = 30          # rebuild the Predict summary
CAMS_EVERY_H = 24               # refresh Long Island + NYC cameras for the app
HISTORY_EVERY_MIN = 360          # upload the full raw log (big file) every 6 hours
UPDATE_EVERY_H = 12              # check GitHub for a newer version of this logger
# ------------------

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / ".publish"          # local clone of the `data` branch
LOG = HERE / "logger.log"


def log(msg):
    line = time.strftime("[%m-%d %H:%M] ") + msg
    print(line, flush=True)
    try:
        if LOG.exists() and LOG.stat().st_size > 1_000_000:     # keep the log small
            LOG.replace(HERE / "logger.old.log")
        with LOG.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def git(*args, check=True, cwd=None):
    return subprocess.run(["git", "-C", str(cwd or OUT), *args], check=check, capture_output=True, text=True)


def setup():
    tok_file = HERE / "token.txt"
    if not tok_file.exists():
        sys.exit("Missing logger/token.txt - paste your GitHub token into it (see README).")
    token = tok_file.read_text(encoding="utf-8-sig").strip()       # utf-8-sig: Notepad sometimes adds an invisible mark
    if not (OUT / ".git").exists():
        OUT.mkdir(exist_ok=True)
        subprocess.run(["git", "init", "-q", str(OUT)], check=True)
        git("checkout", "-q", "-b", "data")
        git("config", "user.name", "li-heat-logger")
        git("config", "user.email", "logger@users.noreply.github.com")
        # keep what's already published (so a phone swap doesn't wipe your history)
        git("remote", "add", "origin", f"https://x-access-token:{token}@github.com/{REPO}.git", check=False)
        if git("fetch", "-q", "--depth", "1", "origin", "data", check=False).returncode == 0:
            git("reset", "-q", "--hard", "origin/data", check=False)
            fetch.DATA.mkdir(exist_ok=True)
            for f in ("history.json",):
                if (OUT / f).exists() and not (fetch.DATA / f).exists():
                    shutil.copy2(OUT / f, fetch.DATA / f)
                    log("restored history from GitHub")
    git("remote", "remove", "origin", check=False)
    git("remote", "add", "origin", f"https://x-access-token:{token}@github.com/{REPO}.git")


def publish(files):
    for f in files:
        src = fetch.DATA / f
        if src.exists():
            shutil.copy2(src, OUT / f)
    git("add", "-A")
    has_commit = git("rev-parse", "--verify", "HEAD", check=False).returncode == 0
    msg = time.strftime("data %Y-%m-%d %H:%M")
    git("commit", "-q", "--amend" if has_commit else "--allow-empty", "-m", msg, check=False)
    r = git("push", "-q", "-f", "origin", "data", check=False)
    if r.returncode != 0:
        raise RuntimeError("git push failed: " + r.stderr.strip().replace(str(OUT), "")[:200])


SB_CONF = HERE / "supabase.json"   # optional: {"url": "...", "key": "sb_publishable_...", "secret": "..."} (never committed)
last_sb = 0


def upload_sightings():
    """Send recent police sightings to Supabase so the app can predict hotspots anywhere.
    Also keeps the free Supabase project awake (it pauses after ~a week of no activity)."""
    global last_sb
    if not SB_CONF.exists():
        return "supabase: not set up"
    conf = json.loads(SB_CONF.read_text(encoding="utf-8-sig"))
    hist = fetch.load(fetch.HIST, {"rows": []})
    since = (last_sb or (time.time() - 3 * 86400)) * 1000 - 120000   # first run: last 3 days
    rows = [r for r in hist.get("rows", []) if r[4] >= since]
    total = 0
    for i in range(0, max(len(rows), 1), 500):                       # small batches
        req = urllib.request.Request(conf["url"].rstrip("/") + "/rest/v1/rpc/log_sightings", method="POST",
                                     data=json.dumps({"p_secret": conf["secret"], "p_rows": rows[i:i + 500]}).encode(),
                                     headers={"apikey": conf["key"], "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as r:
            total += int(r.read() or 0)
    last_sb = time.time()
    return f"supabase: {total} sightings"


def self_update():
    """Pull the latest logger code from GitHub; restart if it changed."""
    repo = HERE.parent
    if not (repo / ".git").exists():
        return
    before = git("rev-parse", "HEAD", cwd=repo, check=False).stdout.strip()
    if git("pull", "-q", "--ff-only", cwd=repo, check=False).returncode != 0:
        return
    after = git("rev-parse", "HEAD", cwd=repo, check=False).stdout.strip()
    if before and after and before != after:
        log("updated logger code - restarting")
        if os.name == "nt":                      # Windows: execv is unreliable, start a fresh copy instead
            sys.exit(subprocess.call([sys.executable, str(HERE / "run.py")]))
        os.execv(sys.executable, [sys.executable, str(HERE / "run.py")])


def main():
    setup()
    log(f"LI Heat logger started - every {EVERY_MIN} min ({NIGHT_EVERY_MIN} overnight). Ctrl+C to stop.")
    last_hot = last_hist = last_upd = last_cams = 0
    fails = 0
    while True:
        now = time.time()
        try:
            if now - last_upd > UPDATE_EVERY_H * 3600:
                last_upd = now
                self_update()
            hot = now - last_hot > HOTSPOTS_EVERY_MIN * 60
            status = fetch.run(write_hotspots=hot)
            files = ["live.json"] + (["hotspots.json"] if hot else [])
            if now - last_hist > HISTORY_EVERY_MIN * 60:
                files.append("history.json")
                last_hist = now
            if now - last_cams > CAMS_EVERY_H * 3600:
                try:
                    log(cams.build()); files.append("cams.json"); last_cams = now
                except Exception as e:      # cameras are a bonus: never block the police data
                    log(f"cams skipped · {e}"); last_cams = now - CAMS_EVERY_H * 3600 + 1800   # retry in 30 min
            publish(files)
            if hot:
                try:
                    log(upload_sightings())
                except Exception as e:      # optional extra: never block the main data
                    log(f"supabase skipped · {e}")
                last_hot = now
            fails = 0
            log("ok · " + status)
        except Exception as e:
            fails += 1
            log(f"ERROR ({fails} in a row) · {e}")
            if not isinstance(e, RuntimeError):
                traceback.print_exc()
        hour = fetch.ny_time(time.time() * 1000).hour
        wait = (NIGHT_EVERY_MIN if 1 <= hour < 5 else EVERY_MIN) * 60
        if fails:                                    # back off when Waze or the network is unhappy
            wait = min(30 * 60, wait * (2 ** min(fails - 1, 4)))
        time.sleep(wait)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nstopped")
