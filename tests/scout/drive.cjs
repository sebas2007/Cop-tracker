const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const html=fs.readFileSync(process.argv[2],'utf8');
function part(a,b){const i=html.indexOf(a),j=html.indexOf(b,i);assert(i>=0&&j>i,a);return html.slice(i,j)}
const now=Date.now(),S={drive:true,driveT0:now-240000,me:[40.71,-73.71],speed:0,acc:4,fixT:now,stopSince:now-7000};
let parked=null;
const N={dest:{},nav:null,tt:{n:0}},env={S,N,C:{},Date,store:{get:()=>parked,set(){}},segDist:()=>[2],bearing:()=>0,
 NavBridge:{native:false},ttOK:()=>true,RL:{},dmRoute(){},meters:()=>0,tripPts:()=>[[40.72,-73.71]],ttJamSegs:()=>[]};
vm.createContext(env);
vm.runInContext(part("function scoutJamValid","let NYC_CAMS")+part("const scoutDOT=","function scoutCheckSegment")+part("function routeLanes(","function laneSymbol")+part("function routeSecondsLeft","function parseOSRM")+part("async function ttJamRefresh","async function ttTraffic"),env);
assert(env.scoutCanPark(now)); parked={t:now};assert(!env.scoutCanPark(now));parked=null;
S.speed=12;assert(!env.scoutCanPark(now));S.speed=0;assert(!env.scoutCanPark(now+15000));
assert.equal(env.scoutSaveMinutes(1920,1380),9);assert.equal(env.scoutSaveMinutes(1920,1800),0);
assert.equal(env.scoutSaveMinutes(1200,1200),0);
const r={steps:[{dist:1000,seconds:200},{dist:9000,seconds:400}],eta:600,dist:10000,jamT:now,jams:[{a:500,b:1500,m:2,d:120}]};
const nav={r,trav:1000};
assert.equal(env.scoutDelay(nav,now),60);assert.equal(env.scoutDelay(nav,now+600000),null);
r.jams.push({a:1200,b:2000,m:1,d:60});assert.equal(env.scoutDelay(nav,now),null);
assert(Math.abs(env.scoutTimeLeft(nav,now)-400)<.01);
r.remainingSample={from:1000,seconds:480,base:400,at:now};
assert(Math.abs(env.scoutTimeLeft(nav,now)-480)<.01);
assert(Math.abs(env.scoutTimeLeft(nav,now+600000)-400)<.01);
assert.equal(env.routeLanes([{valid:true,indications:['right']},null]),null);
assert.equal(env.routeLanes([{valid:true,indications:['straight','right']},{valid:false,indications:['straight']}]).length,2);
S.heading=0;S.speed=10;
const key=S.me.map(v=>Math.floor(v*200)).join(',');
env.data={[key]:[[40.70,-73.71,40.72,-73.71,25]]};
vm.runInContext('scoutDOT.cells=data;scoutDOT.at=Date.now()',env);
assert.equal(env.scoutDOTCheck(25),true);assert.equal(env.scoutDOTCheck(55),false);
S.heading=90;assert.equal(env.scoutDOTCheck(25),null);
if(process.argv[3]){
 const j=JSON.parse(fs.readFileSync(process.argv[3]));
 assert(env.scoutCameraOK(j,null,j.t*1000));
 const c=j.c.filter(v=>v[6]!=='nassau');
 assert(!env.scoutCameraOK({...j,c,n:c.length},j,j.t*1000));
 assert(!env.scoutCameraOK({...j,data_to:'2024-01-01'}, {...j,to:j.data_to},j.t*1000));
 console.log('PASS real camera snapshot and simulated coverage regression',j.c.length);
}
(async()=>{
 const g=[[40.71,-73.71],[40.72,-73.71],[40.73,-73.71]];
 Object.assign(r,{geom:g,idx:{c:[0,1000,10000]},jamT:1});N.nav=nav;
 const response={routes:[{legs:[{points:g.map(([latitude,longitude])=>({latitude,longitude}))}],summary:{lengthInMeters:9000,travelTimeInSeconds:450}}]};
 env.ttFetch=async()=>({ok:false});await env.ttJamRefresh();assert.equal(r.jamT,1);assert(!r.jamBusy);
 env.ttFetch=async()=>({ok:true,json:async()=>{N.nav=null;return response}});await env.ttJamRefresh();assert.equal(r.jamT,1);
 N.nav=nav;env.ttFetch=async()=>({ok:true,json:async()=>response});await env.ttJamRefresh();assert(r.jamT>=now);assert.equal(r.remainingSample.seconds,450);
 env.navigator={onLine:false};env.ttFetch=()=>{throw Error('unexpected fetch')};r.attemptT=0;await env.ttJamRefresh();assert.equal(r.attemptT,0);
 console.log('PASS parking, route savings, delay, ETA, lanes, NYSDOT matching, failed and superseded traffic, offline guard');
 let adopted=null,backs=0;
 Object.assign(env,{backToRoute(){backs++},rankRoutes:a=>a,startNav:r=>{adopted=r},setTimeout(){},$:()=>null,toast(){},fmtDur(){},esc(){},sayNav(){},osrm:async()=>{throw Error("timeout")},ttRoutes:async()=>[{eta:123}]});
 N.stops=[];vm.runInContext(part("async function reroute(changed)", "function backToRoute()"),env);
 await env.reroute(false);assert.equal(backs,1);assert.equal(adopted,null);
 env.navigator.onLine=true;await env.reroute(true);assert.equal(adopted.eta,123);
 adopted=null;env.ttRoutes=async()=>{N.nav=null;return [{eta:200}]};
 await env.reroute(true);assert.equal(adopted,null);assert.equal(N.rerouting,false);
 console.log('PASS offline guidance, OSRM timeout with TomTom available, trip cancellation during reroute');
})().catch(e=>{console.error(e);process.exitCode=1});
