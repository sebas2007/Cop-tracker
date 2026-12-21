const assert=require("node:assert/strict"),vm=require("node:vm"),fs=require("node:fs");
const html=fs.readFileSync(process.argv[2]||"index.html","utf8");
function section(start,end){const a=html.indexOf(start),b=html.indexOf(end,a);assert(a>=0&&b>a,start);return html.slice(a,b)}
const code=section("function scoutFresh(", "/* load cameras in a ~10 mile")+section("function scoutWatchdog()", "setInterval(scoutWatchdog")+section("let fastSince = 0, slowSince", "function trackDrive()");
let tests=0;
function fixture(){
 let now=1000000, watches=[], events=[];
 const S={watch:null,autoDrive:true,driveT0:now,motionAt:now,me:[40,-73],speed:18,fixT:now,locOk:true};
 const noop=()=>{};
 const c={S,Date:{now:()=>now},FR:{},N:{},FOL:{},document:{hidden:false},md:()=>"drive",window:{addEventListener:noop},
 navigator:{geolocation:{watchPosition(ok,err,opt){watches.push({ok,err,opt});return watches.length},clearWatch:noop}},
 $:()=>({classList:{add:noop}}),setMe:noop,navUpdate:noop,newFix:noop,render:noop,checkAlerts:noop,driveCam:noop,updateLimit:noop,trackDrive:noop,frOn:()=>false,
 finishTrip:()=>events.push('end'),nativeSync:()=>events.push('sync'),frTick:()=>events.push('presence'),meters:(a,b)=>Math.abs(a[0]-b[0])*111000};
 vm.createContext(c);vm.runInContext(code,c);c.startLocate(true);
 return {c,S,watches,events,tick(seconds){now+=seconds*1000;c.scoutWatchdog()},
 fix(speed,accuracy,delta=0,i=watches.length-1){watches[i].ok({timestamp:now+delta,coords:{latitude:40,longitude:-73,speed,accuracy}})}}
}
function test(name,run){run(fixture());console.log("PASS",name);tests++}
test("GPS restarts do not refresh stale locations",({S,tick,watches,c})=>{tick(31);assert.equal(watches.length,2);assert.equal(S.fixT,1000000);assert(!c.scoutFresh(1031000,S.fixT,20000))});
test("five minute indoor timeout is idempotent",({tick,S,events,watches})=>{for(let i=0;i<29;i++)tick(10);assert(S.autoDrive);tick(10);tick(1);assert(!S.autoDrive);assert.deepEqual(events,['end','presence','sync']);assert(!watches.at(-1).opt.enableHighAccuracy)});
test("invalid speed and poor accuracy cannot refresh motion",({tick,fix,S})=>{tick(200);fix(null,9);tick(50);fix(10,95);tick(51);assert(!S.autoDrive)});
test("reliable movement renews automatic drive",({tick,fix,S})=>{tick(250);fix(10,5);tick(100);assert(S.autoDrive);tick(201);assert(!S.autoDrive)});
test("hidden no-fix interval does not start high accuracy retries",({tick,c,watches})=>{c.document.hidden=true;tick(65);tick(110);assert.equal(watches.length,1)});
test("superseded callbacks ignored",({tick,fix,S})=>{tick(40);fix(10,3,0,0);assert.equal(S.fixT,1000000)});
test("future and out-of-order samples ignored",({tick,fix,S})=>{tick(2);fix(11,5,6000);fix(11,5,-3000);assert.equal(S.fixT,1000000)});
for(const [label,setup] of Object.entries({navigation:c=>c.N.nav={},manual:c=>c.S.drive=true,sharing:c=>c.FR.shareOn=true,simulation:c=>c.S.sim=true})){
 test('preserves '+label,({tick,c,events})=>{setup(c);tick(301);assert.equal(events.length,0)})}
test("native idle page releases once and resumes without accepting stale fixes",({S,c,tick,watches,fix})=>{c.IS_APP=true;c.window.Capacitor={};c.store={get:()=>1};S.autoDrive=false;S.motionAt=0;c.document.hidden=true;tick(1);assert.equal(S.watch,null);tick(10);assert.equal(watches.length,1);c.document.hidden=false;tick(1);assert.equal(watches.length,2);fix(10,3,0,0);assert.equal(S.fixT,1000000)});
for(const [label,setup] of Object.entries({guidance:c=>c.N.nav={},sharing:c=>c.FR.shareOn=true,connected:c=>c.S.cpAt=1000000,drive:c=>c.S.drive=true})){test("hidden native retains "+label,({S,c,tick})=>{c.IS_APP=true;c.window.Capacitor={};S.autoDrive=false;S.motionAt=0;c.document.hidden=true;setup(c);tick(1);assert.notEqual(S.watch,null)})}
console.log(tests,"GPS lifecycle scenarios passed")
