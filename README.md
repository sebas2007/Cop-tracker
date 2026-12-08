# LI Heat

A live map of Waze police reports, traffic, and predicted police hotspots for Long Island and NYC.

How it works:
- **An old phone (or any computer) at home** runs `logger/run.py`. Every 3 minutes it grabs Waze data and pushes it to the `data` branch of this repo. (Waze blocks GitHub's servers, so the fetching has to happen on a home internet connection.)
- **GitHub Pages** hosts `index.html`, which reads the data straight from the `data` branch.
- The repo has to stay **public** so the map can read the data.

---

## 1. Update the repo (once)

Upload/replace these files on GitHub:
- `index.html`
- `.gitignore`
- `.github/workflows/fetch.yml`
- `logger/fetch.py`
- `logger/run.py`

Then delete the old `scripts/` folder if it's there.

## 2. Make a GitHub token (once)

1. GitHub → your profile picture → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Name: `li-heat-logger`. Expiration: 1 year.
3. Repository access: **Only select repositories** → `Cop-tracker`.
4. Permissions → Repository permissions → **Contents: Read and write**.
5. Generate it and copy the token (starts with `github_pat_`). Keep it private.

## 3. Set up the old Samsung

1. Install **Termux** from **F-Droid** (f-droid.org). Don't use the Play Store version; it's outdated and breaks.
2. Open Termux and run:
   ```
   pkg update -y && pkg install -y python git
   ```
3. Download the logger:
   ```
   git clone https://github.com/sebas2007/Cop-tracker
   cd Cop-tracker/logger
   ```
4. Save your token (paste it between the quotes):
   ```
   echo "github_pat_PASTE_HERE" > token.txt
   ```
5. Start it:
   ```
   termux-wake-lock
   python run.py
   ```
   Every 3 minutes you should see a line like `[02:51] ok · tiles 9/9 · police 41 · jams 63 · history 41`.

## 4. Keep it running 24/7

- Keep the phone **plugged in** and on **home Wi-Fi**.
- Android Settings → Apps → Termux → Battery → **Unrestricted**. This stops Samsung from killing it.
- Leave Termux running (the notification stays in your status bar). You can turn the screen off.
- If the phone restarts, open Termux and run `cd Cop-tracker/logger && termux-wake-lock && python run.py` again.

**Using a laptop instead?** Same thing: install Python + Git, then do steps 3–5 in a terminal (use `python3` on Mac).

## Troubleshooting

- **`ERROR · All tiles failed … 403`** means Waze is blocking that connection too. Tell Claude.
- **`git push failed`** means the token is wrong, expired, or missing Contents: Read and write.
- **Map still says DEMO** means the logger hasn't pushed yet, or the repo is private.
- Map data can lag up to ~5 minutes behind the phone (GitHub caches files briefly).
