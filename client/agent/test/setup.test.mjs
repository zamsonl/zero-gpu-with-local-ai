import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {EventEmitter} from 'node:events';
import {createSetupController,startSetupServer,safeSetupText,windowsArgument} from '../setup.mjs';

const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function fixture(extra={}){
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'qwen-setup-test-'));
  const done=deferred();let calls=0,shutdown=0,dependencies;
  const controller=await createSetupController({
    preferenceFile:path.join(directory,'prefs.json'),
    hasRememberedKey:async()=>true,
    openFolder:async p=>p,
    launch:async(args,deps)=>{
      calls++;dependencies=deps;
      deps.onProgress({stage:'loading',source:'notebook',state:'running',detail:'Loading Qwen on Colab GPU.',percent:40});
      return {session:{relay:'https://relay.invalid',host:'colab',key:'synthetic-relay-key-0123456789',num_ctx:65536,model_size:'27B',quant:'Q4_K_P',colab_url:'https://colab.research.google.com/drive/1EXAMPLE'},done:done.promise,close:async()=>{shutdown++;done.resolve({code:0});}};
    },
    ...extra,
  });
  return {
    controller,directory,done,
    get calls(){return calls;},get shutdown(){return shutdown;},get dependencies(){return dependencies;},
    async close(){
      done.resolve({code:0});await controller.close();
      const target=path.resolve(directory);
      assert(target.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(target).startsWith('qwen-setup-test-'));
      await fs.rm(target,{recursive:true,force:true});
    },
  };
}
const choices={folder:'C:/example/project',installConsent:true,browser:true,rememberKey:true};

test('GUI requires a relay key when none is remembered and clears key from input and snapshots',async()=>{
  const f=await fixture({hasRememberedKey:async()=>false});
  try{
    assert.throws(()=>f.controller.start({...choices}),e=>e.code==='key_required');
    assert.equal(f.calls,0);
    const key='synthetic_relay_key_01234567890123456789';
    const input={...choices,relayKey:key};
    f.controller.start(input);
    assert.equal(input.relayKey,'');
    await new Promise(r=>setTimeout(r,20));
    assert.equal(f.calls,1);
    assert.equal(f.controller.snapshot().phase,'ready');
    assert(!JSON.stringify(f.controller.snapshot()).includes(key));
    assert.equal(await f.dependencies.promptKey(),'','relay key reference is cleared after launch');
  }finally{await f.close();}
});

test('actual phase updates remain visible and running requires terminal acknowledgement',async()=>{
  const f=await fixture();
  try{
    f.controller.start({...choices});
    await new Promise(r=>setTimeout(r,20));
    assert.equal(f.controller.snapshot().phase,'ready');
    assert.equal(f.controller.snapshot().modelInfo.size,'27B');
    f.controller.terminalStarted();
    assert.equal(f.controller.snapshot().phase,'running');
    assert(f.controller.snapshot().detail.includes('close this setup window'));
    assert.throws(()=>f.controller.start({...choices}),e=>e.code==='setup_busy');
    await f.controller.cancel();await f.controller.work;
    assert.equal(f.shutdown,1);assert.equal(f.controller.snapshot().phase,'stopped');
  }finally{await f.close();}
});

test('cancelling before launch finishes still closes its confirmed session',async()=>{
  const boot=deferred(),end=deferred();let signal,shutdown=0;
  const f=await fixture({launch:async(_args,deps)=>{signal=deps.signal;await boot.promise;return {done:end.promise,close:async()=>{shutdown++;end.resolve({code:0});}};}});
  try{
    f.controller.start({...choices});await new Promise(r=>setTimeout(r,10));
    await f.controller.cancel();assert(signal.aborted);
    boot.resolve();await f.controller.work;
    assert.equal(shutdown,1);assert.equal(f.controller.snapshot().phase,'stopped');
  }finally{boot.resolve();end.resolve({code:0});await f.close();}
});

test('closing setup cancels an owned folder dialog without changing its folder',async()=>{
  const started=deferred();
  const f=await fixture({chooseFolder:async({signal})=>{started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));return null;}});
  try{
    const picking=f.controller.folder();await started.promise;
    assert.throws(()=>f.controller.start({...choices}),e=>e.code==='setup_busy');
    await f.controller.cancel();assert.deepEqual(await picking,{folder:'',cancelled:true});
  }finally{await f.close();}
});

test('events bound output and remove hex secrets, terminal controls and model tunnel URLs',async()=>{
  assert.equal(safeSetupText('a'.repeat(64)+' https://private.trycloudflare.com/path\x00'),'[redacted] [private model connection]');
  const f=await fixture();
  try{
    f.controller.start({...choices});await new Promise(r=>setTimeout(r,10));
    for(let i=0;i<400;i++)f.dependencies.onProgress({stage:'downloading',state:'running',detail:'chunk '+i});
    const s=f.controller.snapshot();assert.equal(s.events.length,180);assert.equal(s.events.at(-1).text,'chunk 399');
  }finally{await f.close();}
});

test('loopback APIs require exact origin and capability and support open-colab, forget-key and shutdown-colab',async()=>{
  let opened=0,forgot=0;
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'qwen-setup-test-'));
  const local=await startSetupServer({controllerDependencies:{preferenceFile:path.join(directory,'prefs.json'),hasRememberedKey:async()=>false,openColabPage:async()=>{opened++;return true;},forgetKey:async()=>{forgot++;return true;}}});
  try{
    const req=(route,options={})=>fetch(local.origin+route,options);
    const auth={authorization:'Bearer '+local.capability,'content-type':'application/json'};
    assert.equal((await req('/api/state')).status,401);
    assert.equal((await req('/api/state',{headers:{authorization:'Bearer '+local.capability,origin:'https://other.invalid'}})).status,403);
    const state=await req('/api/state',{headers:{authorization:'Bearer '+local.capability}});
    assert.equal(state.status,200);assert.equal((await state.json()).rememberedKey,false);
    assert.equal((await req('/api/open-colab',{method:'POST',headers:auth,body:'{}'})).status,200);assert.equal(opened,1);
    assert.equal((await req('/api/forget-key',{method:'POST',headers:auth,body:'{}'})).status,200);assert.equal(forgot,1);
    assert.equal((await req('/api/shutdown-colab',{method:'POST',headers:auth,body:'{}'})).status,409);
  }finally{await local.close();await fs.rm(directory,{recursive:true,force:true});}
});

test('terminal handoff is one-use, separate from UI authority, and disappears when its owner exits',async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'qwen-setup-test-'));let handoff,child;const end=deferred();
  const local=await startSetupServer({spawnTerminalHost:options=>{handoff=options;child=new EventEmitter();return child;},controllerDependencies:{preferenceFile:path.join(directory,'prefs.json'),hasRememberedKey:async()=>true,launch:async(_args,deps)=>{deps.spawnProcess(process.execPath,['--version'],{env:{QWEN_AGENT_RELAY_KEY:'private-relay-fixture'},cwd:directory,title:'Window title fixture'});return {done:end.promise,close:async()=>end.resolve({code:0})};}}});
  try{
    local.controller.start({...choices,folder:directory});await new Promise(r=>setTimeout(r,20));
    const get=()=>fetch(local.origin+'/terminal/bootstrap',{headers:{authorization:'Bearer '+handoff.capability}});
    assert.equal((await fetch(local.origin+'/terminal/bootstrap',{headers:{authorization:'Bearer '+local.capability}})).status,401);
    const first=await get();assert.equal(first.status,200);
    const handed=await first.json();assert.equal(handed.env.QWEN_AGENT_RELAY_KEY,'private-relay-fixture');assert.equal(handed.title,'Window title fixture');
    assert.equal((await get()).status,409);assert(!JSON.stringify(local.controller.snapshot()).includes('private-relay-fixture'));
    child.emit('close',0);assert.equal((await get()).status,401);
  }finally{end.resolve({code:0});await local.close();await fs.rm(directory,{recursive:true,force:true});}
});

test('declined local installation gives a specific remedy without opening OpenCode',async()=>{
  let launched=0;
  const f=await fixture({launch:async(_args,deps)=>{const accepted=await deps.askSetup('Install the missing reviewed local tools: OpenCode and Playwright?');if(!accepted)return null;launched++;}});
  try{
    f.controller.start({...choices,installConsent:false});await f.controller.work;
    assert.equal(launched,0);assert.equal(f.controller.snapshot().phase,'stopped');
    assert.match(f.controller.snapshot().detail,/Allow installing missing local tools/);
  }finally{await f.close();}
});

test('continuing the last conversation is an explicit, remembered choice passed to the launcher',async()=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'qwen-setup-test-'));const seen=[];
  const start=async extra=>{
    const end=deferred();
    const local=await startSetupServer({controllerDependencies:{preferenceFile:path.join(directory,'prefs.json'),hasRememberedKey:async()=>true,launch:async args=>{seen.push(args);return {done:end.promise,close:async()=>end.resolve({code:0})};}}});
    try{const before=local.controller.snapshot().resume,count=seen.length;local.controller.start({...choices,folder:directory,...extra});for(let i=0;i<200&&seen.length===count;i++)await new Promise(r=>setTimeout(r,10));assert.equal(seen.length,count+1);return before;}
    finally{end.resolve({code:0});await local.close();}
  };
  try{
    assert.equal(await start({}),false);assert(!seen[0].includes('--continue'));
    await start({resume:true});assert(seen[1].includes('--continue'));
    assert.equal(await start({resume:true}),true);
    await start({resume:'yes'});assert(!seen[3].includes('--continue'));
  }finally{await fs.rm(directory,{recursive:true,force:true});}
});

test('native Windows argument quoting preserves spaces and trailing backslashes',()=>{
  assert.equal(windowsArgument('C:\\Some folder\\'),'"C:\\Some folder\\\\"');
  assert.equal(windowsArgument('a"b'),'"a\\"b"');
});
