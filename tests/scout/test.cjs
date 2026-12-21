const fs=require('node:fs'), assert=require('node:assert/strict'), vm=require('node:vm');
const src=fs.readFileSync(process.argv[2]||'index.html','utf8');
function chunk(a,b){const i=src.indexOf(a), j=src.indexOf(b,i); assert(i>=0 && j>i,a); return src.slice(i,j)}
let scripts=0;
for(const [,attrs,body] of src.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)){
 if(/src=|type=["'](?:module|application)/i.test(attrs)||!body.trim())continue;
 new vm.Script(body);scripts++;
}
const now=Date.now(), S={drive:true,me:[40.73,-73.51],fixT:now,speed:15,heading:0,acc:5};
let rows=[],calls=0, jams=[];
const ctx={S,C:{speedLimit:true},Date,Math,renderHud(){},setTimeout(){},clearTimeout(){},
  meters:(a,b)=>Math.hypot((a[0]-b[0])*110540,(a[1]-b[1])*84000),
  segDist:(p,a,b)=>[Math.abs(p[1]-a[1])*84000],bearing:()=>0,
  overpass:async()=>{calls++;return {elements:rows}},allJams:()=>jams};
vm.createContext(ctx);
vm.runInContext(chunk("function scoutJamValid","let NYC_CAMS")+chunk("let limBusy =", '/* "Next stop:')+chunk("const scoutArrivals","function etaLeft")+chunk("function carTraffic(","function nativeSync("),ctx);
const road=(id,dx,maxspeed,more={})=>({id,tags:{highway:"residential",maxspeed,...more},geometry:[{lat:40.72,lon:S.me[1]+dx/84000},{lat:40.75,lon:S.me[1]+dx/84000}]});
async function lookup(next){rows=next;S.limT=0;vm.runInContext("limCache.clear()",ctx);await ctx.updateLimit()}
(async()=>{
 assert.equal(ctx.parseLimit('25 mph'),25);assert.equal(ctx.parseLimit('80'),50);assert.equal(ctx.parseLimit('20;40'),null);
 assert(!ctx.scoutLimitValid(now-120000,now));assert(!ctx.scoutLimitValid(now+1,now));
 await lookup([road(1,1,'25 mph')]);assert.equal(S.limit,25);
 await lookup([road(1,1,'25 mph'),road(2,5,'50 mph')]);assert.equal(S.limitMeta.status,'ambiguous'); assert.equal(S.limit,null);
 await lookup([road(1,0,'50 mph',{oneway:'-1'}),road(2,4,'25 mph')]);assert.equal(S.limit,25);
 await lookup([road(1,0,'50 mph',{'maxspeed:forward':'30 mph'})]);assert.equal(S.limit,30);
 await lookup([road(1,0,'50 mph',{'maxspeed:conditional':'30 @ school'})]);assert.notEqual(S.limitMeta?.status,'confirmed');
 S.acc=80;await ctx.updateLimit();assert.equal(S.limit,null);S.acc=5;
 const inflight=lookup([road(1,1,'25 mph')]);S.me=[40.731,-73.51];await inflight;assert.equal(S.limit,null);
 await lookup([road(1,0,'25 mph')]);const before=calls;
 S.me=[S.me[0],S.me[1]+22/84000];await ctx.updateLimit();assert.equal(S.limit,null);assert.equal(calls,before);
 await lookup([road(1,0,'25 mph')]);S.heading=90;await ctx.updateLimit();assert.equal(S.limit,null);S.heading=0;
 await lookup([road(1,0,'25 mph')]);S.me=[S.me[0]+.0002,S.me[1]];await ctx.updateLimit();assert.equal(S.limit,25);
 await lookup([road(1,0,null,{highway:"motorway_link"}),road(2,3,"55 mph")]);assert.equal(S.limit,null);
 S.acc=null;await ctx.updateLimit();assert.equal(S.limit,null);S.acc=5;
 console.log('PASS leaving matched geometry, right turn, straight travel and unknown ramp during throttle');
 const n={r:{}},eta=ctx.scoutArrivalSeconds;
 assert.equal(eta(n,600,0),600);assert.equal(eta(n,605,1000),599);assert.equal(eta(n,800,2000),800);
 n.r={};assert.equal(eta(n,804,3000),804);
 jams=Array.from({length:180},(_,i)=>({level:1,delay:i===179?-1:5,line:[[40.7,-73.5],[40.71,-73.5]]}));
 let out=ctx.carTraffic(null,()=>true);assert.equal(out.length,150);assert.equal(out[0].m,4);
 assert(!chunk('function nativeSync(', '    { const cp = carPngOut').includes('onHighway()'));
 console.log('PASS web cases, inline scripts parsed:',scripts,'mock lookups:',calls);
})().catch(e=>{console.error(e);process.exitCode=1})
