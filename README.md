# LI Heat

A live map and navigation app for Long Island and NYC that shows:
- **Police reports** from Waze (with a "likely still there" confidence score)
- **Accidents, road hazards and closures**
- **Speed and red-light cameras** (OpenStreetMap)
- **Predicted police hotspots** by hour and day, learned from your own logged history
- **Traffic jams**
- **Navigation** that scores routes by time, traffic, cops, cameras, hotspots and closures, with a 3D drive view, a turn banner with lanes, live speed limits, alerts, and a trip summary

How it works:
- **An old phone (or any computer) at home** runs `logger/run.py`. Every 3 minutes (6 overnight) it grabs Waze data and pushes it to the `data` branch of this repo. Waze blocks GitHub's servers, so this has to run on a home internet connection.
- **GitHub Pages** hosts `index.html`, which reads the data straight from the `data` branch.
- The repo has to stay **public** so the map can read the data.

---

## 1. Repo files

```
index.html               the app
manifest.webmanifest     makes "Add to Home Screen" look like a real app
icon-180.png, icon-512.png
.github/workflows/fetch.yml   publishes the app to GitHub Pages
.gitignore
logger/fetch.py          talks to Waze, builds live.json / history.json / hotspots.json
logger/cams.py           daily: every camera + plate reader on Long Island / NYC -> cams.json
supabase/setup.sql       the Friends database (run once in Supabase)
supabase/setup2.sql      part 2: friend cop reports, alerts, ETA links, meetups, predictions anywhere
supabase/functions/notify/index.ts   sends phone notifications (Supabase Edge Function)
sw.js                    lets the phone show notifications with the app closed
supabase/setup3.sql      part 3: auto-share drives through OwnTracks
supabase/setup4.sql      part 4: "finished a drive" alerts (miles, time, top speed)
supabase/functions/owntracks/index.ts   receives OwnTracks locations (Supabase Edge Function)
logger/run.py            the loop: fetch, publish, retry, self-update
logger/termux-autostart.sh    starts the logger automatically when the phone boots
```

## 2. GitHub token (once)

1. GitHub → profile picture → **Settings** → **Developer settings** → **Personal access tokens** → **Fine-grained tokens** → **Generate new token**.
2. Name `li-heat-logger`, expiration 1 year, **Only select repositories** → `Cop-tracker`.
3. Repository permissions → **Contents: Read and write**. Generate it and copy the token.

## 3. Old Samsung setup (once)

1. Install **Termux** and **Termux:Boot** from **F-Droid** (not the Play Store). Open Termux:Boot once.
2. In Termux:
   ```
   pkg update -y && pkg install -y python git
   git clone https://github.com/sebas2007/Cop-tracker
   cd Cop-tracker/logger
   echo "github_pat_PASTE_HERE" > token.txt
   sh termux-autostart.sh install
   termux-wake-lock
   python run.py
   ```
   Every few minutes you'll see a line like `ok · tiles 9/9 · police 41 · hazards 23 · jams 63 · history 1200 (+3)`.
3. Android Settings → Apps → Termux → Battery → **Unrestricted**. Keep the phone plugged in and on Wi-Fi.

From then on:
- **It starts on its own after a reboot** (Termux:Boot) and restarts itself if it ever crashes.
- **It updates itself:** every 12 hours it pulls the newest logger code from this repo, so improvements reach the phone automatically.
- **It backs off** (waits longer between tries) if Waze or the internet has problems, and logs to `logger/logger.log`.
- **New phone?** Your history is restored from GitHub automatically on first run.

## 4. Data files (on the `data` branch)

| File | What | Updated |
|---|---|---|
| `live.json` | current police (duplicates merged), hazards, jams | every run |
| `hotspots.json` | compact hotspot grid by hour/weekday (what the app's Predict tab uses) | every 30 min |
| `cams.json` | speed / red light cameras + license plate readers for LI + NYC, so the app doesn't wait on busy map servers | daily |
| `history.json` | raw log of every police sighting, 90 days | every 6 hours |

## 5. Friends setup (once, about 10 minutes)

The Friends tab (live friends map + weekly leaderboards) needs a free Supabase database.
Only you do this. Friends just open your invite link.

1. Go to **supabase.com**, sign up (free), and click **New project**. Pick any name and password, and the region closest to you. Wait about 2 minutes while it starts.
2. Open **Authentication → Sign In / Providers** and turn on **Allow anonymous sign-ins**. Save. (This lets friends join without making an account.)
3. Open **SQL Editor → New query**. Paste everything from `supabase/setup.sql`, then click **Run**. It should say "Success".
4. Open **Project Settings → API** (may be called **API Keys** / **Data API**). Copy the **Project URL** and the **anon public** key (or the **publishable** key).
5. In `index.html`, find these two lines near the bottom and paste your values between the quotes:
   ```
   const SB_URL = "";
   const SB_KEY = "";
   ```
   Both are safe to be public. The database only answers through locked-down functions that return people in *your* groups.
6. Upload `index.html` to GitHub as usual. Open the app → **Friends** → pick a name → **Create** a group → **Invite** sends your friends the link.

**Privacy:** your location is sent only while you're in **Drive mode** (never from demo drives) and is wiped the moment you leave it. Friends only see drives updated in the last 2 minutes. You can turn **Share my drives** off any time in the Friends tab.

**Leaderboards (weekly, reset every Monday):** Miles · Cops passed (cops you drove within ~650 ft of) · Smoothest (fewer hard brakes = higher score) · Clean streak (driving days in a row without going 10+ mph over the limit). There's deliberately no top-speed board.

## 6. Part 2 setup (friend reports, alerts, ETA links, meetups, predictions anywhere)

1. **Database:** Supabase → **SQL Editor → New query** → paste all of `supabase/setup2.sql` → **Run**.
2. **Notification sender:** Supabase → **Edge Functions → Deploy a new function → Via editor**. Name it `notify`, paste `supabase/functions/notify/index.ts`, click **Deploy**. Open the function's **Details/Settings** and turn **Verify JWT** OFF (the code checks sign-in itself).
3. **Notification keys:** Edge Functions → **Secrets** → add `VAPID_PUBLIC` (the key in `index.html` after `VAPID_PUB =`) and `VAPID_PRIVATE` (kept private, never put it in this repo).
4. **Logger → Supabase (predictions anywhere + keeps the free project awake):** in SQL Editor run `select secret from logger_config;` and copy the result. On the Samsung, create `logger/supabase.json`:
   ```
   {"url": "https://YOUR-PROJECT.supabase.co", "key": "sb_publishable_...", "secret": "PASTE_SECRET"}
   ```
   It's in `.gitignore`, so it never gets uploaded.
5. **iPhone alerts:** in Safari tap **Share → Add to Home Screen**, open LI Heat from the Home Screen, then **Friends → Turn on alerts**.

**What each piece does**
- **Report cop** (Drive mode, red chip): your groups see it right away, and friends with alerts on get a notification if it's within their radius. Friends driving past get asked "still there / gone"; enough "gone" votes hide it.
- **Share ETA** (route menu): a link anyone can open, no app needed, showing your car and arrival time. It stops when you leave Drive mode (or after 4 hours).
- **Meetups**: 📍 next to a group → search a place. Everyone sees who's on the way, how far, and who has arrived.
- **Your drives**: kept only on your phone (Friends tab). Tap one to see the route.
- **Predictions anywhere**: the Predict tab pulls hotspots for wherever the map is, from the logger's uploads plus friend reports. The logger now also covers Indianapolis.

## 7. Auto-share drives with OwnTracks (phone locked, app closed)

One-time server setup (you):
1. Supabase → **SQL Editor → New query** → paste `supabase/setup3.sql` → **Run**.
2. Supabase → **Edge Functions → Deploy a new function → Via editor**, name it `owntracks`, paste `supabase/functions/owntracks/index.ts`, **Deploy**, then turn **Verify JWT** OFF for it.

Each person (takes a minute):
1. LI Heat → **Friends → Auto-share drives → 1 · Get OwnTracks** (free, App Store).
2. Back in LI Heat tap **2 · Connect it to LI Heat** → OwnTracks opens → **Import**.
3. When OwnTracks asks for location, choose **Allow While Using**, then later **Change to Always Allow** (iPhone asks in two steps).

How it behaves: shares only while moving 7+ mph; about every minute (or 200 m) on streets and every ~3 minutes at highway speed (50+ mph), switched automatically by the server; drops to a low-power mode below 25% battery. Parked for 4 minutes = drive over, location wiped. Between updates friends see an **estimated** position (slightly faded car) gliding along the route, slowing and stepping if an update is late. If LI Heat is open in Drive mode, its live data is used instead.

## Using the app

- **🔍 Search:** addresses and places, plus one-tap nearby chips (Gas, Food, Coffee, Parking, Groceries, Pharmacy, EV charging) sorted by distance. **Long-press the map** to drop a pin and get directions.
- **Directions:** up to 4 routes with cops, cameras, hotspots, accidents, closures and traffic. Route style is Fastest, Smart or Avoid cops; you can also avoid highways or tolls and add stops.
- **Drive mode:** 3D map that turns with you, a speed gauge, the speed-limit sign, cop/camera/hazard alerts for things **ahead** of you, voice callouts, and an automatic pull-back when a cop is near. The ☰ menu has Overview, Add stop, the turn list and End route.
- **Predict:** a 24-hour clock of when reports happen, a heatmap with Play 24h, and the top likely spots (filter to spots with 3+ or 5+ sightings).
- **⚙️ Settings:** layers, alert distances, sounds, voice, 3D buildings and terrain, route style, and an optional TomTom key for live traffic (capped at 200 requests a day).

## Notes

- This uses the unofficial endpoint behind the Waze Live Map. Waze can change or block it at any time, and scraping it is against their terms.
- Reports come from Waze users and can be wrong or out of date. Camera data is community-mapped and can be incomplete.
- Free services used: Photon (search), OSRM (routing), Overpass/OpenStreetMap (cameras, places, speed limits), OpenFreeMap (3D buildings), AWS elevation tiles (terrain), CARTO (map, free key), Esri (satellite).

## 8. "Finished a drive" alerts (v29)
When a friend's drive ends (LI Heat or OwnTracks), the group gets: 🏁 Sebas finished a drive · 12.4 mi · 23 min · top 61 mph.
1. Supabase → SQL Editor → paste `supabase/setup4.sql` → Run.
2. Edge Functions → `notify` → replace the code with `supabase/functions/notify/index.ts` → Deploy.
3. Edge Functions → `owntracks` → replace the code with `supabase/functions/owntracks/index.ts` → Deploy.
Drives under 0.3 mi don't send anything. Friends who turned off drive alerts don't get these either.

## 9. v48–v50 setup (lock-screen cop alerts, drive history, helicopters, more camera states, police detector)
Do these once, in order. Each one is optional; skipping one only turns that feature off.

1. **Supabase → SQL Editor:** run `supabase/setup9.sql`, then `supabase/setup10.sql`.
   - setup9: "Police ahead" notifications with the screen locked (uses OwnTracks).
   - setup10: drive history saved to your account (app drives + OwnTracks drives), and friends stay on the map ("2 min ago") while the app hands over to OwnTracks.
2. **Supabase → Edge Functions:** redeploy `owntracks` and `camscan` with the new files, and deploy two new functions: `aircraft` (`supabase/functions/aircraft/index.ts`, no secrets) and `ny511` (`supabase/functions/ny511/index.ts`, live 511NY crashes/closures + the hub's Waze CIFS feed). For `ny511`, add the Supabase secrets `NY511_USER` and `NY511_PASS` (the same NYSDOT data-hub login as in GitHub). `NY511_KEY` (511ny.org developer key) is optional.
3. **GitHub → Settings → Secrets and variables → Actions:** add any state camera keys you have (`GA511_KEY`, `WI511_KEY`, `UT511_KEY`, `LA511_KEY`, `ID511_KEY`, `AK511_KEY`, `NY511_KEY`, `OHGO_KEY`, `WSDOT_KEY`), then Actions → **Update data** → Run workflow.
4. **Police detector (YOLO):** make a free account at roboflow.com → Settings → API Keys → copy the *Private API Key* → add it as the GitHub secret `ROBOFLOW_KEY` → Actions → **Train police detector** → Run workflow. It trains on GitHub's servers (up to ~5 hours) and publishes `police.onnx` + `report.json` to the `model` branch.

New in the app: **Drives** (menu → 🕓 Drives, or Friends → All drives) with replay and achievements · faster-route **Switch / Keep** popup (Settings → Navigation → Faster route found) · white turn arrows on the route · **Helicopters & planes**, **Weather radar**, **Weather warnings** layers (Settings → Map).

## 10. "Update data now" button (Settings → Admin)
The password and GitHub token are kept only in Supabase, never in the app (the app's code is public).
1. GitHub → your profile → Settings → Developer settings → **Fine-grained tokens** → Generate new token. Repository access: **Only select repositories → Cop-tracker**. Permissions → **Actions: Read and write**. Generate and copy it.
2. Supabase → Edge Functions → Secrets: add `GH_TOKEN` (that token) and `RUN_PASS` (the password you'll type in the app).
3. Supabase → Edge Functions → deploy a new function named `rundata` with `supabase/functions/rundata/index.ts`, Verify JWT **off**.
5 wrong passwords lock it for 15 minutes; it can run at most once every 5 minutes.

## 11. Police + incidents from other states' 511 (live, in the ny511 function)
The `ny511` function now also reads Georgia, Wisconsin, Utah, Louisiana, Idaho, Alaska, Ohio (OHGO) and Washington (WSDOT),
but only for states whose key is in **Supabase → Edge Functions → Secrets** (the GitHub secrets are only for cameras).
Use the same names as in GitHub: `GA511_KEY`, `WI511_KEY`, `UT511_KEY`, `LA511_KEY`, `ID511_KEY`, `AK511_KEY`, `OHGO_KEY`, `WSDOT_KEY`.
A state is only asked when someone's map is looking at it, at most once a minute (511 sites allow 10 calls a minute).
Police dots from 511 are operator-posted "police activity" events (not driver reports) and stay while the state lists them as active.

## 12. Camera watch: YOLO + Gemini (`.github/workflows/camwatch.yml`)
Every 15 minutes GitHub's servers check every public traffic camera around Long Island / NYC and Indianapolis.
A police detector trained on real traffic-camera pictures (`yolo/police.onnx`, YOLO11s) screens them, and only the
pictures it flags go to Gemini, which makes the final call. Gemini's answers go into the same Supabase `cam_ai` table
the `camscan` function uses, so confirmed police show up as 🤖 AI markers and "Police ahead" alerts with no app change.
YOLO never puts anything on the map by itself.
1. **GitHub → Settings → Secrets and variables → Actions → New repository secret**, add:
   - `GEMINI_API_KEY`: a key from aistudio.google.com/apikey (make it in a *new* Google project so it has its own free quota)
   - `SUPABASE_URL`: `https://<your project>.supabase.co`
   - `SUPABASE_SERVICE_KEY`: Supabase → Project Settings → API Keys → the **secret** (service_role) key
2. Actions → **Camera watch (YOLO + Gemini)** → Run workflow, and open the run to see what it found.
Retrain the model on more camera pictures with `collect_cops.py` / `train_v3.py` (kept on the laptop), then replace `yolo/police.onnx`.
