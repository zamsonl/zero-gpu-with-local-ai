import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {colabCloudConfig,colabCloudRequest} from '../cloud.mjs';
import {startLocalServer} from '../server.mjs';
import {RELAY_ORIGIN as SERVICE} from '../deployment.mjs';

const KEY='dummy-colab-helper-secret-01234567890123456789';
const config=()=>({relay:SERVICE,key:KEY,host:'colab',colab_url:'https://colab.research.google.com/drive/1EXAMPLE'});
const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}});
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};
const workspace=()=>({root:'owned-synthetic-project',listPage:async()=>({entries:[],truncated:false}),read:async()=>({path:'file.txt',content:'synthetic',hash:'dummy'})});
const headers=local=>({authorization:'Bearer '+local.token,'content-type':'application/json'});
const post=(local,path,body={})=>fetch(local.origin+'/api/'+path,{method:'POST',headers:headers(local),body:JSON.stringify(body)});
async function until(predicate){for(let i=0;i<200;i++){if(predicate())return;await delay(5);}throw new Error('Expected synthetic state did not arrive.');}

test('colabCloudRequest rejects wrong origins, hosts, keys and unsupported paths before fetch',async()=>{
  let calls=0;const fetcher=async()=>{calls++;return json({server:'ready'});};
  assert.equal(colabCloudConfig({}),null);
  for(const bad of [
    {...config(),relay:'https://elsewhere.invalid'},
    {...config(),relay:SERVICE+'/extra'},
    {...config(),host:'other'},
    {...config(),key:'short'},
  ])await assert.rejects(colabCloudRequest(bad,'/v1/status',{fetcher}));
  await assert.rejects(colabCloudRequest(config(),'/v1/chats',{fetcher}));
  assert.equal(calls,0);
});

test('Colab status, log and shutdown forward only the relay key without redirects',async()=>{
  const calls=[];const fetcher=async(url,options)=>{calls.push({url,options});return json({ok:true,server:'ready'});};
  await colabCloudRequest(config(),'/v1/status',{fetcher});
  await colabCloudRequest(config(),'/v1/server/log',{fetcher});
  await colabCloudRequest(config(),'/v1/server/shutdown',{fetcher});
  assert.deepEqual(calls.map(c=>[c.url,c.options.method]),[
    [SERVICE+'/v1/status','GET'],
    [SERVICE+'/v1/server/log','GET'],
    [SERVICE+'/v1/server/shutdown','POST'],
  ]);
  assert(calls.every(c=>c.options.headers['x-relay-key']===KEY));
  assert(calls.every(c=>c.options.redirect==='error'));
  assert.equal(calls[0].options.body,undefined);
  assert.equal(calls[2].options.body,'{}');
});

test('server rejects tasks while the Colab notebook is still loading',async t=>{
  let inferences=0;const calls=[];
  const local=await startLocalServer({workspace:workspace(),config:config(),infer:async()=>{inferences++;return {action:'answer',message:'Done'};},cloudFetch:async url=>{calls.push(url);return json({server:'unregistered',boot:{detail:'Loading Qwen on Colab GPU'}});}});
  t.after(()=>local.close());
  const response=await post(local,'task',{task:'Wait for Colab'});
  assert.equal(response.status,400);assert.match((await response.json()).error,/not ready/);
  assert.equal(inferences,0);assert(calls.every(url=>url.startsWith(SERVICE+'/v1/')));
});

test('server treats offline Colab as not ready even when Cloud API backend reports ready',async t=>{
  let inferences=0;
  const local=await startLocalServer({
    workspace:workspace(),
    config:config(),
    infer:async()=>{inferences++;return {action:'answer',message:'Done'};},
    cloudFetch:async()=>json({server:'ready',active_backend:'cloud',colab_server:'unregistered',colab_target:null,num_ctx:262144,model_size:'763B'}),
  });
  t.after(()=>local.close());
  await fetch(local.origin+'/api/cloud/status',{headers:headers(local)});
  const state=await(await fetch(local.origin+'/api/state',{headers:headers(local)})).json();
  assert.equal(state.cloud.server,'unregistered');
  const response=await post(local,'task',{task:'Needs Colab'});
  assert.equal(response.status,400);
  assert.match((await response.json()).error,/not ready/);
  assert.equal(inferences,0);
});

test('local browser state exposes Colab status without leaking the relay key',async t=>{
  const local=await startLocalServer({workspace:workspace(),config:config(),infer:async()=>({action:'answer',message:'Done'}),cloudFetch:async()=>json({server:'ready',model_size:'27B',quant:'Q4_K_P',num_ctx:65536})});
  t.after(()=>local.close());
  await fetch(local.origin+'/api/cloud/status',{headers:headers(local)});
  const response=await fetch(local.origin+'/api/state',{headers:headers(local)});const text=await response.text();const state=JSON.parse(text);
  assert.equal(state.cloud.host,'colab');assert.equal(state.cloud.server,'ready');
  assert(!text.includes(KEY));assert(!text.includes('x-relay-key'));
});

test('a stale readiness poll cannot reverse Colab shutdown or allow a new inference',async t=>{
  const statusStarted=deferred(),oldStatus=deferred();let inferences=0;const calls=[];
  const local=await startLocalServer({workspace:workspace(),config:config(),infer:async()=>{inferences++;return {action:'answer',message:'Done'};},cloudFetch:async(url,options)=>{
    calls.push({url,method:options.method});
    if(url.endsWith('/shutdown'))return json({ok:true,shutdown:'requested'});
    if(calls.filter(c=>c.url.endsWith('/status')).length===1){statusStarted.resolve();return oldStatus.promise;}
    return json({server:'ready',shutting_down:false});
  }});
  t.after(async()=>{oldStatus.resolve(json({server:'ready',shutting_down:false}));await local.close();});
  await fetch(local.origin+'/api/state',{headers:headers(local)});await statusStarted.promise;
  assert.equal((await post(local,'cloud/shutdown')).status,200);
  oldStatus.resolve(json({server:'ready',shutting_down:false}));await delay(10);
  const state=await(await fetch(local.origin+'/api/state',{headers:headers(local)})).json();
  assert.equal(state.cloud.shutting_down,true);
  const task=await post(local,'task',{task:'Must not run during shutdown'});assert.notEqual(task.status,202);assert.equal(inferences,0);
  const shutdowns=calls.filter(c=>c.url.endsWith('/shutdown'));assert.equal(shutdowns.length,1);assert.equal(shutdowns[0].url,SERVICE+'/v1/server/shutdown');
});

test('Stop during readiness preflight cannot launch an inference afterward',async t=>{
  const checking=deferred(),ready=deferred();let inferences=0;
  const local=await startLocalServer({workspace:workspace(),config:config(),infer:async()=>{inferences++;return {action:'answer',message:'Done'};},cloudFetch:async()=>{checking.resolve();return ready.promise;}});
  t.after(async()=>{ready.resolve(json({server:'ready'}));await local.close();});
  const task=post(local,'task',{task:'Cancel while checking readiness'});await checking.promise;
  assert.equal((await post(local,'stop')).status,200);ready.resolve(json({server:'ready'}));
  assert.notEqual((await task).status,202);assert.equal(inferences,0);
});

test('a ready Colab notebook can run a task and retry an unconfirmed shutdown while staying blocked',async t=>{
  let inferences=0,attempts=0;
  const local=await startLocalServer({workspace:workspace(),config:config(),infer:async()=>{inferences++;return {action:'answer',message:'Colab synthetic result'};},cloudFetch:async url=>{
    if(url.endsWith('/shutdown')){attempts++;if(attempts===1)throw new Error('Dropped ack');return json({ok:true});}
    return json({server:'ready',shutting_down:false});
  }});
  t.after(()=>local.close());
  assert.equal((await post(local,'task',{task:'A Colab task'})).status,202);await until(()=>!local.engine.busy);
  assert.equal(inferences,1);assert.equal(local.engine.phase,'Task finished');
  assert.equal((await post(local,'cloud/shutdown')).status,400);
  const state=await(await fetch(local.origin+'/api/state',{headers:headers(local)})).json();
  assert.equal(state.cloud.shutting_down,true);assert.equal(state.cloud.shutdown_acknowledged,false);assert(state.cloud.shutdown_error);
  assert.notEqual((await post(local,'task',{task:'Blocked'})).status,202);
  assert.equal((await post(local,'cloud/shutdown')).status,200);assert.equal(attempts,2);assert.equal(inferences,1);
});
