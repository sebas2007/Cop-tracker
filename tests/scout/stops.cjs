const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const html=fs.readFileSync(process.argv[2]||"index.html","utf8");
function part(a,b){let i=html.indexOf(a),j=html.indexOf(b,i);assert(i>=0&&j>i);return html.slice(i,j)}
const now=1700000000000;
let clock=now,calls=0,queue=[],car={tank:10,level:.25,levelT:now-3600000},fit="ok",lastQuery="";
const r=()=>({geom:[[40,-73],[40.01,-73]],dist:16093.44});
let N={nav:{r:r(),trav:0,nativeSession:"abc",nativeRevision:2},dest:{lat:40.01,lon:-73}};
const c={Date:{now:()=>clock},N,S:{me:[40,-73]},C:{},DRV:{cur:null},car:()=>car,carGrade:()=>"regular",
carMpg:()=>20,carRange:c=>Math.round(c.level*(c.ev?c.range:c.tank*20)),carEvInfo:()=>({fit}),FSC:new Map(),
nativeSync:()=>{},encPoly:()=>"",rpc:async()=>[],EVX:{},rankFuel:list=>({list}),accOk:()=>true,
fuelApi:()=>new Promise(resolve=>queue.push(resolve)),meters:(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1])*111000,
overpass:async q=>{calls++;lastQuery=q;return {elements:["yes","private","permit","customers","no",undefined].map((access,i)=>({type:"node",id:i,lat:40.01+i*.0004,lon:-73,tags:{access,name:"Lot "+i,fee:"yes"}}))}}};
vm.createContext(c);
vm.runInContext(part("const CPF =","/* for CarPlay's charger")+part("// Shared stop assistance","function carFuelOut")+part("async function carFuelLookup","function carSetFuel"),c);
const state=()=>c.scoutStopsOut(N.nav);
const station=id=>({name:id,id,lat:40.001,lon:-73,along:1000,off:50,detMin:2,reach:true,pr:3.5,total:50});
(async()=>{
 assert.equal(state().fuel.range,50);
 c.DRV.cur={scoutCarID:c.scoutStopID(car),t0:now-120000,mi:10,gal:.5};assert.equal(state().fuel.range,40);assert.equal(car.level,.25);const original=car;car={...car};assert.equal(state().fuel,null);car=original;
 car.levelT=now;assert.equal(state().fuel,null);car.levelT=now-3600000;c.DRV.cur=null;
 assert.equal(calls,0);
 await Promise.all([c.scoutParkingCommand(),c.scoutParkingCommand()]);assert.equal(calls,1);assert(lastQuery.includes("40.01000,-73.00000"));
 assert.equal(state().parking.length,2);assert.equal(state().parking[1].accessKnown,false);
 await c.scoutParking([40.01,-73]);assert.equal(calls,1);
 N.dest.lat=40.02;assert.equal(state().parking.length,0);N.dest.lat=40.01;
 const a=c.carFuelLookup();N.nav.r=r();const b=c.carFuelLookup();
 assert.equal(queue.length,2);queue[1]({list:[station("B")]});await b;
 queue[0]({list:[station("A")]});await a;
 assert.equal(state().stations[0].id,"B");N.nav.trav=1100;assert.equal(state().stations.length,0);N.nav.trav=0;
 car={ev:true,range:240,level:.1,levelT:now-2000};assert.equal(state().stations.length,0);
 const ev=c.carFuelLookup();queue[2]({list:[station("EV")]});await ev;
 assert.equal(state().stations.length,1);fit="no";assert.equal(state().stations.length,0);fit="adapter";assert.equal(state().stations.length,0);
 clock+=601000;assert.equal(state().stations.length,0);assert.equal(state().parking.length,0);
 clock+=7*86400000;assert.equal(state().fuel,null);
 N.nav=null;assert.equal(state().session,null);
 console.log("PASS fuel projection, level age, vehicle swap, equal-length route race, passed station, EV compatibility, parking destination/cache/access, expiry and cancellation");
})().catch(e=>{console.error(e);process.exitCode=1});
