import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import readline from 'node:readline';
import {DEFAULT_CREDENTIAL_PATH,loadSavedRelayKey,saveRelayKey,forgetRelayKey,secureKeyStorageAvailable} from './credential-store.mjs';
import {chooseFolder} from './start.mjs';
import {colabFamilyLabel,colabStatusView,connectColabSession,requestColabShutdown,promptHiddenRelayKey,validateColabSession,validateRelayKey,validColabUrl} from './colab-session.mjs';
import {requireRelayOrigin} from './deployment.mjs';
import {colabCloudRequest} from './cloud.mjs';
import {OPENCODE_VERSION,PLAYWRIGHT_MCP_VERSION,BROWSER_CHANNELS,MODEL,OPEN_CODE_REQUEST_TIMEOUT_MS,cleanChildEnvironment,assertNoManagedOpenCode,createOpenCodeRuntime} from './opencode-config.mjs';

export function parseOpenCodeOptions(args){
  const values=new Set(['--folder','--tools-dir','--state-dir','--opencode-bin','--relay-key-file','--session','--browser']);
  const flags=new Set(['--setup','--no-browser','--no-remember-key','--forget-relay-key','--install-opencode','--install-browser','--with-browser','--shutdown-on-exit','--continue','--help']);
  const options={};
  for(let i=0;i<args.length;i++){
    const name=args[i];
    if(flags.has(name)){if(options[name])throw new Error('Duplicate launcher option.');options[name]=true;continue;}
    if(!values.has(name))throw new Error('Unknown OpenCode launcher option. Use --help.');
    if(options[name]!==undefined||!args[i+1]||args[i+1].startsWith('--'))throw new Error('Missing or duplicate launcher option.');
    options[name]=args[++i];
  }
  if(options['--session']&&!/^[A-Za-z0-9_-]{1,160}$/.test(options['--session']))throw new Error('Invalid OpenCode session reference.');
  if(options['--session']&&options['--continue'])throw new Error('Choose --continue or --session, not both.');
  if(options['--browser']&&!BROWSER_CHANNELS.includes(options['--browser']))throw new Error('Choose chromium, chrome or msedge with --browser.');
  if(options['--browser']&&!options['--with-browser']&&!options['--setup'])throw new Error('--browser requires --with-browser or --setup.');
  if(options['--no-browser']&&(options['--with-browser']||options['--install-browser']||options['--browser']))throw new Error('Choose --no-browser or browser options, not both.');
  if(options['--forget-relay-key']&&Object.keys(options).length!==1)throw new Error('--forget-relay-key is a standalone action; run it without other options.');
  return options;
}

const help=`Run OpenCode with Qwen hosted on your Google Colab notebook via your relay.
  node opencode.mjs --folder "path/to/project"
  --setup                  Guided interactive setup and tool installation
  --no-browser             Skip browser tools in guided setup
  --no-remember-key        Do not read or save a remembered relay key
  --forget-relay-key       Remove only the saved relay key, then exit
  --install-opencode       Explicitly install OpenCode ${OPENCODE_VERSION} in your user-local tools folder
  --install-browser        Explicitly install Playwright MCP ${PLAYWRIGHT_MCP_VERSION}; Chromium when selected
  --with-browser           Enable the already installed isolated Playwright browser
  --browser CHANNEL        Use chromium, chrome or msedge; Windows prefers installed Chrome, then Edge
  --tools-dir PATH         Use another local tools folder
  --state-dir PATH         Store isolated local project history under this folder
  --continue               Resume the most recent OpenCode conversation for this project
  --session ID             Resume a specific local OpenCode conversation
  --opencode-bin PATH      Use an existing native OpenCode ${OPENCODE_VERSION} executable
  --relay-key-file PATH    Read your relay key from a local file instead of hidden entry
  --shutdown-on-exit       Request Colab server shutdown when OpenCode exits
Without --folder, Windows shows a folder picker. Other providers and automatic approvals are disabled.`;

const PROGRESS_STAGES=new Set(['folder','checking','installing','browser','connecting','downloading','loading','ready','running','stopping','stopped','error']);
const BOOT_STAGES=new Set(['installing','downloading','loading','connecting']);
const STAGE_LABELS={
  folder:'Choose a project folder',
  checking:'Checking local tools',
  installing:'Installing local tools',
  browser:'Checking isolated browser',
  connecting:'Connecting to your Colab relay',
  downloading:'Preparing model files on Colab',
  loading:'Loading Qwen on Colab GPU',
  ready:'Qwen on Colab is ready',
  running:'OpenCode is running',
  stopping:'Closing local session',
  stopped:'Session closed',
  error:'Setup stopped',
};

/** Public setup output is bounded and never includes credentials or private tunnels. */
export function sanitizeSetupText(value,secrets=[],{maxLength=800,multiline=false}={}){
  let text=typeof value==='string'?value:'';
  text=text.replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g,'');
  for(const secret of secrets)if(typeof secret==='string'&&secret.length>=8)text=text.split(secret).join('[redacted]');
  text=text.replace(/\b[a-f0-9]{64}\b/gi,'[redacted]')
    .replace(/\b(?:authorization|x-relay-key|x-launch-token)\s*[:=]\s*[^\r\n]+/gi,'[redacted credential]')
    .replace(/\bBearer\s+[A-Za-z0-9_.~-]+/gi,'Bearer [redacted]')
    .replace(/https?:\/\/[^\s"'<>]*\.trycloudflare\.com[^\s"'<>]*/gi,'[private tunnel]')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'');
  if(!multiline)text=text.replace(/[\r\n\t]+/g,' ');
  return text.trim().slice(0,maxLength);
}

export function emitSetupProgress(observer,event,secrets=[]){
  if(typeof observer!=='function')return;
  const value={stage:PROGRESS_STAGES.has(event.stage)?event.stage:'checking',state:['pending','running','complete','error'].includes(event.state)?event.state:'running',detail:sanitizeSetupText(event.detail,secrets)};
  for(const name of ['line','item','folder'])if(typeof event[name]==='string')value[name]=sanitizeSetupText(event[name],secrets,{maxLength:name==='folder'?4096:800});
  if(event.source==='notebook'||event.source==='installer')value.source=event.source;
  if(['connected','retrying','stale'].includes(event.connection))value.connection=event.connection;
  if(Number.isFinite(event.elapsedSeconds)&&event.elapsedSeconds>=0)value.elapsedSeconds=Math.floor(event.elapsedSeconds);
  if(Number.isFinite(event.percent)&&event.percent>=0&&event.percent<=100)value.percent=event.percent;
  if(typeof event.notebookUrl==='string'){const ok=validColabUrl(event.notebookUrl);if(ok)value.notebookUrl=ok;}
  if(event.modelInfo&&typeof event.modelInfo==='object')value.modelInfo=event.modelInfo;
  if(PROGRESS_STAGES.has(event.failedStage))value.failedStage=event.failedStage;
  try{const pending=observer(value);pending?.catch?.(()=>{});}catch{}
}

function safeSetupError(error,secrets,fallback){
  const detail=sanitizeSetupText(error?.message,secrets,{maxLength:600});
  return detail.replace(/\[(?:redacted|redacted credential|private tunnel)\]/g,'').replace(/[\s:;,.\-]+/g,'').length>=4?detail:fallback;
}

export async function confirmSetupStep(question,{input=process.stdin,output=process.stdout,defaultYes=false,signal}={}){
  if(!input.isTTY||!output.isTTY)throw new Error('Guided setup needs an interactive terminal. Use explicit launcher options in scripts.');
  if(signal?.aborted)return null;
  const prompt=readline.createInterface({input,output,terminal:true});
  let abort;
  try{return await new Promise(resolve=>{
    let finished=false;const finish=value=>{if(finished)return;finished=true;resolve(value);};
    abort=()=>{finish(null);prompt.close();};signal?.addEventListener('abort',abort,{once:true});
    prompt.question(question+(defaultYes?' [Y/n] ':' [y/N] '),answer=>finish(answer.trim()?/^y(?:es)?$/i.test(answer.trim()):defaultYes));
    prompt.once('close',()=>finish(null));
    if(signal?.aborted)abort();
  });}finally{signal?.removeEventListener('abort',abort);prompt.close();}
}

export async function openColabNotebookPage(url,{platform=process.platform,spawnProcess=spawn,log=console.log}={}){
  const target=validColabUrl(url)||'https://colab.research.google.com/';
  const command=platform==='win32'?'rundll32.exe':platform==='darwin'?'open':'xdg-open';
  const args=platform==='win32'?['url.dll,FileProtocolHandler',target]:[target];
  log('Colab notebook: '+target);
  const opened=await new Promise(resolve=>{
    let child,finished=false;const finish=value=>{if(finished)return;finished=true;clearTimeout(timer);resolve(value);};
    const timer=setTimeout(()=>finish(false),10000);
    try{child=spawnProcess(command,args,{shell:false,windowsHide:true,stdio:'ignore',env:cleanChildEnvironment()});}
    catch{finish(false);return;}
    child.once('error',()=>finish(false));child.once('close',code=>finish(code===0));child.unref?.();
  });
  return opened;
}

export function runCommand(command,args,{spawnProcess=spawn,onOutput,signal,terminate=terminateOwnedChild,...options}={}){
  return new Promise((resolve,reject)=>{
    let child,finished=false,output='',lastOutput='';const buffers={stdout:'',stderr:''};
    const cancelled=()=>Object.assign(new Error('The local tool operation was cancelled.'),{name:'AbortError',code:'ABORT_ERR'});
    const finish=(error,value)=>{if(finished)return;finished=true;signal?.removeEventListener('abort',abort);error?reject(error):resolve(value);};
    const line=(text,stream)=>{
      const safe=sanitizeSetupText(text);if(!safe)return;lastOutput=safe;
      try{const pending=onOutput?.(safe,{stream});pending?.catch?.(()=>{});}catch{}
    };
    const append=(chunk,stream)=>{
      const text=String(chunk);if(stream==='stdout'&&output.length<8192)output+=text.slice(0,8192-output.length);
      if(!onOutput)return;
      buffers[stream]+=text.replace(/\r/g,'\n');let end;
      while((end=buffers[stream].indexOf('\n'))>=0){line(buffers[stream].slice(0,end),stream);buffers[stream]=buffers[stream].slice(end+1);}
      if(buffers[stream].length>16384){line(buffers[stream].slice(0,16384),stream);buffers[stream]='';}
    };
    const abort=()=>{if(finished)return;void Promise.resolve().then(()=>terminate(child)).catch(()=>{}).finally(()=>finish(cancelled()));};
    if(signal?.aborted){finish(cancelled());return;}
    try{child=spawnProcess(command,args,{shell:false,windowsHide:true,...options});}
    catch{finish(new Error('Could not start the requested local tool.'));return;}
    child.stdout?.on('data',chunk=>append(chunk,'stdout'));
    if(onOutput)child.stderr?.on('data',chunk=>append(chunk,'stderr'));else child.stderr?.resume();
    child.once('error',()=>finish(signal?.aborted?cancelled():new Error('Could not start the requested local tool.')));
    child.once('close',code=>{
      if(onOutput)for(const stream of ['stdout','stderr'])if(buffers[stream])line(buffers[stream],stream);
      if(signal?.aborted){finish(cancelled());return;}
      const error=code===0?null:Object.assign(new Error('The requested local tool failed'+(Number.isInteger(code)?' (exit '+code+')':'')+'. Check its installation.'),{exitCode:code,lastOutput});
      finish(error,output.trim());
    });
    signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
  });
}

async function npmInvocation(){
  if(process.platform!=='win32')return {command:'npm',args:[]};
  const candidates=[path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js')];
  if(process.env.npm_execpath?.endsWith('npm-cli.js'))candidates.push(process.env.npm_execpath);
  for(const file of candidates){try{await fs.access(file);return {command:process.execPath,args:[file]};}catch{}}
  throw new Error('Could not locate npm. Install Node.js with npm, or install the pinned packages manually in your --tools-dir.');
}

export async function installLocalTools(directory,{opencode=false,browser=false,browserRuntimeOnly=false,browserChannel='chromium',run=runCommand,log=console.log,onProgress,signal}={}){
  const progress=event=>emitSetupProgress(onProgress,event);
  const install=async(command,args,item)=>{
    if(signal?.aborted)throw Object.assign(new Error('Local tool installation cancelled.'),{name:'AbortError'});
    progress({stage:'installing',state:'running',item,detail:'Installing '+item+'.'});
    try{
      await run(command,args,{stdio:onProgress?['ignore','pipe','pipe']:'inherit',env:cleanChildEnvironment(),signal,...(onProgress?{onOutput:line=>progress({stage:'installing',state:'running',source:'installer',item,line,detail:line})}:{})});
      if(signal?.aborted)throw Object.assign(new Error('Local tool installation cancelled.'),{name:'AbortError'});
      progress({stage:'installing',state:'complete',item,detail:item+' installation completed.'});
    }catch(error){
      const detail=error?.name==='AbortError'?'Local tool installation cancelled.':item+' installation failed. '+safeSetupError(error,[],'Check the installer log and retry.');
      progress({stage:signal?.aborted?'stopped':'installing',state:signal?.aborted?'complete':'error',item,detail});
      if(error?.name==='AbortError'||signal?.aborted)throw Object.assign(new Error(detail),{name:'AbortError',stage:'installing'});
      throw Object.assign(new Error(detail),{stage:'installing',exitCode:error?.exitCode});
    }
  };
  progress({stage:'installing',state:'running',detail:'Preparing the local package installer.'});
  const npm=await npmInvocation();
  for(const [enabled,name,version,prefix] of [[opencode,'opencode-ai',OPENCODE_VERSION,'opencode'],[browser&&!browserRuntimeOnly,'@playwright/mcp',PLAYWRIGHT_MCP_VERSION,'browser']]){
    if(!enabled)continue;
    log('Installing '+name+'@'+version+' locally.');
    await install(npm.command,[...npm.args,'install','--prefix',path.join(directory,prefix),'--no-audit','--no-fund','--save-exact',name+'@'+version],name+' '+version);
  }
  if(browser&&browserChannel==='chromium'){
    log('Installing the local Chromium browser.');
    await install(process.execPath,[path.join(directory,'browser','node_modules','playwright','cli.js'),'install','chromium'],'Chromium browser');
  }
}

async function checkPackage(file,version){
  try{const value=JSON.parse(await fs.readFile(file,'utf8'));if(value.version!==version)throw new Error();return value;}
  catch{throw new Error('The pinned local tool is missing or has a different version. First run: node opencode.mjs --install-opencode (add --install-browser for optional browser tools). Use --help for details.');}
}

export async function resolveOpenCode(options,directory,{run=runCommand}={}){
  let invocation;
  if(options['--opencode-bin']){
    const binary=path.resolve(options['--opencode-bin']);
    if(/\.(?:cmd|bat|ps1)$/i.test(binary))throw new Error('--opencode-bin needs a native executable, not a shell script.');
    invocation={command:binary,args:[]};
  }else{
    const root=path.join(directory,'opencode','node_modules','opencode-ai');
    const metadata=await checkPackage(path.join(root,'package.json'),OPENCODE_VERSION);
    const relative=typeof metadata.bin==='string'?metadata.bin:metadata.bin?.opencode;
    if(typeof relative!=='string')throw new Error('The installed OpenCode package has no supported CLI entry. Reinstall the pinned release.');
    const entry=path.resolve(root,relative),inside=path.relative(root,entry);
    if(inside==='..'||inside.startsWith('..'+path.sep)||path.isAbsolute(inside)||/\.(?:cmd|bat|ps1)$/i.test(entry))throw new Error('The installed OpenCode CLI entry is unsupported. Reinstall the pinned release.');
    await fs.access(entry);
    invocation=/\.exe$/i.test(entry)||process.platform!=='win32'?{command:entry,args:[]}:{command:process.execPath,args:[entry]};
  }
  const version=await run(invocation.command,[...invocation.args,'--version'],{stdio:['ignore','pipe','pipe'],env:cleanChildEnvironment()});
  if(version.trim()!==OPENCODE_VERSION)throw new Error('This launcher requires the reviewed OpenCode '+OPENCODE_VERSION+' release.');
  return invocation;
}

export async function resolveBrowser(directory){
  const root=path.join(directory,'browser','node_modules','@playwright','mcp');
  await checkPackage(path.join(root,'package.json'),PLAYWRIGHT_MCP_VERSION);
  const entry=path.join(root,'cli.js');await fs.access(entry);return entry;
}

export async function chooseBrowserChannel(preferred,{platform=process.platform,env=process.env,exists=async file=>{try{await fs.access(file);return true;}catch{return false;}}}={}){
  if(preferred&&!BROWSER_CHANNELS.includes(preferred))throw new Error('Choose chromium, chrome or msedge with --browser.');
  if(platform!=='win32'||preferred==='chromium')return {channel:preferred||'chromium'};
  const roots=[env.ProgramFiles||'C:\\Program Files',env['ProgramFiles(x86)']||'C:\\Program Files (x86)'];
  const paths={
    chrome:[...roots.map(root=>path.win32.join(root,'Google','Chrome','Application','chrome.exe')),...(env.LOCALAPPDATA?[path.win32.join(env.LOCALAPPDATA,'Google','Chrome','Application','chrome.exe')]:[])],
    msedge:[...roots.map(root=>path.win32.join(root,'Microsoft','Edge','Application','msedge.exe'))],
  };
  for(const channel of preferred?[preferred]:['chrome','msedge'])for(const executablePath of paths[channel])if(await exists(executablePath))return {channel,executablePath};
  if(preferred)throw new Error('The selected '+preferred+' browser is not installed. Install it yourself or use --browser chromium with --install-browser.');
  return {channel:'chromium'};
}

export async function preflightBrowser({entry,channel,executablePath},{loadPlaywright=async()=>createRequire(entry)('playwright')}={}){
  let browser;
  try{
    const playwright=await loadPlaywright();
    browser=await playwright.chromium.launch({headless:true,chromiumSandbox:true,timeout:15000,channel,...(executablePath?{executablePath}:{}),env:cleanChildEnvironment()});
    const context=await browser.newContext({acceptDownloads:false,permissions:[]});
    const page=await context.newPage();
    await page.goto('about:blank',{timeout:5000});
    await page.title();
  }catch{throw new Error('The isolated sandboxed '+channel+' browser could not start. On Windows, try --with-browser --browser chrome or --browser msedge, or omit browser tools.');}
  finally{await browser?.close().catch(()=>{});}
}

export async function browserRuntimeAvailable({entry,channel},{loadPlaywright=async()=>createRequire(entry)('playwright'),exists=async file=>{try{await fs.access(file);return true;}catch{return false;}}}={}){
  if(channel!=='chromium')return true;
  try{const playwright=await loadPlaywright();return await exists(playwright.chromium.executablePath());}
  catch{return false;}
}

export async function openProjectFolder(folder){
  let root;
  try{root=await fs.realpath(folder);if(!(await fs.stat(root)).isDirectory())throw new Error();}
  catch{throw new Error('Choose an existing project folder.');}
  return root;
}

function pauseUntilPoll(ms,signal){
  if(signal?.aborted)return Promise.resolve();
  return new Promise(resolve=>{
    const finish=()=>{clearTimeout(timer);signal?.removeEventListener('abort',finish);resolve();};
    const timer=setTimeout(finish,ms);signal?.addEventListener('abort',finish,{once:true});
  });
}

export async function waitForColabReady(session,{signal,log=console.log,onProgress,onReady,request=colabCloudRequest,pause=pauseUntilPoll,now=Date.now,timeoutMs=OPEN_CODE_REQUEST_TIMEOUT_MS,pollMs=5000}={}){
  const start=now(),secrets=[session?.key];let reported='',lastReport=0,lastLogPoll=-Infinity;
  let current={stage:'connecting',detail:'Checking your Google Colab server...'};const seenLines=new Set();
  const elapsed=()=>Math.floor(Math.max(0,now()-start)/1000);
  const publish=event=>emitSetupProgress(onProgress,{source:'notebook',...event,elapsedSeconds:elapsed()},secrets);
  const failure=(message,stage=current.stage)=>{
    const error=Object.assign(new Error(message),{name:'LaunchReadinessError',stage});
    publish({stage,state:'error',detail:message});throw error;
  };
  while(!signal?.aborted&&now()-start<timeoutMs){
    let status,connection='connected';
    try{status=await request(session,'/v1/status',{signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)});}
    catch(error){
      if(signal?.aborted)return false;
      if([401,403].includes(error?.status))failure('The relay rejected your key. Check QWEN_RELAY_KEY and try again.');
      connection='retrying';
    }
    const view=status?colabStatusView(status):null;
    if(view?.boot?.stage==='failed')failure('Colab startup failed. '+safeSetupError({message:view.boot.detail},secrets,'Open Colab to see its output.'));
    if(view?.server==='ready'){
      const updated=validateColabSession({
        ...session,
        num_ctx:view.num_ctx,
        num_batch:view.num_batch,
        model_size:view.model_size,
        model_name:view.model_name,
        quant:view.quant,
        colab_url:view.colab_url||session.colab_url,
      });
      onReady?.(updated,status);
      const family=colabFamilyLabel(updated.model_name);
      const label=[updated.model_size?family+' '+updated.model_size:family,updated.quant,`${updated.num_ctx.toLocaleString()} ctx`].filter(Boolean).join(' · ');
      publish({stage:'ready',state:'complete',detail:'Google Colab is ready ('+label+').',notebookUrl:updated.colab_url,modelInfo:{size:updated.model_size||family,family,quant:updated.quant||'',num_ctx:updated.num_ctx},connection:'connected'});
      log('Google Colab is ready ('+label+').');
      return updated;
    }
    if(view){
      const boot=view.boot;
      if(boot&&BOOT_STAGES.has(boot.stage)){
        current={stage:boot.stage,detail:sanitizeSetupText(boot.detail,secrets)||STAGE_LABELS[boot.stage],...(Number.isFinite(boot.percent)&&boot.percent>=0&&boot.percent<=100?{percent:boot.percent}:{}),...(view.colab_url?{notebookUrl:view.colab_url}:{})};
      }else if(view.server==='images'){
        current={stage:'connecting',detail:'Colab is currently in Images mode. Switch back to Chat on the website to use OpenCode.',...(view.colab_url?{notebookUrl:view.colab_url}:{})};
      }else if(view.server==='idle'){
        current={stage:'loading',detail:'Colab is connected; waiting for the model to load onto GPU.',...(view.colab_url?{notebookUrl:view.colab_url}:{})};
      }else if(view.server==='reconnecting'){
        current={stage:'connecting',detail:'Colab is reconnecting its tunnel...',...(view.colab_url?{notebookUrl:view.colab_url}:{})};
      }else{
        current={stage:'connecting',detail:'Waiting for your Google Colab notebook. Open Colab and press Runtime → Run all.',...(view.colab_url?{notebookUrl:view.colab_url}:{})};
      }
    }
    publish({...current,state:'running',connection});
    const line=STAGE_LABELS[current.stage]+': '+current.detail+(connection==='retrying'?' Connection interrupted; retrying.':'');
    if(!onProgress&&(line!==reported||now()-lastReport>=30000)){log(line+' ('+elapsed()+'s elapsed; Ctrl+C cancels)');reported=line;lastReport=now();}
    if(onProgress&&status&&now()-lastLogPoll>=pollMs){
      lastLogPoll=now();
      try{
        const result=await request(session,'/v1/server/log',{signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)});
        const lines=typeof result?.log==='string'?result.log.slice(-32768).split(/\r?\n/).slice(-120):[];
        for(const raw of lines){
          const safe=sanitizeSetupText(raw,secrets);if(!safe||seenLines.has(safe))continue;
          seenLines.add(safe);if(seenLines.size>500)seenLines.delete(seenLines.values().next().value);
          publish({stage:current.stage,state:'running',source:'notebook',line:safe,detail:current.detail,connection});
        }
      }catch{}
    }
    await pause(pollMs,signal);
  }
  if(signal?.aborted)return false;
  failure('Your Google Colab server did not become ready within two hours.');
}

export async function terminateOwnedChild(child,{platform=process.platform,spawnProcess=spawn,timeoutMs=5000}={}){
  if(child.exitCode!==null&&child.exitCode!==undefined||child.signalCode)return;
  if(platform==='win32'&&Number.isSafeInteger(child.pid)&&child.pid>0){
    await runCommand('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{spawnProcess,stdio:['ignore','pipe','pipe']}).catch(()=>{});
  }else{try{child.kill('SIGTERM');}catch{}}
  await new Promise(resolve=>{
    if(child.exitCode!==null&&child.exitCode!==undefined||child.signalCode){resolve();return;}
    const timer=setTimeout(()=>{try{child.kill('SIGKILL');}catch{}resolve();},timeoutMs);
    child.once('close',()=>{clearTimeout(timer);resolve();});
  });
}

export async function hasSavedConversation(invocation,{folder,env,spawnProcess=spawn,timeoutMs=20000}={}){
  return new Promise(resolve=>{
    let child,output='',settled=false;
    const finish=value=>{if(settled)return;settled=true;clearTimeout(timer);resolve(value);};
    const timer=setTimeout(()=>{try{child?.kill();}catch{}finish(false);},timeoutMs);
    try{child=spawnProcess(invocation.command,[...invocation.args,'session','list','--format','json','-n','1'],{cwd:folder,env:{...env,PWD:folder},shell:false,windowsHide:true,stdio:['ignore','pipe','ignore']});}
    catch{finish(false);return;}
    child.stdout?.on('data',data=>{if(output.length<262144)output+=data;});
    child.once('error',()=>finish(false));
    child.once('close',code=>{if(code!==0){finish(false);return;}try{const list=JSON.parse(output);finish(Array.isArray(list)&&list.length>0);}catch{finish(false);}});
  });
}

export async function launchOpenCode(args=process.argv.slice(2),dependencies={}){
  const secrets=new Set();let stage='checking';
  const progress=event=>{if(PROGRESS_STAGES.has(event.stage))stage=event.stage;emitSetupProgress(dependencies.onProgress,event,[...secrets]);};
  const context={progress,secrets};
  const originalLog=dependencies.log||console.log;
  const deps={...dependencies,...(typeof dependencies.onProgress==='function'?{onProgress:progress}:{}),log:value=>originalLog(sanitizeSetupText(value,[...secrets],{maxLength:2000,multiline:true}))};
  try{return await launchOpenCodeInner(args,deps,context);}
  catch(error){
    const failedStage=PROGRESS_STAGES.has(error?.stage)?error.stage:stage;
    if(dependencies.signal?.aborted||error?.name==='AbortError'){
      progress({stage:'stopped',state:'complete',detail:'Setup cancelled.'});return null;
    }
    const message=safeSetupError(error,[...secrets],'OpenCode startup failed during '+STAGE_LABELS[failedStage].toLowerCase()+'.');
    progress({stage:failedStage,state:'error',detail:message,failedStage});
    throw Object.assign(new Error(message),{name:error?.name||'Error',stage:failedStage,...(error?.code?{code:error.code}:{}),...(Number.isInteger(error?.status)?{status:error.status}:{})});
  }
}

async function launchOpenCodeInner(args,dependencies,context){
  const options=parseOpenCodeOptions(args),log=dependencies.log||console.log,progress=context.progress;
  let currentStage='checking';const stage=(name,state,detail,extra={})=>{currentStage=name;progress({stage:name,state,detail,...extra});};
  if(options['--help']){log(help);return null;}
  if(options['--forget-relay-key']){
    const removed=await(dependencies.forgetSavedKey||forgetRelayKey)();
    log(removed?'Saved relay key removed.':'No saved relay key was found.');return null;
  }
  requireRelayOrigin();
  let setupCancelled=false;
  const cancelled=()=>setupCancelled||!!dependencies.signal?.aborted;
  const setup=options['--setup']===true;
  if(setup&&!(dependencies.isInteractive||(()=>process.stdin.isTTY&&process.stdout.isTTY))())throw new Error('Guided setup needs an interactive terminal. Use explicit launcher options in scripts.');
  const askSetup=async(question,defaultYes=false)=>{
    const answer=await(dependencies.askSetup||confirmSetupStep)(question,{defaultYes,signal:dependencies.signal});
    if(answer==null)setupCancelled=true;
    return answer===true;
  };
  const cancelSetup=()=>{log('Setup cancelled.');stage('stopped','complete','Setup cancelled.');return null;};
  if(setup)log('Qwen OpenCode setup · choose a folder, prepare local tools, then connect to your Colab relay.');
  stage('folder','running','Choose the project folder for OpenCode.');
  const selected=options['--folder']||await(dependencies.chooseFolder||chooseFolder)();
  if(!selected||cancelled())return null;
  const folder=await(dependencies.openFolder||openProjectFolder)(selected);
  stage('folder','complete','Project folder selected.',{folder});
  stage('checking','running','Checking reviewed local tools and policy.');
  const directory=path.resolve(options['--tools-dir']||path.join(os.homedir(),'.qwen','opencode-tools'));
  await(dependencies.checkManaged||assertNoManagedOpenCode)();
  let invocation,browserSelection,browserEntry;
  if(setup){
    const install=dependencies.installTools||installLocalTools;
    const resolveCLI=dependencies.resolveCLI||resolveOpenCode;
    const withBrowser=!options['--no-browser'];
    if(withBrowser)browserSelection=await(dependencies.chooseBrowser||chooseBrowserChannel)(options['--browser']);
    try{invocation=await resolveCLI(options,directory);}
    catch(error){if(options['--opencode-bin'])throw error;}
    if(withBrowser){try{browserEntry=await(dependencies.resolveBrowser||resolveBrowser)(directory);}catch{}}
    if(cancelled())return cancelSetup();
    const missingCLI=!invocation,missingMCP=withBrowser&&!browserEntry;
    const missingBrowserRuntime=withBrowser&&browserEntry&&!await(dependencies.browserRuntimeAvailable||browserRuntimeAvailable)({entry:browserEntry,...browserSelection});
    const missingBrowser=missingMCP||missingBrowserRuntime;
    const missing=[...(missingCLI?['OpenCode '+OPENCODE_VERSION]:[]),...(missingMCP?['Playwright MCP '+PLAYWRIGHT_MCP_VERSION+(browserSelection.channel==='chromium'?' and Chromium':'')]:missingBrowserRuntime?['Chromium browser runtime']:[])];
    if((missingCLI&&!options['--install-opencode']||missingBrowser&&!options['--install-browser'])&&(!await askSetup('Install the missing reviewed local tools: '+missing.join(' + ')+'? This is a one-time download.',true)||cancelled()))return cancelSetup();
    const installCLI=missingCLI||!!options['--install-opencode'],installBrowser=missingBrowser||!!options['--install-browser'];
    if(installCLI||installBrowser){stage('installing','running','Installing the missing reviewed tools.');await install(directory,{opencode:installCLI,browser:installBrowser,browserRuntimeOnly:!missingMCP&&missingBrowserRuntime&&!options['--install-browser'],browserChannel:browserSelection?.channel,log,onProgress:dependencies.onProgress?progress:undefined,signal:dependencies.signal});}
    if(cancelled())return cancelSetup();
    if(installCLI)invocation=await resolveCLI(options,directory);
    if(installBrowser)browserEntry=await(dependencies.resolveBrowser||resolveBrowser)(directory);
  }else{
    browserSelection=options['--with-browser']||options['--install-browser']?await(dependencies.chooseBrowser||chooseBrowserChannel)(options['--browser']):undefined;
    if(options['--install-opencode']||options['--install-browser']){stage('installing','running','Installing the explicitly requested local tools.');await(dependencies.installTools||installLocalTools)(directory,{opencode:!!options['--install-opencode'],browser:!!options['--install-browser'],browserChannel:browserSelection?.channel,log,onProgress:dependencies.onProgress?progress:undefined,signal:dependencies.signal});}
    invocation=await(dependencies.resolveCLI||resolveOpenCode)(options,directory);
    browserEntry=options['--with-browser']?await(dependencies.resolveBrowser||resolveBrowser)(directory):undefined;
  }
  if(browserEntry){stage('browser','running','Checking the isolated sandboxed '+browserSelection.channel+' browser.');await(dependencies.preflightBrowser||preflightBrowser)({entry:browserEntry,...browserSelection});log('Isolated sandboxed browser ready: '+browserSelection.channel+'.');stage('browser','complete','Isolated '+browserSelection.channel+' browser ready.');}
  stage('checking','complete','Reviewed local tools are ready.');
  if(cancelled())return null;

  stage('connecting','running','Connecting to your Qwen relay.');
  let relayKey,remembered=false,manualKey=false;
  if(options['--relay-key-file']){
    try{
      const read=dependencies.readKeyFile||(async file=>{const stat=await fs.stat(file);if(!stat.isFile()||stat.size>8192)throw new Error();return fs.readFile(file,'utf8');});
      relayKey=(await read(options['--relay-key-file'])).trim().replace(/^\uFEFF/,'');
    }catch{throw new Error('Could not read the relay key file. Use a text file containing only your relay key.');}
  }else{
    if(!options['--no-remember-key']){
      try{relayKey=await(dependencies.loadSavedKey||loadSavedRelayKey)();}
      catch(error){
        if(error?.code==='SECURE_STORAGE_UNAVAILABLE')log('Secure key storage is unavailable on this system. Paste your relay key for this run.');
        else throw new Error('The saved relay key could not be opened for this user. Run node opencode.mjs --forget-relay-key, then try again.');
      }
      remembered=Boolean(relayKey);
    }
    if(!remembered){
      relayKey=await(dependencies.promptKey||promptHiddenRelayKey)();
      manualKey=true;
    }
  }
  if(cancelled()){relayKey='';return null;}
  relayKey=validateRelayKey(relayKey);
  context.secrets.add(relayKey);

  let session;
  try{
    const connected=await(dependencies.connectSession||connectColabSession)({key:relayKey,signal:dependencies.signal});
    session=connected.session;
    if(setup&&manualKey&&!options['--no-remember-key']&&(dependencies.secureStorageAvailable||secureKeyStorageAvailable)()){
      try{await(dependencies.saveSavedKey||saveRelayKey)(relayKey);log('Relay key accepted and remembered with Windows DPAPI encryption.');}
      catch{log('Relay key accepted, but could not be saved with DPAPI. Enter it again next time.');}
    }
    stage('connecting','running','Connected to relay. Checking Colab GPU server...',{notebookUrl:session.colab_url});
    const readySession=await(dependencies.waitForReady||waitForColabReady)(session,{signal:dependencies.signal,log,onProgress:dependencies.onProgress?progress:undefined});
    if(!readySession||cancelled())return null;
    session=readySession;
  }catch(error){
    if(remembered&&(error?.status===401||error?.status===403))throw new Error('The saved relay key was rejected. Forget the saved key and paste the current QWEN_RELAY_KEY.');
    throw error;
  }

  let runtime,child,closing,exit={code:0,signal:null};
  let finish;const done=new Promise(resolve=>finish=resolve);
  const close=({terminate=true,shutdownServer=!!options['--shutdown-on-exit']}={})=>closing||=Promise.resolve().then(async()=>{
    dependencies.signal?.removeEventListener('abort',onAbort);
    let failed=false;stage('stopping','running','Closing local OpenCode session.');
    try{if(terminate&&child)await(dependencies.terminateChild||terminateOwnedChild)(child);}
    catch{failed=true;log('Could not confirm the local OpenCode process stopped.');}
    if(shutdownServer){
      try{await(dependencies.shutdownSession||requestColabShutdown)(session);log('Shutdown requested for the Colab notebook.');}
      catch{failed=true;log('Could not request Colab shutdown. Disconnect the runtime in Colab.');}
    }
    try{await runtime?.cleanup();}catch{failed=true;log('Could not remove the temporary OpenCode directory.');}
    const result={...exit,code:failed?1:exit.code};
    stage('stopped',failed?'error':'complete',shutdownServer?'OpenCode closed and Colab shutdown was requested.':'OpenCode closed. Your Colab notebook stays running for web chat or another session; disconnect in Colab when done.');
    finish(result);return result;
  });
  const onAbort=()=>{void close().catch(()=>{});};
  if(cancelled()){await close();return null;}

  try{
    stage('running','running','Preparing the isolated OpenCode session.');
    runtime=await(dependencies.createRuntime||createOpenCodeRuntime)(session,{projectFolder:folder,stateDirectory:options['--state-dir'],browserEntry,browserChannel:browserSelection?.channel,browserExecutablePath:browserSelection?.executablePath,keyFile:options['--relay-key-file'],credentialFile:DEFAULT_CREDENTIAL_PATH});
    if(cancelled()){await close();return null;}
    const modelLabel=[session.model_size?'Qwen '+session.model_size:'Qwen',session.quant].filter(Boolean).join(' ');
    log('OpenCode · '+folder+'\nColab server: '+modelLabel+' · '+session.num_ctx.toLocaleString()+' context');
    log('Thinking modes: press Ctrl+T (or type /variants) to switch between fast (no thinking), light, normal and deep.');
    log('Edits, shell commands and browser actions ask for approval.');
    let resume=options['--continue']?['--continue']:options['--session']?['--session',options['--session']]:[];
    if(options['--continue']&&!await(dependencies.hasConversation||hasSavedConversation)(invocation,{folder,env:runtime.env})){
      resume=[];log('No earlier conversation was found for this folder, so OpenCode starts a new one.');
    }
    const windowTitle='Heretic Qwen (Colab) · Ctrl+T changes thinking mode (fast, light, normal, deep)';
    if(!dependencies.spawnProcess){try{process.title=windowTitle;}catch{}}
    child=(dependencies.spawnProcess||spawn)(invocation.command,[...invocation.args,folder,'--model',MODEL,'--agent','build',...resume],{cwd:folder,env:runtime.env,stdio:'inherit',shell:false,windowsHide:false,title:windowTitle});
    child.once('close',(code,signal)=>{exit={code:Number.isInteger(code)?code:signal?1:0,signal};void close({terminate:false}).catch(()=>{});});
    child.once('error',()=>{exit={code:1,signal:null};log('OpenCode could not start. Check its pinned installation.');stage('running','error','OpenCode could not start. Check its pinned installation.');void close({terminate:false}).catch(()=>{});});
    dependencies.signal?.addEventListener('abort',onAbort,{once:true});
    if(cancelled())onAbort();
    else stage('running','complete','OpenCode opened in your selected project. Press Ctrl+T there to change thinking mode: fast, light, normal or deep.',{notebookUrl:session.colab_url,folder});
    return {child,session,runtimeDirectory:runtime.directory,historyDirectory:runtime.historyDirectory,close,done};
  }catch(error){
    const failedStage=error?.stage||currentStage;const detail=safeSetupError(error,[...context.secrets],'OpenCode startup failed.');
    await close();throw Object.assign(new Error(detail),{name:error?.name||'Error',stage:failedStage});
  }
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const cancellation=new AbortController();let running=null,closing=false;
  const stop=()=>{
    if(closing)return;
    if(!running){cancellation.abort();return;}
    closing=true;
    void running.close().then(()=>process.exit(0),()=>process.exit(1));
  };
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,stop);
  launchOpenCode(process.argv.slice(2),{signal:cancellation.signal}).then(async value=>{
    running=value;if(!value)return;if(cancellation.signal.aborted)await value.close();
    const result=await value.done;process.exitCode=result.code;
  }).catch(error=>{console.error(error.message);process.exitCode=1;});
}
