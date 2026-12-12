# LI Heat iPhone app (private)

A native iPhone app around the live LI Heat site. **Nothing moves**: GitHub Pages, the data branch, the GitHub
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

**After pulling new app code** (a new branch or a merged pull request): in `Cop-tracker/app` run `git pull`, `npm install`
and `npx cap sync ios`, then press ▶ in Xcode again. Changes to the website itself (index.html) need none of this.

## How the app is put together

- `capacitor.config.json`: which site the app opens, which sites may load inside it, the splash screen and the
  offline page. `npx cap sync ios` copies it into the Xcode project.
- `www/offline.html`: shown when the live site can't load, and whenever the app opens with no signal (so you never see an old
  saved copy of the site with no data). It reopens the site by itself once you're online.
- `ios/App/App/CarPlaySceneDelegate.swift`: a simple CarPlay test screen (drive, speed, sharing). It shows only in Xcode's
  CarPlay simulator: `CarPlaySimulator.entitlements` is used for simulator builds only, because a free Apple ID can't sign
  the CarPlay permission and a real car needs Apple's approval for it (paid account).
- `ios/App/App/SceneDelegate.swift`: makes the app's window (iOS scene life cycle, which the newest iOS SDK requires)
  and passes links that open the app on to Capacitor.
- `ios/App/App/AppViewController.swift`: the screen that shows the site (Capacitor's web view). It runs
  `liheat-bridge.js` in the page before the site's own code.
- `ios/App/App/liheat-bridge.js`: the app-only extras, bundled in the app. The web version never loads it, so the site
  keeps working on its own in Safari and from the Home Screen.
- `ios/App/App/LocationTracker.swift`: background location (step 2). While the app is open the page does everything as
  before and gets its GPS from here. When the screen goes off, this keeps sending your drive to friends with the same
  `push_presence` call, and `driving: false` after 5 minutes stopped. With "Always" location it also notices new drives
  with the app closed, like OwnTracks. It only sends when the page has been quiet for 10 seconds, so the two never overlap.
- `ios/App/App/SessionStore.swift`: the Supabase login, shared with the page and kept in the iPhone's Keychain. The app is
  the only one that renews it (a refresh token works once). The project address and public key are read from the page's
  own requests, so nothing is built into the app.
- Transit trip reminders (step 3): when you start a trip, `liheat-bridge.js` also schedules its reminders ("10 minutes
  left", "Time to go", ticket, "Your stop is next") as notifications on the phone with `@capacitor/local-notifications`,
  so they come with the phone locked, even with no signal. Tapping one opens the trip.
- `ios/App/App/LiHeatNativePlugin.swift`: how `liheat-bridge.js` talks to the two files above (`Capacitor.Plugins.LiHeatNative`).
- Links to other sites (Apple Maps, TrainTime, the App Store, phone numbers) open outside the app, in Safari or in their
  own app. Capacitor does this for any site that isn't in `allowNavigation`.

## Limits of the free 7-day version

- **No push notifications** (cop alerts from friends). Web push doesn't exist inside an app, and native push needs the
  paid account. Keep the Home Screen web version installed for those alerts until then. The app tells you this if you
  try to turn alerts on. Trip reminders are different: the phone schedules them itself, so they work in the app.
- No TestFlight, so friends can't install it.
- Background location works on the free account. If iOS closes the app completely (or you swipe it away), it can't
  share a drive until you open it again, or until you move far enough for iOS to wake it (needs "Always" location).
- At most 3 apps at a time, and each expires after 7 days.

## Roadmap (what to add, in order)

1. ✅ **Shell polish:** splash screen, status bar, safe areas, links to other sites open in Safari, an offline screen.
2. ✅ **Native location:** real background tracking, so it can replace OwnTracks. Sends updates to the same
   `push_presence` RPC the web app already uses. Keep OwnTracks installed until a few drives look right with the app.
3. ✅ **Local notifications** (`@capacitor/local-notifications`): trip reminders scheduled on the phone itself
   (they work on the free account).
4. **Haptics and keep-awake** while driving.
5. *Paid account only:* CarPlay in a real car (ask Apple for the CarPlay driving task or navigation permission; a test screen
   already runs in the simulator), native push (APNs) through a new Supabase function, TestFlight for friends, home screen
   widgets (WidgetKit), and Live Activities (train and drive countdown on the lock screen).

## Rules

- Never put keys or passwords in the app or the repo. Secrets stay in Supabase Edge Function secrets and GitHub secrets.
- Keep the web app working on its own. The app adds features on top of it and never replaces it.
- `index.html` can tell it's inside the app from `window.Capacitor`, or from the `?app=ios` flag, which it saves as `IS_APP`.

## Handing it to Claude Duet

Paste this into Duet:

> Work on my LI Heat iPhone app in the GitHub repo sebas2007/Cop-tracker, folder `app/` (Capacitor 7, Swift Package
> Manager, iOS). Read `app/README.md` first and follow its Rules. The app is a native shell that loads the live site;
> keep GitHub Pages, the GitHub Actions jobs and Supabase exactly as they are. Do the Roadmap in order, starting with
> step 1, then step 2 (native background location feeding the existing `push_presence` RPC) and step 3 (local
> notifications for the Transit trip reminders). It must keep building and running on my iPhone with a free Apple ID
> (Personal Team, 7-day signing): no paid-only capabilities yet. Commit to a branch called `ios-app` and open a pull
> request for each step, with exact steps for me to run it in Xcode on my MacBook.
