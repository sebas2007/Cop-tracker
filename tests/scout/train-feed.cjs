const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const {stripTypeScriptTypes}=require('node:module');
const src=fs.readFileSync('supabase/functions/transit/index.ts','utf8').replace(/^import .*;$/m,'');
let handle;
const now=Math.floor(Date.now()/1000);
const fix=(trip,age,latitude=40.74)=>({vehicle:{trip:{tripId:trip,routeId:'1'},timestamp:now-age,position:{latitude,longitude:-73.9}}});
const feed={header:{timestamp:now},entity:[
 {tripUpdate:{trip:{tripId:'c',scheduleRelationship:3,startDate:'20261220'}}},
 {tripUpdate:{trip:{tripId:'s'},stopTimeUpdate:[{stopId:'237',scheduleRelationship:1}]}},
 {tripUpdate:{trip:{tripId:'old'},timestamp:now-300,stopTimeUpdate:[{stopId:'237',departure:{time:now+15}}]}},fix('a',20),fix('a',2),fix('a',40),fix('bad',0,0),fix('old',121),fix('future',-60),{vehicle:{}},
 {tripUpdate:{trip:{tripId:'a'},stopTimeUpdate:[{stopId:'237',departure:{time:now+300}}]}}]};
vm.runInNewContext(stripTypeScriptTypes(src),{Response,URL,AbortSignal,Deno:{serve:f=>handle=f},
  fetch:async()=>new Response('fixture'),GtfsRealtimeBindings:{transit_realtime:{FeedMessage:{decode:()=>feed}}}});
(async()=>{
  const get=async q=>(await handle(new Request('https://example.test/?'+q))).json();
  const live=await get('op=trains');
  assert.equal(live.trains.length,1);
  assert.equal(live.trains[0].at,now-2);
  assert.equal(live.trains[0].to,'237');
  const dep=await get('op=dep&stops=L:237&feeds=lirr');
  assert.equal(dep.dep[0].trip,'a');
  assert.equal(dep.dep.length,1);
  assert.equal(dep.dep[0].delay,null);
  const updates=await get("op=dep&stops=L:237&trips=c,a");
  assert.deepEqual(updates.changes.map(x=>x.kind).sort(),['cancelled','skipped']);
  assert.equal((await get('op=alerts')).alerts.length,0);
  // Same decoded object is returned by the mock feed cache. No header:
  // only individually timestamped trips can make live claims.
  feed.header={};
  feed.entity.push({tripUpdate:{trip:{tripId:'valid'},timestamp:now-5,stopTimeUpdate:[
    {departure:{time:now+200}},{stopId:'237',departure:{time:now+250}},
    {stopId:'STATION',arrival:{time:now+300}}]}});
  const noHeader=await get('op=dep&stops=L:237&feeds=lirr&trips=c,valid');
  assert.equal(noHeader.changes.length,0);
  assert.deepEqual(noHeader.dep.map(x=>x.st),['L:237','L:STATION']);
  assert(noHeader.dep.every(x=>x.trip==='valid' && x.to==='STATION'));
  const delays=await get('op=delays');
  assert(delays.trips.length>0);
  assert(delays.trips.every(row=>row[1]==='valid' && row[4].length===2));
  feed.header={timestamp:now-600};
  assert.equal((await get('op=dep&stops=L:237&feeds=lirr')).dep.length,0);
  console.log('PASS fresh LIRR positions, duplicates, invalid fixes, departure and alert compatibility');
})().catch(e=>{console.error(e);process.exitCode=1});
