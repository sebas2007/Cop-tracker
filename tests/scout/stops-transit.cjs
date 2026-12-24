// trips with several stops: reorder, leg end times and the "rest of the trip" form
const assert = require("assert"), fs = require("fs"), vm = require("vm");
const html = fs.readFileSync(require("path").join(__dirname, "../../index.html"), "utf8");
const a = html.indexOf("/* ---------- trips with several stops"), b = html.indexOf("/* drag a row by its", a);
const ctx = { TR: {}, S: { me: [40.7, -73.9] }, trInvalidate() {}, modeUi() {} };
vm.createContext(ctx); vm.runInContext(html.slice(a, b), ctx);
const names = () => [ctx.TR.from?.name || "My location", ...ctx.TR.vias.map(x => x.name), ctx.TR.to?.name].join(">");
ctx.TR = { from: null, vias: [{ name: "B", stay: 15 }], to: { name: "C" } };
ctx.trReorder(2, 1); assert.equal(names(), "My location>C>B"); assert.equal(ctx.TR.vias[0].name, "C");
ctx.trReorder(0, 2); assert.equal(names(), "C>B>My location"); assert.deepEqual([ctx.TR.to.lat, ctx.TR.to.lon], [40.7, -73.9]);
ctx.trReorder(2, 0); assert.equal(names(), "My location>C>B"); assert.strictEqual(ctx.TR.from, null);
assert.equal(vm.runInContext("trLegEnd({opts:[{arr:600},{arr:640}],sel:1})", ctx), 640);
assert.equal(vm.runInContext("trLegEnd({opts:[],tm:600,walk:{min:12}})", ctx), 612);
vm.runInContext('trRestForm({end:{name:"B"},rest:[{name:"C",stay:30},{name:"D"}]})', ctx); assert.equal(names(), "B>C>D");
console.log("PASS transit stops: reorder, leg end, rest of trip");
