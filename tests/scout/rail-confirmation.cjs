const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const s=fs.readFileSync("index.html","utf8");
function part(a,b){const i=s.indexOf(a),j=s.indexOf(b,i);assert(i>=0&&j>i);return s.slice(i,j)}
const ctx=vm.createContext({TR:{},esc:String,trName:String,fmtM:String,durM:String,trLegAg:()=>"LIRR"});
vm.runInContext(part("function trBoardLive","function trRailActions")+part("function trRank","/* ===== planning with live"),ctx);
const l={k:"ride",mode:"l",r:{n:"City Terminal Zone"},h:"Jamaica",from:"Atlantic Terminal",to:"Jamaica",stops:["Atlantic Terminal","Nostrand Avenue","East New York","Jamaica"],dep:1284,arr:1305,times:[1284,1291,1296,1305],reportAt:Date.now(),predictions:[null,null,null,1305]};
const j={legs:[l,{...l,from:"Jamaica",to:"Forest Hills",dep:1307,arr:1313,h:"Penn Station",predictions:[]}],rides:2,walkMin:0,arr:1313,slack:2};
assert.match(ctx.trTransferSummary(j),/Change at Jamaica.*2 min.*Tight connection/);
assert.match(ctx.trTimeline(l),/Departure unconfirmed/);
assert.equal(ctx.trBoardLive(l),false);
l.predictions[0]=1284;assert.ok(ctx.trBoardLive(l));
assert.equal(ctx.trBoardLive(l,l.reportAt+91000),false);
l.inferredBoard=true;assert.equal(ctx.trBoardLive(l),false);
l.inferredBoard=false;l.issue="Cancelled";assert.equal(ctx.trBoardLive(l),false);
assert.match(ctx.trTimeline(l),/Cancelled/);
assert.ok(ctx.trRank(j,{...j,arr:1323,slack:12},"smart",false)>0);
console.log("PASS rail boarding confidence, stale, inferred, cancellation and tight Jamaica transfer");
