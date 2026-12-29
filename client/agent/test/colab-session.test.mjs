import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RELAY_ORIGIN,colabStatusView,validateRelayKey,validColabUrl,validateColabSession,connectColabSession,requestColabShutdown} from '../colab-session.mjs';

const KEY='synthetic-colab-relay-key-0123456789';

test('relay keys and Colab URLs are validated strictly',()=>{
  assert.equal(validateRelayKey('  '+KEY+'  '),KEY);
  for(const bad of ['',null,123,'short-key','has spaces in key','x'.repeat(5000)])assert.throws(()=>validateRelayKey(bad));
  assert.equal(validColabUrl('https://colab.research.google.com/drive/1ABC'),'https://colab.research.google.com/drive/1ABC');
  for(const bad of ['','http://colab.research.google.com/drive/1','https://evil.example/drive/1','https://user:pass@colab.research.google.com/drive/1',null])assert.equal(validColabUrl(bad),null);
});

test('validateColabSession requires the configured relay origin and colab host',()=>{
  const session=validateColabSession({relay:RELAY_ORIGIN,host:'colab',key:KEY,num_ctx:65536,num_batch:256,model_size:'27B',quant:'Q4_K_P',colab_url:'https://colab.research.google.com/drive/1ABC'});
  assert.deepEqual(session,{relay:RELAY_ORIGIN,host:'colab',key:KEY,num_ctx:65536,num_batch:256,model_size:'27B',quant:'Q4_K_P',colab_url:'https://colab.research.google.com/drive/1ABC'});
  for(const bad of [
    null,
    {relay:'https://other.invalid',host:'colab',key:KEY},
    {relay:RELAY_ORIGIN,host:'other',key:KEY},
    {relay:RELAY_ORIGIN,host:'colab',key:'short'},
  ])assert.throws(()=>validateColabSession(bad));
  const defaults=validateColabSession({relay:RELAY_ORIGIN,host:'colab',key:KEY,colab_url:'https://evil.invalid/'});
  assert.equal(defaults.num_ctx,32768);assert.equal(defaults.num_batch,128);assert.equal(defaults.colab_url,'https://colab.research.google.com/');
  const large=validateColabSession({relay:RELAY_ORIGIN,host:'colab',key:KEY,model_size:'120B'});
  assert.equal(large.model_size,'120B');
});

test('connectColabSession and colabStatusView isolate Colab metadata when Cloud API is active',async()=>{
  const cloudOnly={
    server:'ready',active_backend:'cloud',colab_server:'unregistered',colab_target:null,
    num_ctx:262144,model_size:'763B',quant:'Cloud API',model_name:'DeepSeek V4.1',
    colab_url:'https://colab.research.google.com/drive/1CLOUD',
  };
  const offlineView=colabStatusView(cloudOnly);
  assert.equal(offlineView.server,'unregistered');
  assert.equal(offlineView.num_ctx,undefined);
  assert.equal(offlineView.model_size,undefined);
  const offRes=await connectColabSession({key:KEY,fetcher:async()=>new Response(JSON.stringify(cloudOnly),{status:200})});
  assert.equal(offRes.session.num_ctx,32768);
  assert.equal(offRes.session.model_size,'');
  assert.equal(offRes.session.quant,'');

  const bothUp={
    ...cloudOnly,
    colab_server:'ready',
    colab_target:{num_ctx:131072,num_batch:256,model_size:'30B',model_name:'Muse Glimmer 1.5 30B',quant:'IQ4_XS'},
  };
  const upView=colabStatusView(bothUp);
  assert.equal(upView.server,'ready');
  const upRes=await connectColabSession({key:KEY,fetcher:async()=>new Response(JSON.stringify(bothUp),{status:200})});
  assert.equal(upRes.session.num_ctx,131072);
  assert.equal(upRes.session.num_batch,256);
  assert.equal(upRes.session.model_size,'30B');
  assert.equal(upRes.session.model_name,'Muse Glimmer 1.5 30B');
  assert.equal(upRes.session.quant,'IQ4_XS');
});

test('connectColabSession verifies the key against /v1/status and returns Colab metadata',async()=>{
  const calls=[];
  const fetcher=async(url,options)=>{
    calls.push({url,options});
    return new Response(JSON.stringify({server:'ready',host:'colab',num_ctx:98304,num_batch:256,model_size:'27B',quant:'Q5_K_P',colab_url:'https://colab.research.google.com/drive/1XYZ'}),{status:200,headers:{'content-type':'application/json'}});
  };
  const {session,status}=await connectColabSession({key:KEY,fetcher});
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,RELAY_ORIGIN+'/v1/status');
  assert.equal(calls[0].options.headers['x-relay-key'],KEY);
  assert.equal(calls[0].options.redirect,'error');
  assert.equal(status.server,'ready');
  assert.equal(session.num_ctx,98304);assert.equal(session.model_size,'27B');assert.equal(session.quant,'Q5_K_P');

  await assert.rejects(connectColabSession({key:KEY,fetcher:async()=>new Response('{}',{status:401})}),error=>error.status===401&&error.code==='unauthorized'&&!error.message.includes(KEY));
});

test('requestColabShutdown posts only to the configured relay shutdown endpoint',async()=>{
  const session=validateColabSession({relay:RELAY_ORIGIN,host:'colab',key:KEY});
  const calls=[];
  const result=await requestColabShutdown(session,{fetcher:async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify({ok:true,shutdown:'requested'}),{status:200});}});
  assert.equal(result.ok,true);
  assert.equal(calls[0].url,RELAY_ORIGIN+'/v1/server/shutdown');
  assert.equal(calls[0].options.method,'POST');
  assert.equal(calls[0].options.headers['x-relay-key'],KEY);
  assert.equal(calls[0].options.redirect,'error');
});
