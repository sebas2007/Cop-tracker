# Scout for CarPlay (first version)

Apple approved Scout as a **CarPlay navigation app** (entitlement `com.apple.developer.carplay-maps`, App ID
`com.sebas2007.liheat`). Apple's rule for that kind of app: the car screen may only ever show a **map**. Buttons, lists,
the turn card and alerts are drawn by CarPlay from templates. Nothing in this folder changes the website.

**None of this has been built yet.** It was written without a Mac, so expect a few Xcode errors on the first build.
Send them over and they get fixed.

## What it does

- **Map**: Apple map, dark, following the car (tilted and pointing the way you drive while navigating), police
  reports and speed cameras from Scout drawn on it. Buttons for move map, zoom in, zoom out, recenter / overview.
- **Places**: Home, Work, favorites and recent places from Scout, plus Nearby Gas, Food, Coffee, Parking, EV charging.
- **Search**: type or dictate a place (Apple Maps search near you, your saved places first).
- **Route choices**: up to 3 routes with time, distance and how many police reports are on each, then **Go**.
- **Turn by turn**: turn card with arrow, lane arrows when they matter, distance and time left, spoken directions.
  Off the route for 6 seconds → new route. **Add as next stop** / **Go here instead** while driving.
- **Trips started on the iPhone** show up on the car screen by themselves and follow the phone's route. End, Add stop
  and Go here instead are sent back to the page (`window.scoutNativeCommand`, already in `index.html`).
- **Police / camera alerts** ahead of you, once each. Friends' reports get **Still there** / **Gone** buttons.
- **Report** button: one tap plus confirm reports police at your spot, with your Scout account.
- **Dashboard** (CarPlay split screen): small map plus Home and Work buttons that start the trip.
- Voice stays quiet when the Scout page on the phone is open and already speaking, so you never hear both.

## Files

| File | What it is |
|---|---|
| `CarPlaySceneDelegate.swift` | The car screen: buttons, lists, route choices, guidance, alerts, report |
| `CarPlayMapViewController.swift` | The map |
| `CarPlayDashboardSceneDelegate.swift` | Dashboard map and Home/Work buttons |
| `PhoneSceneDelegate.swift` | The iPhone screen as a "scene" (CarPlay needs scenes) |
| `ScoutCarPlayStore.swift` | Data from the page, commands back to it, report/vote |
| `ScoutCarPlayModels.swift` | Places, police, cameras, routes, distance wording |
| `ScoutNavigator.swift` | Where you are on the route, next turn, what to say |
| `ScoutRouter.swift` | Routes for trips started in the car (OSRM like the page, Apple Maps backup) |
| `ScoutLocation.swift`, `ScoutVoice.swift`, `ManeuverArt.swift` | GPS, speech, arrow pictures |

## Setup in Xcode (short version)

1. Pull this branch, then drag the `CarPlay` folder into the **App** group in Xcode, ticking **Copy items if needed: off**
   and **Add to targets: App**.
2. **Signing & Capabilities** → make sure there's an entitlements file, and add the key
   `com.apple.developer.carplay-maps` = `YES` (Boolean) to it.
3. Xcode → Settings → Accounts → your team → **Download Manual Profiles** (so the new profile with CarPlay is used).
4. Add the scene settings below to `Info.plist`.
5. Add the one-line hook below to your `LiHeatNative` plugin.
6. Run on an iPhone simulator, then **I/O → External Displays → CarPlay**.

### Info.plist

```xml
<key>UIApplicationSceneManifest</key>
<dict>
    <key>UIApplicationSupportsMultipleScenes</key>
    <true/>
    <key>CPSupportsDashboardNavigationScene</key>
    <true/>
    <key>UISceneConfigurations</key>
    <dict>
        <key>UIWindowSceneSessionRoleApplication</key>
        <array>
            <dict>
                <key>UISceneConfigurationName</key>
                <string>Phone</string>
                <key>UISceneDelegateClassName</key>
                <string>$(PRODUCT_MODULE_NAME).PhoneSceneDelegate</string>
                <key>UISceneStoryboardFile</key>
                <string>Main</string>
            </dict>
        </array>
        <key>CPTemplateApplicationSceneSessionRoleApplication</key>
        <array>
            <dict>
                <key>UISceneConfigurationName</key>
                <string>CarPlay</string>
                <key>UISceneClassName</key>
                <string>CPTemplateApplicationScene</string>
                <key>UISceneDelegateClassName</key>
                <string>$(PRODUCT_MODULE_NAME).CarPlaySceneDelegate</string>
            </dict>
        </array>
        <key>CPTemplateApplicationDashboardSceneSessionRoleApplication</key>
        <array>
            <dict>
                <key>UISceneConfigurationName</key>
                <string>CarPlayDashboard</string>
                <key>UISceneClassName</key>
                <string>CPTemplateApplicationDashboardScene</string>
                <key>UISceneDelegateClassName</key>
                <string>$(PRODUCT_MODULE_NAME).CarPlayDashboardSceneDelegate</string>
            </dict>
        </array>
    </dict>
</dict>
```

For guidance to keep going with the phone locked, `UIBackgroundModes` should include `location` and `audio`
(`ScoutLocation` only turns on background updates when `location` is listed).

### Hook in LiHeatNative

Inside your plugin's `scoutSync` method (the one the page calls every 4 seconds), add:

```swift
ScoutCarPlayStore.shared.ingest(json: call.getString("json"))
```

## Things to know

- **The iPhone app switches to scenes.** Adding the Info.plist block above makes iOS start the phone screen through
  `PhoneSceneDelegate` instead of the AppDelegate's window. Links into the app are forwarded to Capacitor. If the phone
  app shows a black screen after this change, the storyboard name or class name in the plist is the first thing to check.
- **Sign-in**: report and vote use the page's own login. The app never renews it (that would sign the page out and make
  a new account). If the login is old, the car says to open Scout on the iPhone.
- **Trips started in the car** are guided by the app alone; the phone page doesn't start navigating too.
- **Not done yet**: speed-limit sign (Apple may treat it as instrumentation, left out on purpose), Siri / "Hey Siri,
  navigate home", instrument-cluster screen, ScoutCore's own routing (this uses OSRM directly).
- **Untested**: all of it, including how the speech mixes with the page's own audio.
