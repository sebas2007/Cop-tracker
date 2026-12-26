const fs=require("node:fs"), assert=require("node:assert/strict"), vm=require("node:vm");
const html=fs.readFileSync(process.argv[2] || "index.html","utf8");
for(const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
function part(start,end){
 const a=html.indexOf(start), b=html.indexOf(end,a+1);
 assert(a>=0&&b>a);
 return html.slice(a,b);
}
let calls=0;
const env={meters:(p,q)=>{calls++;return Math.abs(q[0]-p[0])*100000;},
 routeSecondsLeft:()=>80,allJams:()=>[],scoutJamValid:()=>true};
vm.runInNewContext(part("function carTraffic(","function nativeSync(")+part("function scoutTimeLeft(","let NYC_CAMS"),env);
const camera={lat:40,lon:-73,kind:"red",src:"nassau",generated:1700000000,dir:0};
const data=env.scoutNativeCameras([{...camera,lat:41},camera,{...camera,retired:true},null],[40,-73]);
assert.equal(calls,2);
assert.equal(data.length,1);
assert.equal(data[0].dir,0);assert.equal(data[0].red,true);
assert.equal(data[0].src,"nassau");assert.equal(data[0].generated,camera.generated);
const rows=Array.from({length:500},(_,i)=>({...camera,lat:40+(499-i)/10000}));
const feed=env.scoutNativeCameras(rows,[40,-73]);
assert.equal(feed.length,400);assert.equal(feed[0].lat,40);
for(const seconds of [Infinity,NaN,-20,0,undefined,120]){
 const nav={trav:15,r:{remainingSample:{at:1000,from:5,base:80,seconds}}};
 assert.equal(env.scoutTimeLeft(nav,1200),seconds===120?120:80);
}
const geom=Array.from({length:80},(_,i)=>[i,-73]),cd=geom.map(([i])=>i*10);
for(const trav of [0,115,200,450,790]){
 const r={geom,_cd:cd,jams:[{a:101,b:450,m:2}]};
 const result=env.carTraffic({r,trav},()=>true);
 if(trav>450){assert.equal(result.length,0);continue;}
 assert.equal(result[0].c[0],Math.ceil(Math.max(101,trav)/10));
 assert.equal(result[0].c.at(-2),46);
}
console.log("Camera provenance, ETA guards, traffic clipping and inline syntax passed");
