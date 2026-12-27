const assert=require('node:assert/strict'),vm=require('node:vm'),html=require('fs').readFileSync(process.argv[2]||'index.html','utf8')
const part=(a,b)=>html.slice(html.indexOf('function '+a+'('),html.indexOf(b,html.indexOf('function '+a+'(')))
let now=1e9
const c={scoutFresh:(t,fix,max)=>t>=fix&&t-fix<max,Date:{now:()=>now},S:{drive:true,tripSpeedValid:true},DRV:{days:{}},dayKey:()=>1,car:()=>null,scoutStopID:()=>null,meters:(a,b)=>Math.abs(a[0]-b[0]),lastHard:0,N:{},r5:x=>x,livePolice:()=>[],store:{set(){}}}
vm.runInNewContext(part('scoutTripLeg','/* How you drove'),c)
function point(t,x,v,acc=4){now=1e9+t*1000;Object.assign(c.S,{fixT:now,me:[x,0],speed:v,acc});c.trackDrive()}
for(let i=0;i<=10;i++)point(i*16,i*480,30)
const d=c.DRV.cur
assert(Math.abs(d.mi-4800/1609.34)<.00001)
assert.equal(d.mi,c.DRV.days[1].mi)
assert.equal(d.top,30)
assert.equal(Math.round(d.mi*3600000/(d.t1-d.t0)),67)
const m=d.mi
point(160,5000,55);point(159,5000,55);point(161,5000,55,90);point(162,7000,55);point(220,9000,55)
assert.equal(d.mi,m);assert.equal(d.top,30)
c.DRV={days:{}}
point(0,0,0);point(1,2,0);assert.equal(c.DRV.cur.mi,0)
point(2,12,10);point(3,22,10);assert.equal(c.DRV.cur.top,10)

for(const gap of [15,17,30,35]){
  c.DRV={days:{}}
  point(0,0,25);point(gap,25*gap,25)
  assert.equal(c.DRV.cur.mi,25*gap/1609.34)
  assert.equal(c.DRV.cur.top,25)
}
c.DRV={days:{}}
point(0,0,10);point(16,160,55);point(32,320,10)
assert.equal(c.DRV.cur.top,0)
assert.equal(c.DRV.cur.mi,320/1609.34)
c.DRV={days:{}}
point(0,0,0);point(16,6,0)
assert.equal(c.DRV.cur.mi,0)
c.DRV={days:{}}
point(0,0,30)
now+=17000
Object.assign(c.S,{fixT:now-1000,me:[480,0]})
c.S.tripSpeedValid=false; c.trackDrive()
assert.equal(c.DRV.cur.top,0)
assert.equal(c.DRV.cur.mi,480/1609.34)
console.log('PASS drive totals, background cadence, spike rejection, GPS gaps, duplicate fixes and missing speeds')
