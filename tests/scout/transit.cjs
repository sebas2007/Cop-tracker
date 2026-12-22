// Synthetic times and distances. No live feeds or personal locations.
const fs = require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict');
const src = fs.readFileSync(process.argv[2] || 'index.html','utf8');
function section(a,b) {
  const i=src.indexOf(a), j=src.indexOf(b,i);
  assert(i>=0 && j>i,a);
  return src.slice(i,j);
}
const noop=()=>{}, today='20261220', clock={d:today,m:480};
const ids=['L:Penn','L:Jamaica','L:NHP','L:Stewart','L:Floral'];
const pats=[], sp=ids.map(()=>[]), idx=new Map(ids.map((id,i)=>[id,i]));
function train(s,...times) {
  const r={n:'Line '+pats.length,id:pats.length,c:'#345678'};
  s.forEach((stop,i)=>sp[stop].push(pats.length,i));
  pats.push({s, k:'l',r,dates:[today,'20261221'],day:{},trips:times.map((t,i)=>({times:t,tid:'T'+r.id+i,m:3}))});
}
train([0,2],[490,540],[494,528]); // later express passes local
train([0,1],[492,505]);
train([1,3],[509,523]);
train([0,4],[500,539],[530,569],[10,38]);
const net={ids,idx,pats,sp,tf:ids.map(()=>[]),n:ids.length,xy:[[0,0],[5,0],[9,0],[11,0],[10.2,0]]};
let alerts, matrix;
const ctx=vm.createContext({
  PL:()=>({home:{lat:10,lon:0}}),document:{},console,AbortSignal, Date, C:{}, S:{}, setSrc:noop,FC:noop,modeUi:noop,md:()=> 'transit',
  trDim:noop,trPlanDraw:noop,trPlanLive:noop, trNet:async()=>net,trInNYC:()=>true,nyParts:()=>clock,
  meters:(a,b)=>Math.abs(a[0]-b[0])*2000,store:{get:()=>[],set:noop},
  trWalkMins:async (a,bs,rev)=>bs.map(b=>rev?({9:7,11:10,10.2:4})[b[0]]:2),
  trName:x=>x, osrmOnly:async()=>[],OSRM:'/route/',fetch:async()=>({json:async()=>({durations:[[300],[60],[90]]})}),
  esc:String,ic:noop,trPill:noop,trDark:()=>false,TT_APP:'test',frOn:()=>true,
  rpc:async(_,o)=>{alerts=o.p_alerts; return alerts.length;}
});
vm.runInContext([
  section('var TR = {','const TRF ='),section('const ymdAdd =','const SUBFEED'),
  section('function trDayTrips','/* ---------------- live times'),
  section('function trSaved','/* ride line on the map'),
  section('function trDayHint','const TRW ='),
  section('function trLater','async function trWalkMins'),
  section('function trPushSync','const trDone =')
].join('\n'),ctx);
async function test() {
  const T=ctx.TR;
  Object.assign(T,{from:{name:'Penn',lat:0,lon:0},to:{name:'Floral Park',lat:10,lon:0},acc:'walk',pref:'fast'});
  ids.forEach((id,i)=>T.sById[id]=[id,id,...net.xy[i]]);
  assert.match(ctx.trPlanPane(),/Compare trips/); assert.match(ctx.trPlanPane(),/Home/);
  await ctx.trPlan();
  assert(!T.plan.err,T.plan.err);
  const J=T.plan.opts;
  assert(J.length>=3);
  assert.equal(J[0].arr,533);
  assert.equal(J[0].slack,4);
  assert.equal(J[1].arr,535);
  assert.equal(J[1].dep,488);
  assert(!J.some(j=>j.pickup));
  assert.match(ctx.trPlanPane(),/Stewart/);
  assert.match(ctx.trPlanPane(),/NHP/);
  assert.match(ctx.trPlanPane(),/Directions/);
  assert.match(ctx.trPlanPane(),/data-ride-go="0">.*Go<\/button>/);
  assert.match(ctx.trPlanPane(),/By departure/);
  T.plan.details=true;
  const steps=ctx.trPlanPane();
  assert.match(steps,/stationRow/);
  assert.match(steps,/Live estimate/);
  assert.match(steps,/Jamaica/);
  assert.match(steps,/data-rail-map/);
  assert.match(steps,/data-rail-save/);
  assert.equal(J[0].legs.find(l=>l.k==="ride").times.join(','),'492,505');
  ctx.trLater(0);
  assert(T.plan.opts[0].legs.find(l=>l.k==="ride").dep>492);
  Object.assign(ctx,{$:()=>null,setPane:noop,setOpen:noop,trWake:noop,trGoTick:noop,trPushSync:noop,toast:noop,trRideShape:()=>[[1,2],[3,4]]});

  vm.runInContext(section('const trEpoch =','function trStop()')+section('function trPending','function trNearby')+section('function trActiveContent','function trPane(p)'),ctx);
  ctx.trStart(J[0]);
  const snapshot=JSON.parse(JSON.stringify(T.go));
  ctx.trInvalidate();
  assert.equal(T.plan,null);
  assert.equal(T.go.snapshot.B.name,'Floral Park');
  assert.match(ctx.trActiveContent(snapshot),/All steps/);
  assert.match(ctx.trActiveContent(snapshot),/Next departure/);
  assert.equal(snapshot.snapshot.opts[0].legs.find(l=>l.k==="ride").path.length,2);
  T.go=null;
  vm.runInContext(section('function trPushSync','const trDone ='),ctx);
  T.pref='few'; await ctx.trPlan(); assert.equal(T.plan.opts[0].rides,1);
  T.pref='walk'; await ctx.trPlan(); assert.equal(T.plan.opts[0].walkMin,4);
  T.when='arr'; T.whenT='08:54'; await ctx.trPlan();
  assert(T.plan.opts.length && T.plan.opts.every(j=>j.arr<=534));
  T.pickup=true; T.when='now'; T.pref='fast'; await ctx.trPlan();
  assert(T.plan.opts.some(j=>j.pickup)); assert(T.plan.opts.some(j=>!j.pickup));
  clock.m=1430; T.pickup=false; T.when='arr'; T.whenT='00:45'; await ctx.trPlan();
  assert.equal(T.plan.opts[0].arr,1482); assert.match(ctx.trPlanPane(),/Tomorrow/);
  assert.equal(ctx.trRelative('20261221'),-10);
  assert.equal(ctx.trCost({riders:'2',fare:'9.75',extras:'3',drive:'40'}).transit,2250);
  assert.equal(ctx.trCost({riders:'1',fare:'',extras:'0',drive:'22'}),null);
  assert.equal(ctx.trPrediction({dep:[{st:'A',trip:'wrong',delay:0}]},'A','other',today,1430),undefined);
  const now=Date.now(), m=60000;
  T.go={delay:5,leave:now+20*m,board:now+30*m,arr:now+70*m,done:{},lirr:true,mode:'l',
    legs:[{k:'ride',dep:now+30*m,arr:now+42*m},{k:'ride',dep:now+55*m,arr:now+70*m}]};
  ctx.trPushSync(); await T.pushQueue;
  assert.equal(alerts.find(a=>a.k==='go').at,T.go.leave);
  assert(!alerts.some(a=>a.k==='off0'||a.k==='stop'));
  assert.equal(ctx.trPending(T.go,now+48*m).i,0);
  T.go.boarded={0:true};ctx.trPushSync();await T.pushQueue;
  assert(!alerts.some(a=>a.k==='stop'));
  assert.equal(ctx.trPending(T.go,now+48*m).i,1);
  T.go.boarded[1]=true;ctx.trPushSync();await T.pushQueue;
  assert.equal(alerts.find(a=>a.k==='off0').at,now+45*m);
  assert.equal(alerts.find(a=>a.k==='stop').at,T.go.arr-3*m);
  assert(alerts.some(a=>a.k==='tix'));
  const old=ctx.trPlan(); ctx.trInvalidate(); await old; assert.equal(T.plan,null);
  vm.runInContext(section('async function trWalkMins','async function trWalk('),ctx);
  ctx.fetch=async url=>{matrix=JSON.parse(decodeURIComponent(url.split('?json=')[1]));return {json:async()=>({sources_to_targets:[[{time:180}],[{time:120}]]})}};
  assert.equal((await ctx.trWalkMins([10,0],[[9,0],[11,0]],true)).join(','),'3,2');
  assert.equal(matrix.targets[0].lat,10);
  console.log('PASS Transit planner, Penn alternatives, overtaking, walking, pickup, deadlines, overnight, budget, reminders and cancellation');
}
test().catch(e=>{console.error(e);process.exitCode=1});

// Kew Gardens lies between two simplified vertices. A nearest-vertex test missed it.
{
  const C=[[-73.82154,40.70126],[-73.83739,40.71551]];
  const coords={K:[40.70965,-73.83089],J:[40.69961,-73.80853],Z:[42,-73]};
  const line=[[-73.80822,40.69976],[-73.81415,40.69842],[-73.8163,40.69848],[-73.81829,40.69912],[-73.82002,40.70009],...C];
  const rail={lines:{features:[{properties:{k:"l",n:"Babylon Branch"},geometry:{type:"LineString",coordinates:line}}]}};
  let dock,active;
  const c=vm.createContext({TR:rail,trNYC:()=>true,trLL:id=>coords[id],trDock:i=>dock=i,
    trPlanDraw:x=>active=x,$:()=>null,document:{createElement:()=>({}),body:{appendChild:noop}}});
  vm.runInContext(section("function trProjectStop","function trDayHint"),c);
  const shape=stops=>c.trRideShape({mode:"l",r:{n:"Babylon"},from:stops[0],stops});
  const path=shape(["K","J"]);
  assert(path.length>4); assert(Math.abs(path[0][0]+73.83089)<.0001);
  assert.deepEqual(shape(["J","K"]).reverse(),path);
  assert.equal(shape(["K","Z","J"]).length,0);
  rail.sel=1; rail.plan={opts:[{},{}]}; c.trFold(); assert.equal(dock,1); assert.equal(active,false);
  rail.go={snapshot:{opts:[{}]}}; c.trFold(); assert.equal(active,true);
  rail.preview=true; c.trFold(); assert.equal(active,false);
  console.log("PASS station projection, reverse shape, mismatch rejection, preview and active trip collapse");
}
{
  const c=vm.createContext({Date,nyParts:t=>({d:"20261220",m:Math.round(t/60000)}),store:{set:noop},trPushSync:noop,document:{hidden:true}});
  vm.runInContext(section('function trRelative','const TR_PREFS'),c);
  const leg=(tid,dep,arr)=>({tid,k:"ride",serviceDay:"20261220",from:"A",to:"B",stops:["A","B"],times:[dep,arr],dep,arr,r:{n:tid}});
  const first=leg('one',480,500),second=leg('two',510,530),j={legs:[first,{k:'walk',m:5},second]};
  const live={dep:[{trip:"one",day:"20261220",st:"B",t:508*60,delay:null},{trip:"two",day:"20261220",st:"A",t:512*60,delay:120}]};
  for(const l of [first,second])c.trRefreshLeg(l,live,"20261220");
  assert.equal(first.predictions[1],508);assert.equal(second.live,2);
  assert.equal(c.trRisk(j).margin,-1);
  const G={legs:[{k:"ride"},{k:"walk"},{k:"ride"}],snapshot:{opts:[j]}};
  c.trUpdateJourney(G);assert.equal(G.legs[2].depOffset,120000);
  assert.equal(c.trChange({changes:[{kind:"cancelled",trip:"two",day:"20261221"}]},second),"");
  c.trRefreshLeg(second,{changes:[{kind:"skipped",trip:"two",st:"B"}]},"20261220");
  assert.equal(c.trRisk(j).block,true);
  assert.equal(c.trRisk(j,Date.now()+100000),null);
  assert.equal(c.trPrediction(live,'A','two','20261220',510,'20261221'),undefined);
  console.log("PASS absolute predictions, service day, transfer slack, skipped destination, stale expiry");
}
