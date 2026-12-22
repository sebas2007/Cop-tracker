const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const src=fs.readFileSync("index.html","utf8");
const part=(a,b)=>src.slice(src.indexOf(a),src.indexOf(b,src.indexOf(a)));
const field={value:"Penn"},pin={},note={},TR={seq:0},S={pane:"m2"};
let ok,fail,camera;
const ctx=vm.createContext({TR,S,setTimeout,clearTimeout,document:{},md:()=>"transit",modeUi(){},innerHeight:800,
 $:k=>k==="#tFrom"?field:k==="#trLocNote"?note:k.includes("data-tx")?pin:{},
 navigator:{geolocation:{getCurrentPosition(y,n){ok=y;fail=n}}},
 map:{getZoom:()=>10,easeTo:x=>camera=x}});
vm.runInContext(part("function scoutFresh","function gpsHi")+part("function trLocateStart","function trPlanPane"),ctx);
const pos={coords:{latitude:40,longitude:-73,accuracy:12},timestamp:Date.now()};
ctx.trLocateStart();assert.ok(pin.disabled);assert.equal(field.value,"My location");ok(pos);
assert.equal(TR.from.lat,40);assert.equal(camera.center[0],-73);
field.value="Penn";ctx.trLocateStart();fail({code:1});assert.equal(field.value,"Penn");assert.match(note.textContent,/Allow location/);
ctx.trLocateStart();fail({code:3});assert.match(note.textContent,/timed out/);
ctx.trLocateStart();ok({...pos,timestamp:1});assert.match(note.textContent,/unavailable/);
ctx.trLocateStart();TR.seq++;TR.from={name:"Penn"};ok(pos);assert.equal(TR.from.name,"Penn");
Object.assign(S,{me:[41,-74],acc:15,fixT:Date.now()});ctx.trLocateStart();assert.equal(TR.from.lat,41);assert.equal(pin.disabled,false);
console.log("PASS transit origin GPS, recenter, permission, timeout, stale response, manual edit, fresh fix");
