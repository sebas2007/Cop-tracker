const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const src=fs.readFileSync(process.argv[2]||'index.html','utf8');
const ctx={};vm.createContext(ctx);
vm.runInContext(src.slice(src.indexOf('function pkActive('),src.indexOf('const pkClock')),ctx);
const code=(rules,time="2026-12-21T14:00:00Z")=>ctx.pkStatus(rules,new Date(time),-74).c;
assert.equal(code([[2,2,555,565,'short']]),'a');
assert.equal(code([[1,2,600,620,'boundary']]),'a');
assert.equal(code([[1,2,601,620,'later']]),'g');
assert.equal(code([[0,1,1380,560,'overnight']]),'r');
assert.equal(code([[2,2,520,540,'end']]),'g');
assert.equal(code([[3,127,0,1440,'meter']]),'g');
assert.equal(code([[2,2,555,565,'short'],[0,2,530,555,'now']]),'r');
assert.equal(code([]),'u');assert.equal(code([undefined]),'u');
assert.equal(code([[2,1,180,195,'spring']],"2026-03-08T06:50:00Z"),'a');
assert.equal(code([[2,1,65,70,'fall']],"2026-11-01T05:50:00Z"),'a');
console.log('PASS curb intervals, midnight, meter, priority, missing rules, spring/fall DST');
if(process.argv[3]){
 const t=JSON.parse(fs.readFileSync(process.argv[3])), counts={};
 for(const f of t.f){const c=code(f.at(-1).map(i=>t.r[i]));counts[c]=(counts[c]||0)+1}
 console.log('Sample NYC tile, synthetic Monday 09:00 ET',t.f.length,counts);
}
ctx.PKG={tiles:{},visible:['keep']};
vm.runInContext(src.slice(src.indexOf('function pkVisible('),src.indexOf('async function pkLoad()')),ctx);
const bbox={getSouth:()=>40.741,getNorth:()=>40.759,getWest:()=>-73.999,getEast:()=>-73.981};
assert.deepEqual([...ctx.pkVisible(bbox,.02,new Set(['t_40.74_-74.00']))],['t_40.74_-74.00']);
ctx.PKG.tiles.keep={};
for(let n=0;n<100;n++)ctx.PKG.tiles['t_'+n]={};
ctx.pkTrim();assert(ctx.PKG.tiles.keep);assert.equal(Object.keys(ctx.PKG.tiles).length,20);
console.log("PASS NYC viewport tile selection and cache cap");
