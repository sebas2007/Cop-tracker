# Scout

A live map and navigation app for Long Island, NYC and Indianapolis (GitHub Pages + Supabase), with four modes
(tap the version label): 🚗 Drive, ⛵ Boat, ✈️ Fly, 🎣 Fish.

**Drive:** police reports from your friends and the AI camera watch, speed / red-light cameras and plate readers,
"police likely" predictions by hour, live traffic (TomTom), 511 incidents, navigation with lanes and alerts,
gas prices and the cheapest gas on your route, best time to leave, parking, follow a friend, drive history.
**Dash (More → DoorDash):** delivery mileage, deliveries, earnings, IRS write-off and a CSV mileage log, kept on the phone.
**Boat:** fast NOAA chart, depth shading + "too shallow for your boat", buoys and lights, tides, marine weather,
anchor alarm, man-overboard, trip log. **Fly:** FAA sectional / TAC / IFR charts, METAR/TAF, TFRs, weight & balance, and a flight tracker
(type a flight number: its airports, a predicted route plus the likely alternatives with the reason for each, from FAA preferred / CDR / TEC routes,
how the flight flew yesterday, today's delays and thunderstorm areas, and the airplane type; a flight view like Drive's navigation screen,
GPS in airplane mode, live ADS-B on plane Wi-Fi, OpenStreetMap taxiway and gate maps that turn heading up while you taxi, inferred phase of flight, every likely route saved for offline, a pilot data panel with the inferred approach, glidepath, airspeeds, wind and autopilot
from ADS-B, altitude in ft MSL plus AGL from terrain tiles, published FAA instrument approaches (CIFP) drawn with fix altitudes and matched to your track,
winds-aloft landing times, dead reckoning when GPS drops, a north-up / track-up button, a flight logbook with replay and GPX, a Lock Screen card in the iPhone app,
a Demo flight (in the flight menu and the Flight tab) that flies your route gate to gate so you can see it all work, a 3D view switch with a camera button for a chase view over real 3D terrain, a cockpit view and a glass panel
(3D airplanes are CC0, see models/LICENSE.md), and an airplane picker with about 90 types).
**Fish:** bite score, fishing spots (wrecks, reefs, piers, ramps), catch log and predicted spots.

## How it fits together

| Piece | Where | What it does |
|---|---|---|
| `index.html`, `sw.js`, icons | GitHub Pages (`.github/workflows/fetch.yml`) | the whole app; the deploy also writes `version.json` for the update check |
| `.github/workflows/data.yml` + `logger/` | GitHub Actions, every 6 h | crash data → hotspots, cameras, 511, traffic-camera tiles → `data` branch |
| `.github/workflows/aero.yml` + `logger/aero_build.py` | GitHub Actions, weekly | FAA routes, fixes, airways, SIDs/STARs, runway ends, diagram links → `aero` branch (flight tracker) |
| `.github/workflows/nas.yml` + `logger/nas_build.py` | GitHub Actions, every 15 min | FAA airport delays, ground stops and closures, and convective SIGMETs (aviationweather.gov) → `nas` branch (flight tracker) |
| `.github/workflows/camwatch.yml` + `yolo/camwatch.py` | GitHub Actions (started every 15 min by Supabase `drivewatch`) | YOLO screens every public traffic camera, Gemini confirms → `cam_ai` |
| `.github/workflows/train-yolo.yml` + `yolo/train_yolo.py` | GitHub Actions, by hand | retrains the police detector, including your "cop / not a cop" answers |
| `supabase/setup*.sql` | Supabase → SQL Editor, in number order | the database (friends, reports, drives, AI results, limits…) |
| `supabase/functions/*` | Supabase Edge Functions | server parts (push, OwnTracks, 511, fuel prices, places, events, scans…) |

The old Waze logger (`logger/run.py` on a phone at home) is no longer used.

## Rebuilding Supabase from this repo

1. New Supabase project → SQL Editor → run `supabase/setup.sql`, then `setup2.sql` … `setup30.sql` in order.
2. Edge Functions: deploy every folder in `supabase/functions/` with the same name, including the updated `ais` function after setup30.sql.
   `flighthist` (how a flight number flew yesterday, from OpenSky) is optional: the app asks OpenSky directly first; add `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` for a higher OpenSky allowance.
   Verify JWT **off** only for `owntracks` and `drivewatch` (they check their own secrets); **on** for the rest.
3. Edge Function secrets (Supabase → Edge Functions → Secrets), never in the app or the repo:
   `VAPID_PUBLIC`, `VAPID_PRIVATE`, `VAPID_SUBJECT` (mailto: your real email), `GH_TOKEN`, `GEMINI_API_KEY`,
   `GOOGLE_PLACES_KEY`, `NY511_USER`, `NY511_PASS`, `RUN_PASS`, `CRON_SECRET`, optional `SG_CLIENT_ID`, state 511 keys. Open Waters AIS is free for personal use and needs no key; `ais` stores shared vessel positions in Supabase.
4. Supabase Cron: `drivewatch` every minute (with header `x-cron-secret: <CRON_SECRET>`), `ny511` every 5 min with body `{"record":1}`.
5. GitHub repo secrets: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `GEMINI_API_KEY`, `ROBOFLOW_KEY`, plus the data job's keys.

## TomTom (live traffic, optional)

Free key at developer.tomtom.com (Traffic + Routing APIs on). In the app: Settings → TomTom live traffic → paste →
**Connect**. The key is only saved after TomTom accepts it. The app caps itself at 200 route checks and 400 incident
checks a day.

## iPhone

Open the site in Safari → Share → Add to Home Screen, open it from the icon, allow location (Precise on) and alerts.
Add Scout to your Driving Focus so alerts come through.
