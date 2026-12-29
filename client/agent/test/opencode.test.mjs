import assert from 'node:assert/strict';
import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {RELAY_ORIGIN} from '../colab-session.mjs';
import {createOpenCodeConfig,createOpenCodeRuntime,cleanChildEnvironment,isolatedEnvironment,assertNoManagedOpenCode,initializeThinkingVisibility,OPEN_CODE_REQUEST_TIMEOUT_MS,OPEN_CODE_TRANSPORT_TIMEOUT_MS,MODEL,MODEL_ID,PROVIDER_ID,RELAY_KEY_ENV,OPENCODE_VERSION} from '../opencode-config.mjs';
import {launchOpenCode,parseOpenCodeOptions,installLocalTools,waitForColabReady,chooseBrowserChannel,browserRuntimeAvailable,openColabNotebookPage,confirmSetupStep,hasSavedConversation} from '../opencode.mjs';

const KEY='synthetic-colab-relay-key-123456789012345';
const session=(extra={})=>({relay:RELAY_ORIGIN,host:'colab',key:KEY,num_ctx:98304,num_batch:256,model_size:'27B',quant:'Q5_K_P',colab_url:'https://colab.research.google.com/drive/1EXAMPLE',...extra});
const deferred=()=>{let resolve;const promise=new Promise(done=>resolve=done);return {promise,resolve};};

test('the generated config targets Colab Qwen for every AI role and adapts context/output limits',()=>{
  const own=session(),config=createOpenCodeConfig(own);
  assert.equal(config.model,MODEL);assert.equal(config.small_model,MODEL);
  assert.deepEqual(config.enabled_providers,[PROVIDER_ID]);assert.deepEqual(Object.keys(config.provider),[PROVIDER_ID]);
  const provider=config.provider[PROVIDER_ID];assert.equal(provider.npm,'@ai-sdk/openai-compatible');
  assert.equal(provider.options.baseURL,own.relay+'/v1/opencode');assert.equal(provider.options.apiKey,'{env:'+RELAY_KEY_ENV+'}');
  assert.deepEqual(Object.keys(provider.models),[MODEL_ID]);
  assert.deepEqual(provider.models[MODEL_ID].limit,{context:98304,input:98304,output:32768});
  assert.deepEqual(config.compaction,{auto:true,prune:false,reserved:12288,preserve_recent_tokens:16384,tail_turns:2});
  assert(config.agent.compaction.prompt.includes('later corrections'));assert(config.agent.compaction.prompt.includes('commands and test results'));
  assert.equal(provider.models[MODEL_ID].tool_call,true);assert.equal(provider.models[MODEL_ID].attachment,false);
  assert.equal(provider.models[MODEL_ID].reasoning,true);assert.deepEqual(provider.models[MODEL_ID].interleaved,{field:'reasoning_content'});
  assert.equal(provider.models[MODEL_ID].options.reasoningEffort,'medium');assert.equal(OPEN_CODE_REQUEST_TIMEOUT_MS,2*60*60*1000);
  assert.equal(provider.models[MODEL_ID].name,'Qwen 27B Q5_K_P · Ctrl+T: thinking mode');
  assert.deepEqual(provider.models[MODEL_ID].variants,{fast:{reasoningEffort:'none'},light:{reasoningEffort:'low'},normal:{reasoningEffort:'medium'},deep:{reasoningEffort:'high'}});
  assert.equal(OPEN_CODE_TRANSPORT_TIMEOUT_MS,OPEN_CODE_REQUEST_TIMEOUT_MS+30_000);assert.equal(provider.options.timeout,OPEN_CODE_TRANSPORT_TIMEOUT_MS);
  for(const name of ['build','plan','general','explore','title','summary','compaction'])assert.equal(config.agent[name].model,MODEL);
  for(const name of ['title','summary','compaction'])assert.equal(config.agent[name].reasoningEffort,'none');
  for(const name of ['build','plan','general','explore'])assert.equal(config.agent[name].reasoningEffort,undefined);
  assert.equal(config.permission.read['*.dev.vars'],'deny');assert.equal(config.permission.edit['*.dpapi.json'],'deny');assert.equal(config.share,'disabled');assert.equal(config.experimental.openTelemetry,false);
  assert(!JSON.stringify(config).includes(own.key));

  // T4 9B 32K context scales output and compaction bounds automatically.
  const t4=createOpenCodeConfig(session({num_ctx:32768,num_batch:128,model_size:'9B',quant:'Q6_K'}));
  assert.deepEqual(t4.provider[PROVIDER_ID].models[MODEL_ID].limit,{context:32768,input:32768,output:16384});
  assert.equal(t4.provider[PROVIDER_ID].models[MODEL_ID].name,'Qwen 9B Q6_K · Ctrl+T: thinking mode');
  assert.equal(t4.compaction.reserved,6144);
  assert.throws(()=>createOpenCodeConfig({...own,relay:'https://evil.invalid'}));
});

test('reasoning visibility migrates once inside the private Qwen namespace and preserves unrelated preferences',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qwen-thinking-ui-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const state=path.join(root,'state');const first=await initializeThinkingVisibility(state);
  let kv=JSON.parse(await fs.readFile(first.file,'utf8'));assert.equal(kv.thinking_mode,'show');assert.equal(kv.qwen_thinking_visibility_version,1);assert.equal(first.changed,true);
  kv={...kv,thinking_mode:'hide',sidebar:'auto'};await fs.writeFile(first.file,JSON.stringify(kv));
  assert.equal((await initializeThinkingVisibility(state)).changed,false);assert.deepEqual(JSON.parse(await fs.readFile(first.file,'utf8')),kv);
  await fs.writeFile(first.file,JSON.stringify({thinking_mode:'hide',sidebar:'show',other_preference:true}));
  await initializeThinkingVisibility(state);kv=JSON.parse(await fs.readFile(first.file,'utf8'));
  assert.equal(kv.thinking_mode,'show');assert.equal(kv.sidebar,'show');assert.equal(kv.other_preference,true);
  const other=path.join(root,'unrelated-global','kv.json');await fs.mkdir(path.dirname(other),{recursive:true});await fs.writeFile(other,'{"thinking_mode":"hide"}');
  await initializeThinkingVisibility(state);assert.equal(await fs.readFile(other,'utf8'),'{"thinking_mode":"hide"}');
});

test('invalid isolated UI preference data is rejected rather than overwriting existing data',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qwen-thinking-invalid-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const directory=path.join(root,'opencode');await fs.mkdir(directory);const file=path.join(directory,'kv.json');
  for(const content of ['broken json','[]','null','x'.repeat(65537)]){await fs.writeFile(file,content);await assert.rejects(initializeThinkingVisibility(root),/isolated Qwen UI preferences/);assert.equal(await fs.readFile(file,'utf8'),content);}
});

test('permissions require changes, shell and browser approval and deny credentials and external search services',()=>{
  const p=createOpenCodeConfig(session(),{privatePaths:['C:\\private\\key.txt']}).permission;
  for(const name of ['*','edit','write','patch','bash','webfetch','external_directory','playwright_*'])assert.equal(typeof p[name]==='object'?p[name]['*']:p[name],'ask');
  assert.equal(p.read['*'],'allow');assert.equal(p.read['*.env'],'deny');assert.equal(p.read['*.env.*'],'deny');
  assert.equal(p.read['*/.ssh/*'],'deny');assert.equal(p.read['*.dpapi.json'],'deny');
  assert.equal(p.read['C:\\private\\key.txt'],'deny');assert.equal(p.read['C:/private/key.txt'],'deny');
  for(const name of ['websearch','codesearch','playwright_browser_evaluate','playwright_browser_run_code','playwright_browser_file_upload','playwright_browser_drop'])assert.equal(p[name],'deny');
});

test('runtime environment excludes inherited providers, credentials, browser profiles, telemetry and approval overrides',()=>{
  const source={PATH:'safe-path',SystemRoot:'C:\\Windows',HOME:'real-home',QWEN_RELAY_KEY:KEY,OPENAI_API_KEY:'other-ai-key',ANTHROPIC_AUTH_TOKEN:'other',OPENCODE_PERMISSION:'allow',OPENCODE_CONFIG:'owner.json',OPENCODE_CONFIG_CONTENT:'{}',OPENCODE_TEST_MANAGED_CONFIG_DIR:'bypass',PLAYWRIGHT_MCP_CDP_ENDPOINT:'http://shared-profile',OTEL_EXPORTER_OTLP_ENDPOINT:'http://collector'};
  assert.deepEqual(cleanChildEnvironment(source),{PATH:'safe-path',SystemRoot:'C:\\Windows',HOME:'real-home'});
  const env=isolatedEnvironment('temporary-run',createOpenCodeConfig(session()),session().key,source);
  assert.equal(env[RELAY_KEY_ENV],session().key);assert.equal(env.OPENCODE_PERMISSION,undefined);
  assert.equal(env.OPENCODE_TEST_MANAGED_CONFIG_DIR,undefined);assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG,'true');
  assert.equal(env.OPENCODE_TEST_HOME,path.join('temporary-run','home'));assert.equal(env.OPENCODE_PURE,'true');
  assert.equal(env.OPENCODE_DISABLE_MODELS_FETCH,'true');assert.equal(source.QWEN_RELAY_KEY,KEY);
});

test('ephemeral config has no secret, history persists and browser uses installed isolated local MCP',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'opencode-runtime-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const project=path.join(root,'project');await fs.mkdir(project);await fs.writeFile(path.join(root,'key.txt'),KEY);
  const own=session();const credentialFile=path.join(project,'.qwen','relay-key.dpapi.json');
  const options={baseDirectory:root,stateDirectory:path.join(root,'history'),projectFolder:project,browserEntry:path.join(root,'installed','cli.js'),keyFile:path.join(root,'key.txt'),credentialFile,sourceEnvironment:{PATH:process.env.PATH,PLAYWRIGHT_MCP_STORAGE_STATE:'shared.json'}};
  const runtime=await createOpenCodeRuntime(own,options);
  const raw=await fs.readFile(path.join(runtime.directory,'opencode.json'),'utf8');
  assert(!raw.includes(own.key));
  const mcp=runtime.config.mcp.playwright;assert.deepEqual(mcp.command.slice(0,2),[process.execPath,path.join(root,'installed','cli.js')]);
  assert(mcp.command.includes('--isolated'));assert(mcp.command.includes('--no-webmcp'));assert(!mcp.command.includes('npx'));
  assert(mcp.command.includes('--sandbox'));assert(!mcp.command.includes('--no-sandbox'));
  for(const forbidden of ['--cdp-endpoint','--extension','--storage-state','--user-data-dir'])assert(!mcp.command.includes(forbidden));
  assert.equal(mcp.environment[RELAY_KEY_ENV],'');assert.equal(runtime.env.PLAYWRIGHT_MCP_STORAGE_STATE,undefined);
  assert.equal(runtime.config.permission.read[path.relative(project,path.join(root,'key.txt'))],'deny');
  assert.equal(runtime.config.permission.read[credentialFile],'deny');assert.equal(runtime.config.permission.edit[credentialFile],'deny');
  const saved=path.join(runtime.env.XDG_DATA_HOME,'synthetic-history.txt');await fs.writeFile(saved,'keep local conversation');
  await runtime.cleanup();await runtime.cleanup();assert.equal(runtime.env[RELAY_KEY_ENV],undefined);await assert.rejects(fs.stat(runtime.directory),{code:'ENOENT'});
  assert.equal(await fs.readFile(saved,'utf8'),'keep local conversation');
  const again=await createOpenCodeRuntime(own,options);
  assert.equal(again.historyDirectory,runtime.historyDirectory);await again.cleanup();
});

test('managed policy files fail closed using existence checks before reading any account config',async()=>{
  const checked=[];
  await assert.rejects(assertNoManagedOpenCode({platform:'win32',env:{ProgramData:'C:\\ProgramData'},exists:async file=>{checked.push(file);return file.endsWith('opencode.jsonc');}}),/Managed OpenCode/);
  assert.equal(checked.length,2);assert(checked.every(file=>file.includes('ProgramData')));
  await assertNoManagedOpenCode({platform:'linux',exists:async()=>false});
});

function fixture(){
  const calls=[],logs=[],own=session(),child=new EventEmitter();child.pid=12345;child.exitCode=null;
  let shutdown=0,cleanup=0,terminated=0,spawned;
  const deps={
    log:value=>logs.push(value),openFolder:async()=>{calls.push('folder');return 'selected-project';},
    loadSavedKey:async()=>null,saveSavedKey:async()=>({protected:true}),forgetSavedKey:async()=>false,secureStorageAvailable:()=>true,
    checkManaged:async()=>{calls.push('managed');},resolveCLI:async()=>{calls.push('cli');return {command:'installed-opencode',args:[]};},
    promptKey:async()=>{calls.push('key');return KEY;},
    connectSession:async value=>{calls.push('connect');assert.equal(value.key,KEY);return {session:own,status:{server:'ready'}};},
    waitForReady:async value=>{calls.push('ready');assert.equal(value.relay,own.relay);return own;},
    createRuntime:async value=>{calls.push('runtime');assert.equal(value.relay,own.relay);return {directory:'temporary-run',historyDirectory:'history',env:{[RELAY_KEY_ENV]:own.key},cleanup:async()=>{cleanup++;}};},
    spawnProcess:(command,args,options)=>{calls.push('spawn');spawned={command,args,options};return child;},
    shutdownSession:async value=>{assert.equal(value.relay,own.relay);shutdown++;},
    terminateChild:async value=>{assert.equal(value,child);terminated++;child.exitCode=0;child.emit('close',0,null);},
  };
  return {deps,calls,logs,own,child,get spawned(){return spawned;},get shutdown(){return shutdown;},get cleanup(){return cleanup;},get terminated(){return terminated;}};
}
const launchArgs=['--folder','selected-project'];

function guidedFixture(answers=[]){
  const f=fixture(),questions=[];f.deps.isInteractive=()=>true;
  f.deps.chooseBrowser=async()=>({channel:'chrome',executablePath:'official-chrome'});
  f.deps.resolveBrowser=async()=>{f.calls.push('browser');return 'installed-mcp';};
  f.deps.preflightBrowser=async()=>{f.calls.push('preflight');};
  f.deps.askSetup=async(question,options)=>{questions.push({question,options});if(!answers.length)throw new Error('Unexpected setup question');return answers.shift();};
  return Object.assign(f,{questions});
}

test('guided setup rejects noninteractive use before local checks and remembers a verified manual relay key',async()=>{
  assert.equal(parseOpenCodeOptions(['--setup'])['--setup'],true);
  const f=fixture();f.deps.isInteractive=()=>false;
  await assert.rejects(launchOpenCode([...launchArgs,'--setup'],f.deps),/interactive terminal/);
  assert.deepEqual(f.calls,[]);
  await assert.rejects(confirmSetupStep('test',{input:{isTTY:false},output:{isTTY:false}}),/interactive terminal/);

  const g=guidedFixture([]);let saves=0;
  g.deps.saveSavedKey=async value=>{assert.equal(value,KEY);saves++;return {protected:true};};
  const running=await launchOpenCode([...launchArgs,'--setup'],g.deps);
  assert.deepEqual(g.calls,['folder','managed','cli','browser','preflight','key','connect','ready','runtime','spawn']);
  assert.equal(saves,1);assert(!g.logs.join('\n').includes(KEY));
  await running.close();assert.equal(g.shutdown,0,'default close keeps Colab running for web chat');
});

test('shutdown-on-exit requests Colab shutdown when OpenCode closes',async()=>{
  const f=fixture();
  const running=await launchOpenCode([...launchArgs,'--shutdown-on-exit'],f.deps);
  await running.close();assert.equal(f.shutdown,1);assert.equal(f.cleanup,1);
});

test('guided setup installs missing reviewed CLI and browser tools only after confirmation',async()=>{
  const f=guidedFixture([true]);let installed=false,installs=0;
  f.deps.resolveCLI=async()=>{f.calls.push('cli');if(!installed)throw new Error('missing CLI');return {command:'reviewed',args:[]};};
  f.deps.resolveBrowser=async()=>{f.calls.push('browser');if(!installed)throw new Error('missing MCP');return 'reviewed-mcp';};
  f.deps.installTools=async(directory,options)=>{installs++;assert.equal(options.opencode,true);assert.equal(options.browser,true);assert.equal(options.browserChannel,'chrome');assert(!f.calls.includes('key'));installed=true;};
  const running=await launchOpenCode([...launchArgs,'--setup'],f.deps);
  assert.equal(installs,1);assert.equal(f.questions.length,1);assert(f.questions[0].question.includes(OPENCODE_VERSION));assert(f.questions[0].question.includes('Playwright MCP'));
  await running.close();
});

test('declining required guided installation stops before asking for credentials',async()=>{
  const f=guidedFixture([false]);f.deps.resolveCLI=async()=>{throw new Error('missing');};
  f.deps.installTools=async()=>{throw new Error('Declined install must not run');};
  assert.equal(await launchOpenCode([...launchArgs,'--setup'],f.deps),null);
  assert(!f.calls.includes('key'));assert(!f.calls.includes('connect'));
});

test('remembered relay key skips entry and rejected key never auto-deletes or leaks',async()=>{
  const f=guidedFixture([]);f.deps.loadSavedKey=async()=>KEY;
  f.deps.promptKey=async()=>{throw new Error('Saved key must skip prompt');};
  f.deps.saveSavedKey=async()=>{throw new Error('Do not rewrite saved key');};
  const running=await launchOpenCode([...launchArgs,'--setup'],f.deps);
  assert(!f.logs.join('\n').includes(KEY));await running.close();

  const bad=guidedFixture([]);bad.deps.loadSavedKey=async()=>KEY;
  bad.deps.connectSession=async()=>{const error=new Error(KEY);error.status=401;throw error;};
  bad.deps.forgetSavedKey=async()=>{throw new Error('Must not delete automatically');};
  await assert.rejects(launchOpenCode([...launchArgs,'--setup'],bad.deps),error=>error.message.includes('rejected')&&!error.message.includes(KEY));
});

test('explicit key file, no-remember-key and standalone forget-relay-key work cleanly',async()=>{
  const f=fixture();f.deps.readKeyFile=async file=>{assert.equal(file,'private.txt');return '\uFEFF'+KEY+'\n';};
  f.deps.loadSavedKey=async()=>{throw new Error('Key files bypass vault');};
  f.deps.saveSavedKey=async()=>{throw new Error('Key files are not saved');};
  f.deps.promptKey=async()=>{throw new Error('Must not prompt');};
  const running=await launchOpenCode([...launchArgs,'--relay-key-file','private.txt'],f.deps);await running.close();

  const g=guidedFixture([]);g.deps.loadSavedKey=async()=>{throw new Error('Bypass vault');};g.deps.saveSavedKey=async()=>{throw new Error('Bypass vault');};
  const noSave=await launchOpenCode([...launchArgs,'--setup','--no-remember-key'],g.deps);await noSave.close();

  const h=fixture();let forgets=0;h.deps.forgetSavedKey=async()=>{forgets++;return true;};
  assert.equal(await launchOpenCode(['--forget-relay-key'],h.deps),null);assert.equal(forgets,1);assert.deepEqual(h.calls,[]);
  assert.throws(()=>parseOpenCodeOptions(['--forget-relay-key','--setup']),/standalone/);
});

test('openColabNotebookPage opens only valid Colab URLs with clean arguments',async()=>{
  for(const [platform,exitCode]of[['win32',0],['darwin',0],['linux',1]]){
    let req;const logs=[];
    const ok=await openColabNotebookPage('https://colab.research.google.com/drive/1ABC',{platform,log:line=>logs.push(line),spawnProcess:(command,args,options)=>{req={command,args,options};const child=new EventEmitter();queueMicrotask(()=>child.emit('close',exitCode));return child;}});
    assert.equal(ok,exitCode===0);assert.equal(req.options.shell,false);assert.equal(req.args.at(-1),'https://colab.research.google.com/drive/1ABC');
    assert(!Object.keys(req.options.env).some(key=>/^(?:QWEN_|OPENCODE_)/i.test(key)));
  }
  let fallbackReq;
  await openColabNotebookPage('https://evil.invalid/drive/1',{platform:'linux',log:()=>{},spawnProcess:(c,a,o)=>{fallbackReq=a;const ch=new EventEmitter();queueMicrotask(()=>ch.emit('close',0));return ch;}});
  assert.equal(fallbackReq.at(-1),'https://colab.research.google.com/');
});

test('waitForColabReady polls status, refreshes live metadata, handles images/failures and respects cancellation',async()=>{
  let now=0,calls=0;const logs=[],own=session({num_ctx:32768});
  const ready=await waitForColabReady(own,{log:line=>logs.push(line),now:()=>now,pause:async()=>{now+=5000;},request:async(config,route)=>{
    assert.equal(config,own);assert.equal(route,'/v1/status');calls++;
    return calls===3?{server:'ready',num_ctx:65536,num_batch:256,model_size:'27B',quant:'Q4_K_P',colab_url:'https://colab.research.google.com/drive/1LIVE'}:{server:calls===1?'unregistered':'idle',boot:{stage:'loading',detail:KEY}};
  }});
  assert.equal(calls,3);assert.equal(ready.num_ctx,65536);assert.equal(ready.model_size,'27B');assert(!logs.join('\n').includes(KEY));
  const signal=new AbortController();let polls=0;
  assert.equal(await waitForColabReady(own,{signal:signal.signal,log:()=>{},request:async()=>{polls++;return {server:'offline'};},pause:async()=>signal.abort()}),false);assert.equal(polls,1);
  await assert.rejects(waitForColabReady(own,{log:()=>{},request:async()=>({server:'offline',boot:{stage:'failed',detail:KEY}})}),error=>error.name==='LaunchReadinessError'&&!error.message.includes(KEY));
  now=0;await assert.rejects(waitForColabReady(own,{log:()=>{},now:()=>now,timeoutMs:10000,pause:async()=>{now+=5000;},request:async()=>({server:'offline'})}),/did not become ready/);
});

test('waitForColabReady ignores Cloud API readiness and configures Muse Colab target metadata',async()=>{
  let polls=0;const logs=[],own=session({num_ctx:32768});
  const ready=await waitForColabReady(own,{log:line=>logs.push(line),pause:async()=>{},request:async()=>{
    polls++;
    if(polls===1){
      return {server:'ready',active_backend:'cloud',colab_server:'unregistered',colab_target:null,num_ctx:262144,model_size:'763B',quant:'Cloud API'};
    }
    return {
      server:'ready',active_backend:'cloud',colab_server:'ready',
      num_ctx:262144,model_size:'763B',quant:'Cloud API',
      colab_target:{num_ctx:131072,num_batch:256,model_size:'30B',model_name:'Muse Glimmer 1.5 30B',quant:'IQ4_XS'},
      colab_url:'https://colab.research.google.com/drive/1MUSE',
    };
  }});
  assert.equal(polls,2);
  assert.equal(ready.num_ctx,131072);
  assert.equal(ready.model_size,'30B');
  assert.equal(ready.model_name,'Muse Glimmer 1.5 30B');
  assert.equal(ready.quant,'IQ4_XS');
  assert(logs.some(line=>line.includes('Muse 30B')));
  const config=createOpenCodeConfig(ready);
  assert.equal(config.provider[PROVIDER_ID].name,'Your Colab Muse');
  assert.equal(config.provider[PROVIDER_ID].models[MODEL_ID].name,'Muse 30B IQ4_XS · Ctrl+T: thinking mode');
  assert.equal(config.provider[PROVIDER_ID].models[MODEL_ID].limit.context,131072);
});

test('resume arguments and hasSavedConversation preserve Colab OpenCode workflow',async()=>{
  const f=fixture();f.deps.hasConversation=async()=>true;const running=await launchOpenCode([...launchArgs,'--continue'],f.deps);
  assert.equal(f.spawned.args.at(-1),'--continue');assert(f.spawned.args.includes(MODEL));await running.close();
  const fresh=fixture(),notes=[];fresh.deps.log=line=>notes.push(line);fresh.deps.hasConversation=async()=>false;const started=await launchOpenCode([...launchArgs,'--continue'],fresh.deps);
  assert(!fresh.spawned.args.includes('--continue'));assert(notes.some(line=>line.includes('No earlier conversation was found')));await started.close();
  const listing=(output,code=0)=>(command,args,options)=>{assert.equal(command,'installed-opencode');assert.deepEqual(args,['session','list','--format','json','-n','1']);assert.equal(options.cwd,'selected-project');const child=new EventEmitter();child.stdout=new EventEmitter();queueMicrotask(()=>{if(output)child.stdout.emit('data',output);child.emit('close',code);});return child;};
  const ask=spawnProcess=>hasSavedConversation({command:'installed-opencode',args:[]},{folder:'selected-project',env:{},spawnProcess});
  assert.equal(await ask(listing('[{"id":"ses_1"}]')),true);assert.equal(await ask(listing('[]')),false);assert.equal(await ask(listing('bad')),false);
  assert.throws(()=>parseOpenCodeOptions(['--continue','--session','ses_1']));
});

test('Chromium runtime check and browser channel selection work independently',async()=>{
  const options={entry:'pinned-cli',channel:'chromium'},fake={chromium:{executablePath:()=>'/browser/chromium'}};
  assert.equal(await browserRuntimeAvailable(options,{loadPlaywright:async()=>fake,exists:async file=>file==='/browser/chromium'}),true);
  assert.equal(await browserRuntimeAvailable(options,{loadPlaywright:async()=>fake,exists:async()=>false}),false);
  assert.equal((await chooseBrowserChannel('chromium',{platform:'win32'})).channel,'chromium');
  const calls=[];await installLocalTools('local-tools',{browser:true,browserRuntimeOnly:true,browserChannel:'chromium',log(){},run:async(command,args)=>calls.push({command,args})});
  assert.equal(calls.length,1);assert.deepEqual(calls[0].args.slice(-2),['install','chromium']);
});
