# LI Heat

A live map of Waze police reports, traffic jams, and predicted police hotspots on Long Island.
GitHub Actions fetches Waze every 5 minutes, saves every police report to `data/history.json`, and deploys the map to GitHub Pages.

## Setup (about 10 minutes)

1. **Make a repo.** On GitHub, create a new repository (e.g. `li-heat`). Public is free. Private needs GitHub Pro, which is free with the GitHub Student Developer Pack. Either way, the Pages site itself is public to anyone with the link.
2. **Upload the files.** Upload everything in this folder, keeping the structure: `index.html`, `README.md`, `scripts/fetch.py`, `.github/workflows/fetch.yml`. (The `.github` folder is hidden on Mac. Press Cmd+Shift+. in Finder to see it.)
3. **Turn on Pages.** Go to repo → Settings → Pages → Source and choose **GitHub Actions**.
4. **Allow the bot to save data.** Go to Settings → Actions → General → Workflow permissions and choose **Read and write permissions**, then Save.
5. **Run it once.** Go to Actions → "Fetch Waze data + deploy map" → **Run workflow**. After it goes green (about 1 minute), your map is at `https://<your-username>.github.io/li-heat/`.
6. **Add it to your home screen.** Open the link in Safari → Share → Add to Home Screen. It opens full-screen like an app.

After that it runs on its own every 5 minutes.

## Using the map

- **🚨 Cops:** live Waze police reports. Flashing = reported in the last 45 min.
- **🔥 Hotspots:** heatmap of every report logged. It's empty at first and fills in over a few weeks.
- **🚗 Traffic:** live jams colored yellow → red by how slow they are.
- **Prediction time + day:** filters hotspots to a time slot. **NOW** jumps to the current hour and weekday/weekend.
- **Top Spots:** the most common police spots for that time. Tap one to fly there.
- **◎:** shows your location with a 5-mile ring. The stars count reports within 5 miles of you (or in view if location is off).

If you open `index.html` directly from your computer, it shows **demo data** so you can see the layout.

## Notes

- This uses the unofficial endpoint behind the Waze Live Map. Waze can change or block it at any time, and scraping it is against their terms. If the status pill says **FEED STALE**, check the Actions tab for errors.
- GitHub's 5-minute schedule often runs late. Use the ESP32 for alerts while driving, and this map for planning and history.
- The bot commits data every run. That's fine for months, but the repo will grow over time. History older than 120 days is pruned automatically.
