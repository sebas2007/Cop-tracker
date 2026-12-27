const assert=require("node:assert/strict"),vm=require("node:vm"),s=require("node:fs").readFileSync("index.html","utf8");
const D="20261226",now=Math.floor(Date.now()/1000),id="L:241",tid="GO203_26_8958";
const ctx=vm.createContext({nyParts:(t=now*1000)=>({d:D,m:1300+Math.round((t/1000-now)/60)}),ymdAdd:(_,x)=>String(+D+x),trGet:async()=>({stops:[id],routes:[],dates:[],pats:[]})});
function part(a,b){return s.slice(s.indexOf(a),s.indexOf(b,s.indexOf(a)))}
vm.runInContext(part("function trRelative","const TR_PREFS")+part("async function trLirrBoard","async function trSubBoard"),ctx);
const l={from:id,to:"L:102",tid,serviceDay:D,dep:1284,arr:1305,stops:[id,"L:102"],times:[1284,1305]};
const a={st:id,f:"lirr",day:D,at:now,trip:tid,departure:now-960,t:now-960,delay:0},b={...a,st:l.to,t:now+300,arrival:now+300,departure:null};
function match(...dep){ctx.trRefreshLeg(l,{dep},D);return l.live}
assert.equal(match(a,b),0);
for(const bad of [{f:"mnr"},{day:""},{day:"20261225"},{at:now-100},{departure:null},{trip:"other"}])assert.equal(match({...a,...bad},b),undefined);
assert.equal(match({...a,trip:"8958"}),undefined);
assert.equal(match({...a,trip:"8958"},{...b,trip:"8958"}),0);
ctx.trRefreshLeg(l,{changes:[{...a,kind:"cancelled"}],dep:[a]},D);assert.equal(l.issue,"Cancelled");assert.equal(l.live,undefined);
(async()=>{
const added={...a,trip:"extra",departure:now+300,t:now+300,to:"102"};
ctx.trLive=async()=>({dep:[added,added,{...added,trip:"old",at:now-200},b]});
const rows=await ctx.trLirrBoard(id);assert.equal(rows.length,1);assert.equal(rows[0].lm,1305);
assert.ok(rows[0].liveOnly);
console.log("PASS 9:40 to 9:45 live-only departure, LIRR revision, stale, cross-feed, arrival-only and cancellation");
})().catch(e=>{console.error(e);process.exitCode=1});
