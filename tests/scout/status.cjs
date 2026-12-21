const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const page=fs.readFileSync('index.html','utf8');
let calls=0,draws=0,body,fail=false;
const ctx={S:{},GH:'mock/',AbortController,clearTimeout,setTimeout,render(){},drawMap(){draws++},checkAlerts(){},syncDM(){},store:{set(){}},
 fetch:async()=>{calls++;if(fail)throw Error('network');return {ok:true,json:async()=>body}}};
vm.createContext(ctx);
vm.runInContext(page.slice(page.indexOf('const scoutPending='),page.indexOf('/* how fresh is the logger')),ctx);
(async()=>{
  body={updated:Date.now(),police:[],hazards:[],jams:[],ok:true};
  await Promise.all([ctx.loadLive(),ctx.loadLive(),ctx.loadLive()]);
  assert.equal(calls,1);assert.equal(draws,1);
  const good=body;
  for(body of [{...good,updated:1},{...good,updated:Date.now()+86400000},{...good,jams:null}]){
    assert.equal(await ctx.loadLive(),false);assert.equal(ctx.S.live,good);
  }
  fail=true;assert.equal(await ctx.loadLive(),false);assert.equal(ctx.S.live,good);
  fail=false;body={...good,updated:Date.now()+1};assert(await ctx.loadLive());assert.equal(ctx.S.liveErr,0);
  assert.equal(draws,2);
  console.log("PASS request deduplication, stale responses, malformed data, offline recovery");
})().catch(e=>{console.error(e);process.exitCode=1});
