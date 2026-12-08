#!/usr/bin/env python3
"""Logger loop: fetch Waze every few minutes and publish to GitHub.

Runs forever on an old phone (Termux) or any computer at home.
Data is pushed to a separate branch called `data` as ONE commit that gets
replaced each time, so the repo never grows. The map reads it from there.

Setup: put your GitHub token in logger/token.txt, then:  python run.py
"""
import pathlib
import shutil
import subprocess
import sys
import time
import traceback

import fetch

# ---- settings ----
REPO = "sebas2007/Cop-tracker"   # your-username/your-repo
EVERY_MIN = 3                    # how often to fetch
# ------------------

HERE = pathlib.Path(__file__).resolve().parent
OUT = HERE / ".publish"          # local clone of the `data` branch


def git(*args, check=True):
    return subprocess.run(["git", "-C", str(OUT), *args], check=check,
                          capture_output=True, text=True)


def setup():
    tok_file = HERE / "token.txt"
    if not tok_file.exists():
        sys.exit("Missing logger/token.txt - paste your GitHub token into it (see README).")
    token = tok_file.read_text().strip()
    if not (OUT / ".git").exists():
        OUT.mkdir(exist_ok=True)
        subprocess.run(["git", "init", "-q", str(OUT)], check=True)
        git("checkout", "-q", "-b", "data")
        git("config", "user.name", "li-heat-logger")
        git("config", "user.email", "logger@users.noreply.github.com")
    git("remote", "remove", "origin", check=False)
    git("remote", "add", "origin", f"https://x-access-token:{token}@github.com/{REPO}.git")


def publish():
    for f in ("live.json", "history.json"):
        src = fetch.DATA / f
        if src.exists():
            shutil.copy2(src, OUT / f)
    git("add", "-A")
    has_commit = git("rev-parse", "--verify", "HEAD", check=False).returncode == 0
    msg = time.strftime("data %Y-%m-%d %H:%M")
    if has_commit:
        git("commit", "-q", "--amend", "-m", msg)
    else:
        git("commit", "-q", "-m", msg)
    r = git("push", "-q", "-f", "origin", "data", check=False)
    if r.returncode != 0:
        raise RuntimeError("git push failed: " + r.stderr.strip().replace(str(OUT), ""))


def main():
    setup()
    print(f"LI Heat logger started - fetching every {EVERY_MIN} min. Ctrl+C to stop.")
    while True:
        stamp = time.strftime("%H:%M")
        try:
            status = fetch.run()
            publish()
            print(f"[{stamp}] ok · {status}")
        except Exception as e:
            print(f"[{stamp}] ERROR · {e}")
            if not isinstance(e, RuntimeError):
                traceback.print_exc()
        time.sleep(EVERY_MIN * 60)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        print("\nstopped")
