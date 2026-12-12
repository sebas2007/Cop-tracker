/* LI Heat app bridge: runs inside the iPhone app only, before the page's own scripts (AppViewController.swift).
   The web version never loads this file. It adds app features on top of the live site and never changes how the
   site works in Safari or from the Home Screen. Keep it small, and wrap everything in try/catch: a mistake here
   must never break the site. */
(function () {
  "use strict";
  if (window.LIHEAT_NATIVE) return;                       // already set up for this page
  var cap = window.Capacitor, P = (cap && cap.Plugins) || {};
  window.LIHEAT_NATIVE = { v: 1 };                        // the page can check this to know the native extras are here

  /* ---- step 1: no signal ----
     Tell the app whether the phone is online as this page starts. With no signal the app shows its own
     "No connection" screen instead of an old saved copy of the site (which would have no data). */
  try {
    if (location.protocol === "https:" && window.webkit && webkit.messageHandlers && webkit.messageHandlers.liheatPage)
      webkit.messageHandlers.liheatPage.postMessage({ online: navigator.onLine !== false });
  } catch (e) {}

  /* ---- step 1: splash screen ----
     The splash (dark background + icon) stays up until the page has been read, so you never see a blank white
     screen while the site loads. capacitor.config.json also hides it on its own after a few seconds, just in case. */
  function hideSplash() { try { P.SplashScreen && P.SplashScreen.hide({ fadeOutDuration: 250 }); } catch (e) {} }
  if (document.readyState !== "loading") setTimeout(hideSplash, 150);
  else document.addEventListener("DOMContentLoaded", function () { setTimeout(hideSplash, 150); });
})();
