// Headless navigation logic with simulated DOM, location, directions and map.
const fs=require("node:fs"),assert=require("node:assert/strict");
const src=fs.readFileSync("index.html","utf8");
function section(a,b){const i=src.indexOf(a),j=src.indexOf(b,i);assert(i>=0&&j>i);return src.slice(i,j)}
(async()=>{
const vm=require('node:vm');
const nodes={},body={classList:{add(){},remove(){}},appendChild(el){nodes["#"+el.id]=el}};
const document={body,querySelector:k=>nodes[k],createElement:()=>({
 set innerHTML(html){for(const [,id] of html.matchAll(/id="(.*?)"/g))nodes["#"+id]={};nodes["#walkGuide details"]={querySelectorAll:()=>[]}},
 setAttribute(){},remove(){delete nodes["#"+this.id]},offsetHeight:185
})};
const ctx=vm.createContext({document,window:{},innerHeight:812,console});
const run=fn=>vm.runInContext("("+fn+")()",ctx);
const page={evaluate:run, textContent:async k=>nodes[k].textContent,
 click:async k=>nodes["#walkGuide"].onclick({target:{closest:q=>q===k}}),
 addScriptTag:({content})=>vm.runInContext(content,ctx)};
await page.addScriptTag({content:`
const TR={sById:{}},S={watch:1,me:[40,-73],fixT:Date.now(),acc:8},$=s=>document.querySelector(s);
const noop=()=>{},md=()=>"transit",sheetOpen=true,boxClose=noop,trDim=noop,setSrc=noop,FC=noop,esc=String,scoutWatchdog=noop,setOpen=noop,trPlanDraw=()=>window.restored=true;
const calls=[],listeners={},map={on:(k,f)=>listeners[k]=f,off:k=>delete listeners[k],fitBounds:()=>calls.push("overview"),easeTo:x=>calls.push(x),getZoom:()=>17.6},maplibregl={LngLatBounds:class{extend(){}}};
const rad=x=>x*Math.PI/180;
async function trWalkGet(a,b){return {min:3,geom:[a,[40.001,-73],b],steps:[{index:0,t:"Head north"},{index:1,t:"Turn right"},{index:2,t:"Arrive"}]}}
`+section("const meters =",";")+";"+section("function scoutFresh","function gpsHi")+section("function trProjectStop","function trRideShape")+section("function walkFix","/* ---------- trip companion")});
await page.evaluate(()=>trWalkBox(S.me,[40.001,-72.999],"Station"));
assert.equal(await page.textContent("#walkTurn"),"Head north");
assert.equal(await page.evaluate(()=>calls[0].zoom),17.6);
await page.evaluate(()=>{listeners.dragstart();S.me=[40.001,-72.9997];walkUpdate()});
assert.equal(await page.textContent("#walkTurn"),"Turn right");
assert.equal(await page.evaluate(()=>calls.length),1);
await page.click("#walkCenter");
assert.deepEqual(Array.from(await page.evaluate(()=>calls.at(-1).center)),[-72.9997,40.001]);
await page.click("#walkCenter");
assert.equal(await page.evaluate(()=>calls.at(-1)),"overview");
await page.click("#walkClose");assert.ok(await page.evaluate(()=>window.restored&&!TR.walk&&!listeners.dragstart));
await page.evaluate(()=>{S.me=[41,-73];return trWalkBox([40,-73],[40.001,-72.999],"Future transfer")});
assert.equal(await page.textContent("#walkCenter"),"From here");
await page.evaluate(()=>{S.me=[40,-73];S.fixT=Date.now()-60000;walkUpdate()});
assert.equal(await page.evaluate(()=>calls.at(-1)),"overview");
await page.evaluate(()=>{S.fixT=Date.now();walkUpdate()});
assert.equal(await page.evaluate(()=>calls.at(-1).zoom),17.6);
console.log("PASS walking, zoom, turns, pan, recenter, overview, restore, transfer preview and stale GPS");

})()