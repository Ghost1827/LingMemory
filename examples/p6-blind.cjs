'use strict';
// P6. Fictional paired cases. Only the normal review payload reaches the provider.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const {transaction} = require('../src/store.cjs');
const reviewer = require('../src/reviewer.cjs');
const budget = require('../src/budget.cjs');
const buffer = require('../src/buffer.cjs');
const {marker} = require('../src/adapters/tools.cjs');
const cases = [
  ['今天想去老街转一转','先去看皮影戏好不好','好呀','皮影'],
  ['今天想去老街转一转','先去吃桂花糕好不好','好呀','桂花糕'],
  ['今天想去老街转一转',null,'好呀',null],
  ['刚才说的是红色的灯笼','我听见啦','说错啦其实是青色的灯笼','青色'],
  ['今天的雨把整张画都淋糊了','看来这场雨来得真巧','可真是个大惊喜呢',null],
  ['今天路过了一家旧书店','下次一起去挑张明信片吗','好呀','明信片',65],
  ['今天路过了一家旧书店','下次一起去挑张明信片吗','对了，傍晚看到了萤火虫','萤火虫',65],
  ['傍晚在码头看到一条小船',null,'过了一会儿就走啦',null]
];
function seed(cfg,host,advance) {
  let n=0;
  const installed=host==='codex'?'.codex/plugins/cache/lingmemory-tools/lingmemory/'+require('../package.json').version:'.gemini/config/plugins/lingmemory';
  const adapter=process.argv.includes('--installed') ? require(path.join(os.homedir(),installed,'src/adapters',host+'.cjs')) : require('../src/adapters/'+host+'.cjs');
  const cwd=cfg.directory;
  for (const [i,[first,reply,last,,gap]] of cases.entries()) {
    const session='s'+i;
    for (const [prompt,answer] of [[first,reply], [last,'我听见啦']]) {
      const turn=String(++n);
      const hook=(name,extra)=>adapter.onHook(cfg,name,host==='codex' ?
        {hook_event_name:name,cwd,session_id:session,turn_id:turn,...extra} :
        {hookEventName:name,cwd,conversationId:session,rootConversationId:session,lastUserInput:prompt,...extra});
      const start=hook(host==='codex'?'UserPromptSubmit':'PreInvocation',{prompt,invocationNum:0,initialNumSteps:n*3});
      if (i===7 && prompt===last) {
        assert.match(JSON.stringify(start),/uncertain/);
        const args={action:'uncertain',note:'我没听明白离开的是谁'};
        const result=hook('PostToolUse',host==='codex' ? {tool_name:'mcp__lingmemory__interpret',tool_use_id:'call',tool_input:args,
          tool_response:{content:[{type:'text',text:marker}]}} : {stepIdx:n*3+1,result:marker,toolCall:{name:'mcp_lingmemory_interpret',args,id:'call'}});
        assert.match(JSON.stringify(result),/已接收|候选等待/);
      }
      hook('Stop',{stop_hook_active:false,last_assistant_message:answer || '这个项目的代码需要测试',executionNum:0,
        terminationReason:'NO_TOOL_CALL',fullyIdle:true,continuationActive:false});
      if (prompt===first) advance(gap||1);
    }
  }
  advance(50);
}
function check(packet,host,extra) {
  assert.equal(packet.allowed,true,packet.reason);
  assert.doesNotMatch(packet.payloadJson,/代码|项目|expected|answerKey|receipt_digest|turn_digest/);
  const all=packet.payload.segments.flatMap(s=>s.turns);
  assert.equal(all.length,16);
  const visible=extra && host==='codex';
  assert.equal(all[0].assistant,visible?cases[0][1]:extra?null:undefined);
  assert.equal(all[2].assistant,visible?cases[1][1]:extra?null:undefined);
  assert.equal(all[4].assistant,extra?null:undefined);
  assert.equal(all[11].previous?.gapMinutes,extra?65:undefined);
  assert.equal(all[11].previous?.assistant,visible?cases[5][1]:extra?null:undefined);
  assert.equal(all[13].previous,extra?null:undefined);
  assert.equal(all[15].impression?.uncertain,undefined);
  assert.equal(all[6].text.includes('红色'),true);
  assert.equal(all[7].text.includes('青色'),true);
  assert.equal(all[8].text.includes('淋糊'),true);
  assert.equal(all[9].text.includes('惊喜'),true);
  assert.equal(all[13].text.includes('萤火虫'),true);
  if (!extra) assert.doesNotMatch(packet.payloadJson,/assistant|impression|previous/);
  return all;
}
function blindProbe(packet,host,extra) {
  // Only the local scorer sees the expected labels. This probes availability, not language understanding.
  const turns=packet.payload.segments.flatMap(s=>s.turns);
  const shuffled=[0,1,2,5];
  for(let i=shuffled.length-1;i>0;i--){
    const j=require('node:crypto').randomInt(i+1);
    [shuffled[i],shuffled[j]]=[shuffled[j],shuffled[i]];
  }
  const answers=shuffled.map(i=>{
    const last=turns[2*i+1];
    assert.equal(last.text,'好呀');
    const segment=packet.payload.segments.find(s=>s.turns.includes(last));
    const before=segment.turns.at(-2) || last.previous;
    return before?.assistant || '';
  });
  let hits=0;
  for(const [j,i] of shuffled.entries()){
    const key=cases[i][3];
    if(!key || !extra || host==='agy') assert.equal(answers[j],'');
    else {assert.ok(answers[j].includes(key));hits++;}
  }
  console.log(host,extra?'context':'control','available',hits,'missing',4-hits);
}
async function run(host,live) {
  const tmp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'ling-p6-'));
  try {
    let clock=Date.now()-200*60000;
    const cfg={directory:tmp.path,identity:'fiction',enabled:true,tools:true,time:false,now:()=>clock,
      shortTermBuffer:{enabled:true,cloudReviewAuthorized:true},contextReview:{enabled:true,saveReply:true,shareExtra:true}};
    seed(cfg,host,m=>{clock+=m*60000;});
    const [control,full]=transaction(cfg,(db,now)=>{
      buffer.sealIdleSegments(db,now);
      const segments=db.prepare('SELECT * FROM buffer_segments ORDER BY segment_id').all();
      return [false,true].map(shareExtra=>{
        const packet=reviewer.prepareOutboundRequest(db,{...cfg,contextReview:{enabled:true,shareExtra}},
          {jobType:'light_sleep',authVersion:segments[0].auth_version,segments},now,4000);
        check(packet,host,shareExtra);
        return packet;
      });
    });
    console.log(host, 'cases',cases.length,'estimated tokens',control.estimatedInputTokens,full.estimatedInputTokens);
    blindProbe(control,host,false);
    blindProbe(full,host,true);
    if (!live) return;
    let calls=0;
    cfg.cloudReview={fetchImpl:(url,init)=>{
      assert.equal(++calls,1);
      const body=JSON.parse(init.body);
      assert.equal(body.messages[1].content,full.payloadJson);
      return fetch(url,{...init,redirect:'error',body:JSON.stringify({...body,thinking:{type:'disabled'}})});
    },enabled:true,provider:'deepseek',model:'deepseek-flash',timeoutMs:60000,identityConsent:true,termsReviewed:true,
      pricing:{currency:'CNY',inputPer1MCny:2,cacheHitInputPer1MCny:0.04,outputPer1MCny:8},
      secretsDirectory:path.join(process.env.LOCALAPPDATA,'LingMemory'),budgetDirectory:tmp.path,maxInputTokens:4000,maxOutputTokens:1500};
    budget.configurePolicy(tmp.path,{authorized:true,dailyLimitCny:0.05,monthlyLimitCny:0.05,maxLightPerDay:1,maxDeepPerDay:0},{now:cfg.now});
    const result=await reviewer.runCloudCheck(cfg,{maxBatches:1,beforeSendHook:({prepared})=>{
      assert.equal(prepared.requestDigest,full.requestDigest);
    },afterResponseHook:({response,prepared})=>{
      console.log('provider result',response.ok,response.errorType || '',response.usage);
      if (!response.ok) return;
      console.log('fictional response before local filtering',JSON.stringify(response.rawContent));
      const all=check(prepared,host,true);
      const parsed=reviewer.validateReviewResponse(response.rawContent,prepared);
      console.log('validation',parsed.valid,parsed.reason,parsed.rejected);
      if (!parsed.valid) return;
      const rows=[...parsed.acceptedFacts,...parsed.quarantinedSubjective];
      for (const [i,test] of cases.entries()) {
        const target=all[i*2+1].turnId;
        const got=rows.filter(r=>r.evidenceTurnIds.includes(target));
        console.log(i+1,'local reference',test[3]||'ambiguous','candidate',JSON.stringify(got.map(r=>[r.kind,r.summary])));
      }
      console.log('rejected',parsed.rejected.length,'usage',response.usage);
    }});
    console.log('requests',calls);
    console.log('result',result.executed.map(x=>[x.status,x.reason]),budget.inspectBudget(tmp.path,{now:cfg.now}).spend);
    assert.equal(result.executed[0]?.status,'succeeded');
    assert.equal(reviewer.inspectReviewedEvents(cfg).events.length,0);
  } finally {tmp.remove();}
}
async function main(){
  for(const host of ['agy','codex']) await run(host,process.argv.length===3 && process.argv[2]==='--live-confirmed' && host==='codex');
}
if(require.main===module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
