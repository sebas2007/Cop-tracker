const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const src=fs.readFileSync(process.argv[2]||"index.html","utf8");
function part(a,b){const i=src.indexOf(a),j=src.indexOf(b,i);assert(i>=0&&j>i);return src.slice(i,j)}
const TR={},host={},queue=[],q="225 W 44th St, New York, NY 10036";
const point={properties:{name:"225 WEST 44 STREET",postalcode:"10036"},geometry:{coordinates:[-73.987262,40.758147]}};
let finish;
const ctx=vm.createContext({TR,S:{me:[40,-74]},AbortController,PHOTON:"photon",md:()=>"transit",esc:String,
 $:()=>host,clearTimeout(){},setTimeout:fn=>queue.push(fn),trNYC:()=>true,miles:()=>2,meters:()=>0,
 natSearch:()=>new Promise(r=>finish=r),fromPhoton:()=>[],getJ:async url=>{
 if(url.startsWith("photon"))throw Error("offline");
 assert.equal(new URL(url).searchParams.get("text"),q);
 return {features:[{...point,properties:{name:"225 EAST 44 STREET",postalcode:"10036"}},{...point,properties:{...point.properties,postalcode:"10017"}},point]};
}});
vm.runInContext(part("function trAddressKey","function trLater")+part("const trSugRow","const trMeSug")+part("function trRunSearch",'document.addEventListener("input"'),ctx);
(async()=>{
 ctx.trRunSearch("to",q);
 const pending=queue.shift()();
 await new Promise(setImmediate);
 assert.match(host.innerHTML,/225 WEST 44 STREET/);
 assert.equal(TR.sug.length,1);
 assert.equal(TR.sug[0].exactAddress,true);
 assert.ok(TR.sug[0].nyc);
 assert.match(ctx.trDraftHTML(),/10036/);
 finish([]);await pending;
 assert.equal(TR.searchDraft.busy,false);
 ctx.trRunSearch("from",q);
 const stale=queue.shift()();
 await new Promise(setImmediate);
 const old=finish;
 ctx.getJ=async()=>{throw Error("offline")};ctx.natSearch=async()=>[];
 ctx.trRunSearch("to",q);await queue.shift()();
 old([point]);await stale;
 assert.match(host.innerHTML,/Try again/);
 assert.equal(TR.sug.length,0);
 console.log("PASS pasted NYC address, directional and ZIP conflicts, slow provider, redraw, retry and stale responses");
})().catch(e=>{console.error(e);process.exitCode=1});
