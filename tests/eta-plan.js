// Plan-time ETA check on sample routes (OSRM-style steps). Run: node tests/eta-plan.js
const fs=require("fs");const html=fs.readFileSync(process.argv[2] || __dirname + "/../index.html","utf8");const blk=html.split("/* ETA-MODEL-START */")[1].split("/* ETA-MODEL-END */")[0];
eval(blk.replace(/^const /gm,"var ").replace(/^function (\w+)/gm,"global.$1 = function $1"));
function mk(legs){let start=0;const steps=legs.map(([type,mod,mi,mph,ints,hwy])=>{const dist=mi*1609.34,dur=dist/(mph/2.237);const s={type,mod,dist,dur,ints,hwy:!!hwy,start};start+=dist;return s;});return{steps,dist:start,dur:steps.reduce((a,s)=>a+s.dur,0)};}
const SAT=new Date("2026-12-12T14:00:00"),TUE=new Date("2026-12-15T10:30:00");
const T=[["Long Island local trip, 5.0 mi (like Dec 12)",[["depart","",.3,15,3],["turn","left",1.6,32,18],["turn","right",2.6,34,24],["turn","left",.4,25,4],["turn","right",.1,15,1],["arrive","",0,15,0]],1.35,180,"10.1 → 18 real"],
["Short campus drive, 1.2 mi",[["depart","",.2,15,2],["turn","right",.5,22,5],["turn","left",.4,22,4],["turn","right",.1,15,1],["arrive","",0,15,0]],2.0,0,"3 (after Dec 10) / 6–8 (before)"],
["Highway trip, 25 mi on the LIE",[["depart","",.4,15,4],["turn","right",1.0,32,10],["on ramp","slight right",.3,30,1,1],["merge","slight left",22,44,14,1],["off ramp","slight right",.3,30,1,1],["turn","left",1.5,32,14],["turn","right",.3,15,3],["arrive","",0,15,0]],1.1,300,""]];
for(const [n,l,f,d,note] of T){const r=mk(l);console.log(n,"| main:",(r.dur/60).toFixed(1),"| new no live Tue 10:30:",(etaParts(r,null,TUE).base/60).toFixed(1),"| new no live Sat 2pm:",(etaParts(r,null,SAT).base/60).toFixed(1),"| new with TomTom:",((etaParts(r,{free:r.dur*f},SAT).base+d)/60).toFixed(1),"| TomTom alone (pre Dec 10):",((r.dur*f+d)/60).toFixed(1),note);}
