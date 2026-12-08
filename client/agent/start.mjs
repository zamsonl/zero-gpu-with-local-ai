// Connects the local agent web UI to the configured Colab relay.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {Workspace} from './workspace.mjs';
import {startLocalServer} from './server.mjs';
import {connectColabSession,promptHiddenRelayKey,validateRelayKey} from './colab-session.mjs';

export function parseOptions(args){
  const values=new Set(['--folder','--state','--port','--relay-key-file']);
  const flags=new Set(['--no-browser']);const result={};
  for(let i=0;i<args.length;i++){
    const name=args[i];if(flags.has(name)){result[name]=true;continue;}
    if(!values.has(name))throw new Error('Unknown launcher option.');
    if(result[name]!==undefined||typeof args[i+1]!=='string'||args[i+1].startsWith('--'))throw new Error('Missing or duplicate launcher option.');
    result[name]=args[++i];
  }
  const port=result['--port']===undefined?0:Number(result['--port']);
  if(!Number.isInteger(port)||port<0||port>65535)throw new Error('Choose a local port between 0 and 65535.');
  return {...result,port};
}

export async function chooseFolder({spawnProcess=spawn,platform=process.platform}={}){
  if(platform!=='win32')throw new Error('Start with: node start.mjs --folder /path/to/project');
  const script='Add-Type -AssemblyName System.Windows.Forms; $picker = New-Object System.Windows.Forms.FolderBrowserDialog; $picker.Description = "Choose the folder for Heretic Qwen"; if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write($picker.SelectedPath) }';
  const picker=spawnProcess('powershell.exe',['-NoLogo','-NoProfile','-STA','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,stdio:['ignore','pipe','pipe']});
  return new Promise((resolve,reject)=>{let output='';picker.stdout.on('data',value=>output+=value);picker.once('error',()=>reject(new Error('Folder picker failed. Use --folder with a quoted path.')));picker.once('close',code=>code===0?resolve(output.trim().replace(/^\uFEFF/,'')):reject(new Error('Folder picker failed. Use --folder with a quoted path.')));});
}

export async function launchAgent(args=process.argv.slice(2),dependencies={}){
  const options=parseOptions(args);
  const log=dependencies.log||console.log;
  const cancelled=()=>!!dependencies.signal?.aborted;
  const folder=options['--folder']||await(dependencies.chooseFolder||chooseFolder)();
  if(!folder||cancelled())return null;
  const state=options['--state']||path.join(os.homedir(),'.qwen','agent');
  const workspace=await(dependencies.openWorkspace||Workspace.open)(folder,path.join(state,'backups'));
  if(cancelled())return null;
  let key;
  if(options['--relay-key-file']){
    try{
      const read=dependencies.readKeyFile||(async file=>{const stat=await fs.stat(file);if(!stat.isFile()||stat.size>8192)throw new Error();return fs.readFile(file,'utf8');});
      key=(await read(options['--relay-key-file'])).trim().replace(/^\uFEFF/,'');
    }catch{throw new Error('Could not read the relay key file. Use a text file containing only your relay key.');}
  }else key=await(dependencies.promptKey||promptHiddenRelayKey)();
  if(cancelled()){key='';log('Cancelled.');return null;}
  key=validateRelayKey(key);
  let config;
  try{
    const connected=await(dependencies.connectSession||connectColabSession)({key});
    config=connected.session;
  }finally{key='';}
  if(cancelled())return null;
  const local=await(dependencies.startServer||startLocalServer)({workspace,config,stateDir:state,port:options.port});
  log('Heretic Qwen local agent · '+workspace.root);
  log('Colab notebook: '+config.colab_url);
  log('Private local launch link (do not share): '+local.url);
  log('Keep this helper open while working.');
  if(!options['--no-browser']){
    const platform=dependencies.platform||process.platform;
    const browser=(dependencies.spawnProcess||spawn)(platform==='win32'?'rundll32.exe':platform==='darwin'?'open':'xdg-open',platform==='win32'?['url.dll,FileProtocolHandler',local.url]:[local.url],{windowsHide:true,stdio:'ignore'});
    browser.on('error',()=>log('Open the private local launch link printed above.'));
  }
  let closing;
  const close=()=>closing||=(async()=>{await local.close();})();
  return {local,config,close};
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
  launchAgent(process.argv.slice(2),{signal:cancellation.signal}).then(value=>{
    running=value;if(running&&cancellation.signal.aborted)stop();
  }).catch(error=>{console.error(error.message);process.exitCode=1;});
}
