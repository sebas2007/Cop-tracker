const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const src=fs.readFileSync(process.argv[2]||"index.html","utf8");
function part(a,b){let i=src.indexOf(a),j=src.indexOf(b,i);assert(i>=0&&j>i,a);return src.slice(i,j)}
const names=["A","B","C","D"], pats=[], sp=names.map(()=>[]);
function pattern(n,s,times){
 const i=pats.length;
 pats.push({r:{n},k:"s",s:Int32Array.from(s),day:{today:[{times}]}});
 s.forEach((id,x)=>sp[id].push(i,x));
}
pattern("B",[0,1,2],[120,125,130]);pattern("D",[0,2],[126,132]);
pattern("Q",[2,1,0],[121,122,123]);pattern("X",[0,3],[121,130]);
const TR={net:{idx:new Map(names.map((x,i)=>[x,i])),sp,pats},sById:{}};
const ctx=vm.createContext({TR,trRelative:()=>110,trName:String,fmtM:String,esc:String,Date});
vm.runInContext(part("function trDayTrips","/* RAPTOR")+part("function trDirect","async function trServiceList")+part("function trPending","async function trReplacement"),ctx);
const l={k:"ride",mode:"s",r:{n:"B"},from:"A",to:"C",dep:120,arr:130};
const render=(leg,more=[])=>ctx.trChoiceInfo({legs:[leg,...more]},"today",0);
assert.match(render(l),/Take B or D/);
assert.match(render(l),/D · 126/);
assert.doesNotMatch(render(l),/Q ·|X ·/);
assert.doesNotMatch(render({...l,to:"B"}),/or D/);
assert.doesNotMatch(render(l,[{k:"ride",dep:131}]),/or D/);
const G={legs:[{k:"ride",dep:10,arr:20},{k:"ride",dep:25,arr:40}]};
assert.equal(ctx.trPending(G,35).i,0);
G.boarded={0:true};assert.equal(ctx.trPending(G,15),null);assert.equal(ctx.trPending(G,35).i,1);
const view={};Object.assign(ctx,{document:{},$:k=>k==="#shome"?view:null,md:()=>"drive",PL:()=>({}),S:{},car:()=>null,store:{get:()=>null}});
vm.runInContext(src.match(/var MODES = .*?;/)[0]+part("const SH_MODE =",'$("#sbar").onclick'),ctx);
for(const k of Object.keys(ctx.MODES)){
 ctx.md=()=>k;ctx.shomeDraw();
 assert.match(view.innerHTML,/data-sh="activity"/);
 assert.match(view.innerHTML,/data-sh="friends"/);
 assert.equal((view.innerHTML.match(/aria-pressed="true"/g)||[]).length,1);
}
console.log("PASS all mode home actions, B and D, skipped station, reverse direction, transfer and boarding");
vm.runInContext(part("function trLocalChoices","async function trPlan("),ctx);
const busnet={ids:["80","79","77","49"],sp:[[0,0,1,0,2,0,3,0]],pats:["M4","BxM4","restricted","M3"].map((n,i)=>({bus:true,k:"s",r:{n},s:[0,1,2,3],noBoard:i===1?[0]:[],noExit:i===2?[3]:[],day:{today:[{times:[951,952,953,980+i]}]}}))};
const choices=ctx.trLocalChoices(busnet,"today",[{s:0,m:2}],new Map([[3,2]]),945,1200,[6,2]);
assert.equal(choices.map(j=>j.legs[0].r.n).join(),"M4,M3");
assert.equal(choices[0].legs[0].stops.join(),"80,79,77,49");
assert.equal(choices[0].arr,982);
assert.ok(ctx.trRank(choices[0],choices[1],"fast",false)<0);
console.log("PASS local alternatives, intermediate stops, boarding and exit restrictions, arrival order");
let tap;
view.addEventListener=(_,fn)=>tap=fn;
vm.runInContext(part('$("#shome").addEventListener("click"', 'const SM_ITEMS ='),ctx);
for(const [mode,main,shortcut] of [["transit","Plan a trip","Departures"],["fly","Plan a flight","Airport weather"]]){
 ctx.md=()=>mode;ctx.shomeDraw();
 for(const [key,label,pane] of [["go",main,"m2"],["m1",shortcut,"m1"]]){
  assert.ok(view.innerHTML.split('data-sh="'+key+'">')[1].split("</button>")[0].endsWith(label));
  const events=[];
  ctx.setPane=x=>events.push(x);ctx.setOpen=x=>events.push(x);
  tap({target:{closest:q=>q==="[data-sh]"?{dataset:{sh:key}}:null}});
  assert.deepEqual(events,[pane,true]);
 }
}
console.log("PASS Transit and Fly home labels and clicks");
vm.runInContext(part("function trSelectRoute","function trFold"),ctx);
const original={line:"M1"},alternate={line:"M4"};
TR.go={snapshot:{opts:[original]}};
TR.plan={opts:[original,alternate],details:true};
TR.sel=0;TR.followTrain=true;
ctx.trSelectRoute(1);
assert.equal(ctx.trCurrentRide(),alternate);
assert.equal(TR.plan.details,false);
assert.equal(TR.followTrain,false);
assert.equal(TR.go.snapshot.opts[0],original);
TR.preview=false;
assert.equal(ctx.trCurrentRide(),original);
console.log("PASS selecting M4 while preserving the original active trip until Go");
