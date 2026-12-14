# Scout iPhone app (private)

A native iPhone app around the live Scout site. **Nothing moves**: GitHub Pages, the data branch, the GitHub
Actions jobs, and Supabase (database and Edge Functions) all stay exactly as they are. The app opens
`https://sebas2007.github.io/Cop-tracker/?app=ios` in a full-screen web view, so every push to `main` shows up
in the app right away, with no rebuild needed.

It isn't published. It runs on your own iPhone, signed with your free Apple ID ("7-day" signing). You can switch to
TestFlight later with the paid developer account.

## Run it on your iPhone (MacBook, free Apple ID)

1. Install **Xcode** from the Mac App Store and open it once to finish installing.
2. Install **Node.js** (LTS) from nodejs.org.
3. Get the code: `git clone https://github.com/sebas2007/Cop-tracker.git`, then `cd Cop-tracker/app`.
4. `npm install`
5. `npx cap sync ios`
6. `npx cap open ios`. Xcode opens the project.
7. In Xcode, click **App** (the blue icon at the top left), go to **Signing & Capabilities**, and:
   - check **Automatically manage signing**
   - under **Team**, pick **Add an Account…**, sign in with your Apple ID, and choose "*Your Name* (Personal Team)"
   - if Xcode says the bundle ID is taken, change `com.sebas2007.liheat` to something unique, for example `com.sebas2007.liheat.dev`
8. Plug in your iPhone and pick it at the top of Xcode (next to "App").
9. On the iPhone, turn on **Settings → Privacy & Security → Developer Mode** (the phone restarts).
10. Press **▶ Run** in Xcode.
11. The first time, on the iPhone go to **Settings → General → VPN & Device Management**, tap your Apple ID and choose **Trust**, then open the app.

With a free Apple ID the app stops opening after **7 days**. Plug in and press ▶ again to renew it (about 30 seconds).

## Limits of the free 7-day version

- **No push notifications.** Web push doesn't exist inside an app, and native push needs the paid account. Keep the
  Home Screen web version installed for alerts until then. The app tells you this if you try to turn alerts on.
- No TestFlight, so friends can't install it.
- At most 3 apps at a time, and each expires after 7 days.

## Lock Screen flight card (Live Activity)

When you track a flight in Fly mode, Scout puts a card on the Lock Screen and in the Dynamic Island: both airports, the
phase of flight, altitude (and height above the ground when low), speed, distance to go and the landing time with a
countdown. The web app sends the numbers through the `ScoutFlight` plugin (`App/ScoutFlightPlugin.swift`), which is
already in the app target. The card itself is a widget extension, which Xcode has to add once (needs the paid account):

1. In Xcode, open `App.xcodeproj`, then choose File > New > Target, pick **Widget Extension** and press Next.
2. Name it `ScoutFlightWidget`, tick **Include Live Activity**, untick Include Configuration App Intent, press Finish,
   then press Activate if Xcode asks.
3. In the new `ScoutFlightWidget` folder in Xcode, delete the Swift files Xcode made (Move to Trash).
4. Drag `ios/App/ScoutFlightWidget/ScoutFlightLiveActivity.swift` from Finder into that folder, with only the
   ScoutFlightWidget target ticked.
5. Click `App/ScoutFlightAttributes.swift`, open the File inspector on the right, and under Target Membership tick
   **ScoutFlightWidget** as well as App.
6. Select the ScoutFlightWidget target, General tab, and set Minimum Deployments to iOS 16.2 and the same Team as the app.
7. Build and run on your iPhone, start tracking a flight, and lock the phone.

The card refreshes while Scout is on screen. Once the phone locks, iOS pauses the web page, so the numbers hold until you
open Scout again (the landing countdown keeps running on its own, and after 20 minutes it says "Open Scout to refresh").
Live updates with the screen off come with roadmap step 2 (native background location). On the website (not the app)
nothing changes.

## Roadmap (what to add, in order)

1. **Shell polish:** splash screen, status bar, safe areas, links to other sites open in Safari, an offline screen.
2. **Native location** (`@capacitor/geolocation` or a background-location plugin): real background tracking, so it
   can replace OwnTracks. Send updates to the same `push_presence` RPC the web app already uses.
3. **Local notifications** (`@capacitor/local-notifications`): trip reminders scheduled on the phone itself
   (they work on the free account).
4. **Haptics and keep-awake** while driving.
5. *Paid account only:* native push (APNs) through a new Supabase function, TestFlight for friends, home screen
   widgets (WidgetKit), and Live Activities (train and drive countdown on the lock screen).

## Rules

- Never put keys or passwords in the app or the repo. Secrets stay in Supabase Edge Function secrets and GitHub secrets.
- Keep the web app working on its own. The app adds features on top of it and never replaces it.
- `index.html` can tell it's inside the app from `window.Capacitor`, or from the `?app=ios` flag, which it saves as `IS_APP`.

## Handing it to Claude Duet

Paste this into Duet:

> Work on my Scout iPhone app in the GitHub repo sebas2007/Cop-tracker, folder `app/` (Capacitor 7, Swift Package
> Manager, iOS). Read `app/README.md` first and follow its Rules. The app is a native shell that loads the live site;
> keep GitHub Pages, the GitHub Actions jobs and Supabase exactly as they are. Do the Roadmap in order, starting with
> step 1, then step 2 (native background location feeding the existing `push_presence` RPC) and step 3 (local
> notifications for the Transit trip reminders). It must keep building and running on my iPhone with a free Apple ID
> (Personal Team, 7-day signing): no paid-only capabilities yet. Commit to a branch called `ios-app` and open a pull
> request for each step, with exact steps for me to run it in Xcode on my MacBook.
