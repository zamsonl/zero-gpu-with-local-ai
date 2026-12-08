import assert from 'node:assert/strict';
import {test,before,after} from 'node:test';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import fs from 'node:fs/promises';
import {HttpError,errorJson,json,readJsonObject} from '../src/http.js';
import {JobsTransportError,createJobBudget} from '../src/jobs-transport.js';
import {OPENCODE_MODEL,OPENCODE_REQUEST_MS,OpenCodeEventWriter,parseOpenCodeRequest,waitOpenCodeIdle} from '../src/opencode.js';
import {startStack,WORKER_DIR,RELAY_KEY} from './dev-stack.mjs';

const CONTROL_KEY='f'.repeat(64);
const tool={type:'function',function:{name:'read_file',description:'Read a file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}};
const input=extra=>({model:OPENCODE_MODEL,messages:[{role:'user',content:'Inspect this project.'}],...extra});
const done=extra=>({model:OPENCODE_MODEL,done:true,done_reason:'stop',prompt_eval_count:123,eval_count:7,...extra});
const packet=message=>({model:OPENCODE_MODEL,message,done:false});
const parseSse=text=>text.split(/\r?\n\r?\n/).flatMap(event=>event.split(/\r?\n/).filter(line=>line.startsWith('data: ')).map(line=>line.slice(6))).map(value=>value==='[DONE]'?value:JSON.parse(value));
const request=(url,body,key)=>fetch(url,{method:'POST',headers:{'content-type':'application/json',...(key?{authorization:'Bearer '+key}:{})},body:JSON.stringify(body)});
const gatewaySource=(await fs.readFile(new URL('../src/opencode.js',import.meta.url),'utf8')).replace(/^import[^\n]*;\r?\n/gm,'').replace(/^export /gm,'');

async function timingFixture({queueMs=0,busyAttempts=0,run,jobLegSeconds=300,jobControl=true,legacyProfile=false,ensureActive=async()=>{},extra={},signal,targetPatch={}}={}){
  let now=0,next=1,lockCalls=0,releases=0,jobCalls=0,dbQueries=3;const timers=new Map();
  const state=new Map();const db={prepare:sql=>{dbQueries++;return {bind:(key,value)=>({first:async()=>state.has(key)?{v:state.get(key)}:null,run:async()=>{if(sql.startsWith('DELETE'))state.delete(key);else state.set(key,value);return {meta:{changes:1}};}})};}};
  const advance=ms=>{now+=ms;for(const[id,timer]of[...timers])if(timer.at<=now){timers.delete(id);timer.callback();}};
  const lock={id:'00000000-0000-4000-8000-000000000001',startHeartbeat(){assert.fail('Long requests must not start D1 heartbeat timers');},watchForStop(){assert.fail('Long requests must not start D1 polling timers');},async release(){releases++;dbQueries++;}};
  const target={target:'https://fixture.invalid',host:'colab',quant:'Q5_K_P',num_ctx:98304,num_batch:256,vision:true,inference_transport:'jobs-v1',job_max_leg_seconds:jobLegSeconds,job_control:jobControl,control_key:CONTROL_KEY,...targetPatch};
  if(legacyProfile)delete target.job_max_leg_seconds;
  const deps={HttpError,errorJson,json,readJsonObject,JobsTransportError,createJobBudget,
    picturesHaveGpu:()=>false,readMode:async()=>({current:'chat',requested:'chat',state:'ready'}),shutdownRequested:async()=>false,
    Date:class extends Date{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}},
    setTimeout:(callback,ms)=>{const id=next++;timers.set(id,{callback,at:now+ms});return id;},clearTimeout:id=>timers.delete(id),
    fetch:async()=>new Response('{"busy":false}\n'),
    GenerationLock:{acquire:async()=>{dbQueries+=6;lockCalls++;return lockCalls<=busyAttempts||(lockCalls===1&&queueMs)?{busy:{chat_id:'another-request'}}:{lock};}},readTarget:async()=>{dbQueries++;return target;},
    sleep:async(_ms,signal)=>{advance(queueMs);signal.throwIfAborted();},
    streamJobRecords:async function*(options){jobCalls++;yield*run({advance,options,call:jobCalls});},
  };
  const openCodeChat=new Function('deps','with(deps){'+gatewaySource+';return openCodeChat;}')(deps);
  const response=await openCodeChat({request:new Request('https://fixture.invalid/v1/opencode/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input({stream:false,...extra})),signal}),env:{DB:db},ctx:{},ensureActive:async()=>{dbQueries+=2;await ensureActive();}});
  return {response,value:await response.json(),releases,jobCalls,timers,elapsed:now,state,dbQueries,lockCalls};
}

let stack,model,proxy,records=[],modelCalls=[],aborted=0,plan=[],nextPlans=[],active=0,maxActive=0;

async function listen(handler){const server=http.createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return {server,url:'http://127.0.0.1:'+server.address().port,close:()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);})};}
async function pythonJobs(target,controlKey,commandUrl){
  const child=spawn('python',['test/jobs-proxy-fixture.py',target,controlKey,commandUrl],{cwd:WORKER_DIR,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,FIXTURE_RELAY_KEY:RELAY_KEY}});
  let output='',errors='';child.stderr.on('data',data=>errors=(errors+data).slice(-2000));
  const url=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(new Error('Python jobs fixture failed: '+errors));},15000);
    child.once('error',error=>{clearTimeout(timer);reject(error);});
    child.once('exit',code=>{clearTimeout(timer);if(!output.includes('\n'))reject(new Error('Python jobs fixture exited '+code+': '+errors));});
    child.stdout.on('data',data=>{output+=data;if(output.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(output.split('\n')[0]).url);}catch(error){reject(error);}}});
  });
  return {url,close:async()=>{if(child.exitCode!==null)return;const ended=once(child,'exit');child.stdin.end('\n');const timer=setTimeout(()=>child.kill(),5000);try{await ended;}finally{clearTimeout(timer);}}};
}
const chat=(body=input({stream:true}),key=RELAY_KEY)=>request(stack.url+'/v1/opencode/chat/completions',body,key);
const get=(path,key=RELAY_KEY)=>fetch(stack.url+path,{headers:{'x-relay-key':key}});
async function eventually(check){for(let i=0;i<60;i++){if(await check())return;await delay(100);}assert.fail('Condition did not become true.');}
async function registerColabTarget(extra={}){
  const registered=await fetch(stack.url+'/_relay/register',{method:'POST',headers:{'content-type':'application/json','x-relay-key':RELAY_KEY},body:JSON.stringify({target:proxy.url,host:'colab',quant:'Q5_K_P',model_size:'27B',num_ctx:98304,num_batch:256,inference_transport:'jobs-v1',job_max_leg_seconds:300,job_control:true,control_key:CONTROL_KEY,vision:true,control:true,mode:'chat',...extra})});
  assert.equal(registered.status,200,await registered.text());
}

before(async()=>{
  model=await listen(async(req,res)=>{
    if(req.url==='/api/version'){res.writeHead(200,{'content-type':'application/json'});return res.end('{"version":"fixture"}');}
    if(req.url==='/api/ps'){res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify({models:[{name:OPENCODE_MODEL}]}));}
    if(req.url!=='/api/chat'){res.writeHead(404);return res.end();}
    let raw='';for await(const part of req)raw+=part;modelCalls.push(JSON.parse(raw));active++;maxActive=Math.max(maxActive,active);res.once('close',()=>active--);
    const steps=nextPlans.length?nextPlans.shift():plan;let ended=false;req.socket.on('close',()=>{if(!ended)aborted++;});
    res.writeHead(200,{'content-type':'application/x-ndjson'});
    for(const step of steps){if(step.delay)await delay(step.delay);if(res.destroyed)return;if(step.value){records.push(step.value);res.write(JSON.stringify(step.value)+'\n');}}
    ended=true;res.end();
  });
  stack=await startStack({port:8879,mockPort:11579,state:'.test-state/opencode-'+Date.now(),register:false});
  proxy=await pythonJobs(model.url,CONTROL_KEY,stack.url+'/_relay/command');
  await registerColabTarget();
});
after(async()=>{await stack?.stop();await proxy?.close();await model?.close();});

test('request conversion preserves typed text, native tools and matched results',()=>{
  const parsed=parseOpenCodeRequest(input({tools:[tool],messages:[
    {role:'developer',content:[{type:'text',text:'Use tools.'}]},
    {role:'user',content:[{type:'text',text:'first'},{type:'text',text:'second'}]},
    {role:'assistant',content:null,tool_calls:[{id:'call_old',type:'function',function:{name:'read_file',arguments:'{"path":"README.md"}'}}]},
    {role:'tool',tool_call_id:'call_old',content:[{type:'text',text:'# Project'}]},
  ]}));
  assert.equal(parsed.body.messages[0].role,'system');assert.equal(parsed.body.messages[1].content,'firstsecond');
  assert.deepEqual(parsed.body.messages[2].tool_calls[0].function,{index:0,name:'read_file',arguments:{path:'README.md'}});
  assert.deepEqual(parsed.body.messages[3],{role:'tool',tool_call_id:'call_old',tool_name:'read_file',content:'# Project'});
  assert.deepEqual(parsed.body.tools,[tool]);assert.equal(parsed.body.format,undefined);
  assert.equal(parsed.body.options.num_ctx,98304);assert.equal(parsed.body.options.num_batch,256);assert.equal(parsed.body.options.num_predict,32768);assert.equal(parsed.body.think,'medium');assert.equal(parsed.body.truncate,false);assert.equal(parsed.body.shift,false);
  assert.equal(parseOpenCodeRequest(input({tools:[tool],tool_choice:'none'})).body.tools,undefined);
});

test('thinking is enabled by default and supported effort settings preserve explicit off',()=>{
  assert.equal(parseOpenCodeRequest(input()).body.think,'medium');
  for(const [reasoning_effort,think]of [['none',false],['minimal','low'],['low','low'],['medium','medium'],['high',true],['xhigh',true],['max',true]])assert.equal(parseOpenCodeRequest(input({reasoning_effort})).body.think,think);
  for(const reasoning_effort of ['unexpected',false,0,{}])assert.throws(()=>parseOpenCodeRequest(input({reasoning_effort})),error=>error.status===400&&error.code==='invalid_request_error');
});

test('a continuation summary never thinks, whatever thinking mode its turn used',()=>{
  const summary=[{role:'system',content:'Summarize this coding session for continuation using the exact section structure requested. Preserve the current user goal.'},{role:'user',content:'Inspect this project.'},{role:'user',content:'Write the summary.'}];
  for(const reasoning_effort of ['none','low','medium','high'])assert.equal(parseOpenCodeRequest(input({messages:summary,reasoning_effort})).body.think,false);
  assert.equal(parseOpenCodeRequest(input({messages:summary,reasoning_effort:'high',tools:[tool],tool_choice:'none'})).body.think,false);
  assert.equal(parseOpenCodeRequest(input({messages:summary,reasoning_effort:'high',tools:[tool]})).body.think,true);
  assert.equal(parseOpenCodeRequest(input({reasoning_effort:'high'})).body.think,true);
});

test('Colab T4 9B 32K profile scales num_ctx, num_batch and num_predict dynamically',async()=>{
  let payload;
  const f=await timingFixture({targetPatch:{num_ctx:32768,num_batch:128,quant:'Q6_K',model_size:'9B'},run:async function*({options}){payload=JSON.parse(options.payload);yield {value:packet({content:'T4 9B answer.'}),upstreamStatus:200};yield {value:done(),upstreamStatus:200};}});
  assert.equal(f.response.status,200);assert.equal(payload.options.num_ctx,32768);assert.equal(payload.options.num_batch,128);assert.equal(payload.options.num_predict,16384);assert.equal(f.value.choices[0].message.content,'T4 9B answer.');assert(f.releases>0);
});

test('a model can prefill beyond six minutes and still return visible thinking within the two-hour request',async()=>{
  const f=await timingFixture({run:async function*({advance,options}){
    assert.equal(options.legSeconds,300);assert.equal(options.prefillLegSeconds,300);assert.equal(options.maxJobMs,OPENCODE_REQUEST_MS);
    advance(8*60_000);assert.equal(options.signal.aborted,false);yield {value:packet({thinking:'Long prefill completed.'}),upstreamStatus:200};
    advance(10*60_000);yield {value:packet({content:'Answer.'}),upstreamStatus:200};yield {value:done(),upstreamStatus:200};
  }});
  assert.equal(f.response.status,200);assert.equal(f.value.choices[0].message.reasoning_content,'Long prefill completed.');assert.equal(f.value.choices[0].message.content,'Answer.');assert.equal(f.timers.size,0);assert(f.releases>0);
});

test('queue time is included in the same two-hour deadline and streaming output does not reset it',async()=>{
  const queued=await timingFixture({queueMs:8*60_000,run:async function*({options}){assert.equal(options.maxJobMs,OPENCODE_REQUEST_MS-8*60_000);yield {value:packet({content:'After queue.'}),upstreamStatus:200};yield {value:done(),upstreamStatus:200};}});
  assert.equal(queued.response.status,200);
  const expired=await timingFixture({run:async function*({advance,options}){advance(30*60_000);yield {value:packet({thinking:'Still thinking.'}),upstreamStatus:200};advance(90*60_000);assert.equal(options.signal.aborted,true);yield {value:done(),upstreamStatus:200};}});
  assert.equal(expired.response.status,400);assert.equal(expired.value.error.code,'model_timeout');assert.match(expired.value.error.message,/two-hour/);assert.equal(expired.jobCalls,1);assert(expired.releases>0);assert.equal(expired.timers.size,0);
  const waiting=await timingFixture({queueMs:OPENCODE_REQUEST_MS,run:async function*(){assert.fail('An expired queued request cannot start inference');}});
  assert.equal(waiting.response.status,400);assert.equal(waiting.value.error.code,'model_timeout');assert.equal(waiting.jobCalls,0);
});

test('an older short-leg Colab notebook is refused with a clear upgrade instruction before inference',async()=>{
  for(const extra of [{legacyProfile:true},{jobLegSeconds:120},{jobControl:false},{targetPatch:{control_key:null}}])await assert.rejects(timingFixture({...extra,run:async function*(){assert.fail('The old notebook cannot start inference');}}),error=>error.status===409&&error.code==='colab_profile'&&error.message.includes('updated notebook'));
});

test('two-hour Colab inference stays below the free D1 query ceiling without poll timers',async()=>{
  const f=await timingFixture({busyAttempts:5,run:async function*({options,advance}){for(let i=0;i<8;i++)await options.reloadTarget();advance(OPENCODE_REQUEST_MS-1);yield {value:packet({content:'Complete.'}),upstreamStatus:200};yield {value:done(),upstreamStatus:200};}});
  assert.equal(f.response.status,200);assert.equal(f.lockCalls,6);assert(f.dbQueries<50);assert.equal(f.timers.size,0);
  const busy=await timingFixture({busyAttempts:9,run:async function*(){assert.fail('A constantly contested queue cannot start a model job');}});
  assert.equal(busy.response.status,503);assert.equal(busy.value.error.code,'queue_busy');assert.equal(busy.lockCalls,6);assert(busy.dbQueries<50);
});

test('the notebook idle control uses authenticated bounded waits and one shared external-request budget',async()=>{
  const budget=createJobBudget(40),calls=[];const controller=new AbortController();
  await waitOpenCodeIdle({target:'https://fixture.invalid',controlKey:CONTROL_KEY,signal:controller.signal,deadline:Date.now()+60000,requestBudget:budget,fetchImpl:async(url,options)=>{calls.push({url,options});return new Response(calls.length===1?'{"busy":true}\n':'{"busy":false}'+ ' '.repeat(16384)+'\n');}});
  assert.equal(calls.length,2);assert.equal(budget.used,2);assert.match(calls[0].url,/\/_jobs\/control\?max_seconds=/);assert(!calls[0].url.includes('ffff'));assert.equal(calls[0].options.headers.authorization,'Bearer '+CONTROL_KEY);assert.equal(calls[0].options.redirect,'manual');
  await assert.rejects(waitOpenCodeIdle({target:'https://fixture.invalid',controlKey:CONTROL_KEY,signal:controller.signal,deadline:Date.now()+60000,requestBudget:{used:34,limit:40},fetchImpl:async()=>assert.fail('The reserved job budget must not be spent waiting')}),error=>error.code==='queue_connection_limit');
  let invalid=0;await assert.rejects(waitOpenCodeIdle({target:'https://fixture.invalid',controlKey:CONTROL_KEY,signal:controller.signal,deadline:Date.now()+60000,requestBudget:createJobBudget(40),fetchImpl:async()=>{invalid++;return new Response('{"busy":false,"unexpected":"data"}\n');}}),error=>error.code==='queue_unreachable');assert.equal(invalid,3);
  controller.abort(new Error('Stop queue'));await assert.rejects(waitOpenCodeIdle({target:'https://fixture.invalid',controlKey:CONTROL_KEY,signal:controller.signal,deadline:Date.now()+60000,requestBudget:createJobBudget(40),fetchImpl:async()=>assert.fail('Cancelled queue cannot fetch')}),/Stop queue/);
});

test('a reasoning-only reply limit gets one measured thinking-off finish pass under the same budget and deadline',async()=>{
  let budget;
  const f=await timingFixture({run:async function*({call,advance,options}){
    const body=JSON.parse(options.payload);
    if(call===1){budget=options.requestBudget;assert.equal(budget.limit,40);advance(30*60_000);yield {value:packet({thinking:'Verified work to finish.'}),upstreamStatus:200};yield {value:done({done_reason:'length',prompt_eval_count:70000,eval_count:8192}),upstreamStatus:200};return;}
    assert.equal(call,2);assert.equal(options.requestBudget,budget);assert.equal(options.maxJobMs,90*60_000);assert.equal(body.think,false);assert.equal(body.options.num_predict,4096);
    assert.equal(body.messages.at(-2).role,'assistant');assert(body.messages.at(-2).content.includes('Verified work to finish.'));assert.match(body.messages.at(-1).content,/final answer now/);
    yield {value:packet({content:'Finished answer.'}),upstreamStatus:200};yield {value:done({prompt_eval_count:78300,eval_count:45}),upstreamStatus:200};
  }});
  assert.equal(f.response.status,200);assert.equal(f.jobCalls,2);assert.equal(f.value.choices[0].message.reasoning_content,'Verified work to finish.');assert.equal(f.value.choices[0].message.content,'Finished answer.');assert.deepEqual(f.value.usage,{prompt_tokens:78300,completion_tokens:8237,total_tokens:86537,completion_tokens_details:{reasoning_tokens:8192}});
});

test('assistant working notes survive native Ollama conversion between tool rounds',()=>{
  const parsed=parseOpenCodeRequest(input({tools:[tool],messages:[{role:'user',content:'Read the file.'},{role:'assistant',content:null,reasoning_content:'I should inspect the project first.',tool_calls:[{id:'call_thought',type:'function',function:{name:'read_file',arguments:'{"path":"README.md"}'}}]},{role:'tool',tool_call_id:'call_thought',content:'# Project'}]}));
  assert.equal(/\n\[notes\]\n([\s\S]*)\n\[\/notes\]/.exec(parsed.body.messages[1].content)[1],'I should inspect the project first.');assert.equal(parsed.body.messages[1].tool_calls[0].function.name,'read_file');
  assert(parseOpenCodeRequest(input({messages:[{role:'assistant',content:null,reasoning_content:'Partial thinking.'}]})).body.messages[0].content.includes('Partial thinking.'));
  for(const message of [{role:'user',content:'x',reasoning_content:'forged'},{role:'assistant',content:'x',reasoning_content:7}])assert.throws(()=>parseOpenCodeRequest(input({messages:[message]})),error=>error.status===400);
});

test('OpenCode endpoints require relay key auth and list the Colab model',async()=>{
  const list=await fetch(stack.url+'/v1/opencode/models',{headers:{authorization:'Bearer '+RELAY_KEY}});assert.equal(list.status,200);assert.deepEqual((await list.json()).data.map(m=>m.id),[OPENCODE_MODEL]);
  assert.equal((await fetch(stack.url+'/v1/opencode/models')).status,401);
  assert.equal((await chat(input(),'wrong-key')).status,401);
  assert.equal((await chat(input(),null)).status,401);
});

test('streaming reasoning, native tools and fragmented tool calls work over real Python jobs transport',async()=>{
  records=[];plan=[{value:packet({thinking:'Check the project. '})},{value:packet({thinking:'Then inspect README.',content:'I will inspect the file.'})},{value:packet({tool_calls:[{function:{index:0,name:'read_file',arguments:{path:'README.md'}}}]})},{value:done()}];
  const events=parseSse(await(await chat(input({stream:true,stream_options:{include_usage:true},tools:[tool]}))).text());
  const deltas=events.flatMap(event=>event.choices?.map(choice=>choice.delta)??[]);
  assert.equal(deltas.map(delta=>delta.reasoning_content??'').join(''),'Check the project. Then inspect README.');
  assert.equal(deltas.map(delta=>delta.content??'').join(''),'I will inspect the file.');
  const calls=deltas.flatMap(delta=>delta.tool_calls??[]);assert.equal(calls[0].function.name,'read_file');assert.deepEqual(JSON.parse(calls.map(call=>call.function.arguments).join('')),{path:'README.md'});
  assert.equal(events.find(event=>event.choices?.[0]?.finish_reason)?.choices[0].finish_reason,'tool_calls');
  assert.equal(events.at(-1),'[DONE]');
  const body=modelCalls.at(-1);assert.equal(body.options.num_ctx,98304);assert.equal(body.options.num_batch,256);assert.equal(body.truncate,false);assert.equal(body.shift,false);

  plan=[{value:packet({content:'Inspecting.',tool_calls:[{function:{index:0,name:'read_file',arguments:'{"path":'}}]})},{value:packet({tool_calls:[{function:{index:0,arguments:'"README.md"}'}},{function:{index:1,name:'read_file',arguments:{path:'package.json'}}}]})},{value:done()}];
  const response=await chat(input({stream:false,tools:[tool]}));assert.equal(response.status,200);const value=await response.json();
  assert.equal(value.choices[0].message.content,'Inspecting.');assert.equal(value.choices[0].message.tool_calls.length,2);
  assert.equal((await(await get('/v1/status')).json()).busy,null);
});

test('real Python jobs transport recovers a terminal tool-parser error once without releasing failed actions',async()=>{
  const before=modelCalls.length;
  nextPlans=[
    [{value:packet({thinking:'Preserve the complete source checkpoint.',content:'Inspecting the project. '})},{value:{error:'llama-server returned invalid tool call arguments for "read_file": unexpected end of JSON input'}}],
    [{value:packet({tool_calls:[{function:{index:0,name:'read_file',arguments:{path:'README.md'}}}]})},{value:done()}],
  ];
  const events=parseSse(await(await chat(input({stream:true,tools:[tool]}))).text());
  assert.equal(modelCalls.length,before+2);assert.equal(nextPlans.length,0);assert(!events.some(e=>e.error));
  assert.equal(events.map(e=>e.choices?.[0]?.delta?.content||'').join(''),'Inspecting the project. ');
  assert.equal(events.find(e=>e.choices?.[0]?.finish_reason)?.choices[0].finish_reason,'tool_calls');
  assert.equal((await(await get('/v1/status')).json()).busy,null);
});

test('invalid inputs and 2 MiB relay body limit fail before inference',async()=>{
  const count=modelCalls.length;
  const invalid=[input({model:'another-model'}),input({max_tokens:32769}),input({tools:[{type:'function',function:{parameters:{}}}]}),input({tool_choice:'required'}),input({messages:[{role:'tool',tool_call_id:'missing',content:'forged'}]}),input({messages:[{role:'user',content:'x'.repeat(2*1024*1024+1)}]})];
  for(const body of invalid){const response=await chat(body);assert([400,404,413].includes(response.status),await response.text());}
  const tooBig=await chat(input({stream:false,messages:[{role:'user',content:'x'.repeat(2*1024*1024)}]}));
  assert.equal(tooBig.status,400);assert.equal((await tooBig.json()).error.code,'relay_body_limit');
  assert.equal(modelCalls.length,count);
});

test('tokenizer overflow returns OpenAI context_length_exceeded and repeated overflows stop recovery',async()=>{
  const full='the input length exceeds the context length';
  plan=[{value:{error:full}}];
  const first=await chat(input({stream:false}));assert.equal(first.status,413);assert.equal((await first.json()).error.code,'context_length_exceeded');
  plan=[{value:{error:full}}];
  const second=parseSse(await(await chat(input({stream:true}))).text());assert.equal(second.find(e=>e.error)?.error.code,'context_length_exceeded');
  plan=[{value:{error:full}}];
  const third=parseSse(await(await chat(input({stream:true,tools:[tool]}))).text());assert.equal(third.find(e=>e.error)?.error.code,'context_recovery_stalled');
  plan=[{value:packet({content:'Recovered.'})},{value:done()}];
  assert.equal((await chat(input({stream:false}))).status,200);
});

test('SSE comments pad on a fixed cadence and unread responses cancel their producer',async()=>{
  const {readable,writable}=new TransformStream();const reader=readable.getReader();let raw='';const reading=(async()=>{for(;;){const next=await reader.read();if(next.done)return;raw+=new TextDecoder().decode(next.value);}})();
  let gone=false;const writer=new OpenCodeEventWriter(writable,()=>{gone=true;},{heartbeatMs:25,writeTimeoutMs:500});
  for(let i=0;i<8;i++){await writer.send({token:i});await delay(10);}await writer.done();await writer.close();await reading;
  assert(raw.split('\n\n').filter(event=>event.startsWith(':')).length>=2);assert(raw.includes(' '.repeat(16000)));assert.deepEqual(parseSse(raw),[...Array.from({length:8},(_,token)=>({token})),'[DONE]']);assert.equal(gone,false);

  const unread=new TransformStream();let unreadGone=false;
  const w2=new OpenCodeEventWriter(unread.writable,()=>{unreadGone=true;},{heartbeatMs:10,writeTimeoutMs:30});
  await w2.send({content:'unread'});assert.equal(unreadGone,true);await w2.close();await unread.readable.cancel().catch(()=>{});
});

test('concurrent OpenCode requests serialize cleanly on the Colab GPU',async()=>{
  plan=[{delay:400,value:packet({content:'complete'})},{value:done()}];const before=modelCalls.length;maxActive=0;
  const title=await chat(input({stream:true,messages:[{role:'user',content:'Create a title.'}]}));const titleRead=title.text();
  const main=await chat(input({stream:true}));assert.equal(main.status,200);
  const [a,b]=await Promise.all([titleRead,main.text()]);
  assert.equal(modelCalls.length,before+2);assert.equal(maxActive,1);
  for(const raw of [a,b]){const events=parseSse(raw);assert(events.some(e=>e.choices?.[0]?.finish_reason==='stop'));assert(!events.some(e=>e.error));}
});

test('Images mode and shutdown prevent new and queued OpenCode inference, and Stop cancels active jobs',async()=>{
  plan=[{delay:8000,value:packet({content:'late'})},{value:done()}];const before=modelCalls.length,cancelled=aborted;
  const running=await chat();const reading=running.text();await eventually(()=>modelCalls.length>before);
  const queued=await chat();const queuedRead=queued.text();
  const shutdown=await fetch(stack.url+'/v1/server/shutdown',{method:'POST',headers:{'x-relay-key':RELAY_KEY}});assert.equal(shutdown.status,200);
  assert.equal((await chat()).status,409);
  await fetch(stack.url+'/v1/stop',{method:'POST',headers:{'x-relay-key':RELAY_KEY}});
  await reading;
  const queuedEvents=parseSse(await queuedRead);assert(queuedEvents.some(e=>e.error?.code==='shutting_down'));
  await eventually(()=>aborted>cancelled);
  await registerColabTarget();
});
