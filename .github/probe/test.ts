const src = await Deno.readTextFile("supabase/functions/ny511/index.ts");
const cut = src.slice(0, src.indexOf("if (typeof Deno !== \"undefined\" && Deno.serve)")) + "\nexport { SRC, NOREC, kind };\n";
await Deno.writeTextFile("/tmp/ny.ts", cut);
const m = await import("file:///tmp/ny.ts");
const skip = new Set(["feu-g","waze-cifs","ny-api","Georgia","Wisconsin","Utah","Louisiana","Idaho","Alaska","Ohio","Washington"]);
for (const [n, , fn] of m.SRC) {
  if (skip.has(n)) continue;
  const t = performance.now();
  try {
    const ev = await fn(); const by: Record<string, number> = {}; for (const e of ev) by[e.type + (e.planned ? "/planned" : "")] = (by[e.type + (e.planned ? "/planned" : "")] ?? 0) + 1;
    const shown = ev.filter((e: any) => e.type !== "POLICE" && (!e.planned || /clos/i.test(e.desc))).length;
    const kc = ev.filter((e: any) => e.lat > 38.7 && e.lat < 39.5 && e.lon > -95.1 && e.lon < -94.2).length;
    console.log("EV", n, ev.length, "shown", shown, "kc", kc, Math.round(performance.now() - t) + "ms", JSON.stringify(by), JSON.stringify(ev.slice(0, 2)).slice(0, 500));
    const s = ev.find((e: any) => e.type === "ACCIDENT"); if (s) console.log("  crash:", JSON.stringify(s).slice(0, 300));
  } catch (e) { console.log("EV", n, "FAIL", String(e).slice(0, 200)); }
}
