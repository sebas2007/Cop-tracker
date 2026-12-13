// Replays a Dec 12-like drive (estimate 10 min, real 18, route rebuilt halfway) with the old and new time-left math. Run: node tests/eta-drive.js
const fs = require("fs");
const html = fs.readFileSync(process.argv[2] || __dirname + "/../index.html", "utf8");
const blk = html.split("/* ETA-MODEL-START */")[1].split("/* ETA-MODEL-END */")[0];
eval(blk.replace(/^const /gm, "var ").replace(/^function (\w+)/gm, "global.$1 = function $1"));
function mk(legs) { let start = 0; const steps = legs.map(([type, mod, mi, mph, ints, hwy]) => { const dist = mi * 1609.34, dur = dist / (mph / 2.237); const s = { type, mod, dist, dur, ints, hwy: !!hwy, start }; start += dist; return s; });
  return { steps, dist: start, dur: steps.reduce((a, s) => a + s.dur, 0) }; }
const SAT = new Date("2026-12-12T14:00:00");
function score(r, jam, tt, ttFree) {  // mirrors scoreRoute's ETA lines
  r.traffic = tt != null ? tt : jam; const T = etaParts(r, ttFree != null ? { free: ttFree } : null, SAT); r.tm = T.m; r.base = T.base; r.eta = r.base + r.traffic; return r; }
const legs = [["depart", "", .3, 15, 3], ["turn", "left", 1.6, 32, 18], ["turn", "right", 2.6, 34, 24], ["turn", "left", .4, 25, 4], ["turn", "right", .1, 15, 1], ["arrive", "", 0, 15, 0]];
const A = mk(legs);
// planned: TomTom said little congestion (its delay measure), free time 1.3x OSRM
const OLD = { r: { ...A, eta: A.dur + 30 } };            // main: OSRM + TomTom's congestion delay (30 s)
const NEW = { r: score(mk(legs), 0, 30, A.dur * 1.3) };
const TOTAL = 18 * 60;                                     // the real drive took 18 min
// real progress: uniform slowness, with 4 red lights (45 s stopped each) on the arterials
const stops = [210, 330, 520, 760];
function realPos(t) { let moving = t; for (const s of stops) if (t > s) moving -= Math.min(45, t - s);
  const movingTotal = TOTAL - 45 * stops.length; return Math.min(A.dist, A.dist * moving / movingTotal); }
const stopped = t => stops.some(s => t > s && t <= s + 45);
// halfway (t=540 s) the app rebuilds the route from where you are: same roads, but a TomTom incident jam of 15 min sits on it
const REROUTE = 540;
let N = { pace: {}, etaE: {} }, oldNav = { r: OLD.r, off: 0 }, newNav = { r: NEW.r, off: 0 };
const rows = [];
for (let t = 0; t <= TOTAL; t += 5) {
  const pos = realPos(t);
  if (t === REROUTE) {
    const remLegs = [["depart", "", (A.dist - pos) / 1609.34 - 0.5, 34, 12], ["turn", "left", .4, 25, 4], ["turn", "right", .1, 15, 1], ["arrive", "", 0, 15, 0]];
    const o = mk(remLegs); o.eta = o.dur + 900; oldNav = { r: o, off: pos };           // main: no TomTom check on reroute, incident jam counted in full
    const n = score(mk(remLegs), 900, null, null); newNav = { r: n, off: pos, pendingTT: t + 4 };   // new: same at first, TomTom check comes back in ~4 s
  }
  if (newNav.pendingTT && t >= newNav.pendingTT) { score(newNav.r, 900, 150, newNav.r.dur * 1.3); newNav.pendingTT = null; }
  const oT = pos - oldNav.off, nT = pos - newNav.off;
  const oldLeft = oldNav.r.eta * ((oldNav.r.dist - oT) / oldNav.r.dist);
  let left = remLeft(newNav.r, nT); const now = t * 1000, P = N.pace;
  if (P.lastT != null) paceUpdate(P, (now - P.lastT) / 1000, P.r === newNav.r && P.lastLeft != null ? P.lastLeft - left : 0, stopped(t) ? 0 : 8);
  P.lastT = now; P.lastLeft = left; P.r = newNav.r; left = paceFix(P, left); left = Math.max(0, (etaSmooth(N.etaE, now + left * 1000, now) - now) / 1000);
  if (t % 60 === 0) rows.push([t / 60, oldLeft / 60, left / 60, (TOTAL - t) / 60]);
}
console.log("min into drive | main: time left | new: time left | really left");
for (const [m, o, n, real] of rows) console.log(`${m} | ${o.toFixed(1)} | ${n.toFixed(1)} | ${real.toFixed(1)}`);
