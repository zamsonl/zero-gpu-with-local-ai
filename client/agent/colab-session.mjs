// Connects the local helper to the configured Cloudflare relay backed by Google Colab.
import readline from 'node:readline';
import {RELAY_ORIGIN,requireRelayOrigin} from './deployment.mjs';

export function validateRelayKey(value){
  if(typeof value!=='string'||!/^\S{16,4096}$/.test(value.trim()))throw new Error('Enter your Qwen relay key (at least 16 characters, no spaces).');
  return value.trim();
}

export function validColabUrl(value){
  if(typeof value!=='string'||!value.trim())return null;
  try{
    const url=new URL(value.trim());
    return url.protocol==='https:'&&url.hostname==='colab.research.google.com'&&!url.username&&!url.password?url.href:null;
  }catch{return null;}
}

export function colabFamilyLabel(modelName){
  return typeof modelName==='string'&&/\b(?:muse|glimmer)\b/i.test(modelName)?'Muse':'Qwen';
}

export function colabStatusView(body){
  if(!body||typeof body!=='object')return {server:'offline'};
  const server=typeof body.colab_server==='string'&&body.colab_server?body.colab_server:body.server;
  const target=body.active_backend==='cloud'?body.colab_target:body;
  const info=target&&typeof target==='object'?target:{};
  return {
    server,
    num_ctx:info.num_ctx,
    num_batch:info.num_batch,
    model_size:info.model_size,
    model_name:info.model_name,
    quant:info.quant,
    colab_url:body.colab_url,
    boot:body.boot,
    shutting_down:body.shutting_down,
  };
}

export function validateColabSession(session){
  const service=requireRelayOrigin();
  if(!session||typeof session!=='object')throw new Error('Invalid Colab relay session.');
  if(session.relay!==service||session.host!=='colab')throw new Error('Invalid Colab relay session origin or host.');
  validateRelayKey(session.key);
  const num_ctx=Number.isInteger(session.num_ctx)&&session.num_ctx>=2048&&session.num_ctx<=262144?session.num_ctx:32768;
  const num_batch=Number.isInteger(session.num_batch)&&session.num_batch>=32&&session.num_batch<=2048?session.num_batch:128;
  const model_size=typeof session.model_size==='string'&&/^[1-9][0-9]{0,3}B$/.test(session.model_size)?session.model_size:'';
  const model_name=typeof session.model_name==='string'&&/^[A-Za-z0-9 ._()+/-]{1,80}$/.test(session.model_name.trim())?session.model_name.trim():'';
  const quant=typeof session.quant==='string'&&/^[A-Za-z0-9_.-]{1,40}$/.test(session.quant)?session.quant:'';
  const colab_url=validColabUrl(session.colab_url)||'https://colab.research.google.com/';
  return {relay:service,host:'colab',key:session.key.trim(),num_ctx,num_batch,model_size,quant,colab_url,...(model_name?{model_name}:{})};
}

/** Verify the relay key against /v1/status and read the live Colab server metadata. */
export async function connectColabSession({key,fetcher=fetch,signal}={}){
  const service=requireRelayOrigin();
  const cleanKey=validateRelayKey(key);
  let response;
  try{
    response=await fetcher(service+'/v1/status',{
      method:'GET',
      headers:{'x-relay-key':cleanKey},
      redirect:'error',
      signal:signal??AbortSignal.timeout(15000),
    });
  }catch(error){
    if(signal?.aborted)throw error;
    throw new Error('Could not reach the Qwen relay at '+service+'. Check your internet connection.');
  }
  let body=null;
  try{body=await response.json();}catch{}
  if(response.status===401||response.status===403){
    throw Object.assign(new Error('The relay rejected this key. Check your QWEN_RELAY_KEY value and try again.'),{status:response.status,code:'unauthorized'});
  }
  if(!response.ok||!body||typeof body!=='object'){
    throw Object.assign(new Error(body?.error?.message||'The Qwen relay returned HTTP '+response.status+'.'),{status:response.status});
  }
  const view=colabStatusView(body);
  const session=validateColabSession({
    relay:service,
    host:'colab',
    key:cleanKey,
    num_ctx:view.num_ctx,
    num_batch:view.num_batch,
    model_size:view.model_size,
    model_name:view.model_name,
    quant:view.quant,
    colab_url:view.colab_url,
  });
  return {session,status:body};
}

export async function requestColabShutdown(session,{fetcher=fetch,signal}={}){
  const own=validateColabSession(session);
  const response=await fetcher(own.relay+'/v1/server/shutdown',{
    method:'POST',
    headers:{'x-relay-key':own.key,'content-type':'application/json'},
    body:'{}',
    redirect:'error',
    signal:signal??AbortSignal.timeout(15000),
  });
  let body=null;try{body=await response.json();}catch{}
  if(!response.ok){
    const error=new Error(body?.error?.message||'Could not request Colab shutdown (HTTP '+response.status+').');
    error.status=response.status;throw error;
  }
  return body||{ok:true};
}

export async function promptHiddenRelayKey({input=process.stdin,output=process.stdout}={}){
  if(!input.isTTY||!output.isTTY)throw new Error('Interactive relay key entry requires a terminal. Use --relay-key-file or guided setup.');
  output.write('Qwen relay key (same QWEN_RELAY_KEY as Colab Secrets, hidden): ');
  return new Promise((resolve,reject)=>{
    let value='';
    const wasRaw=input.isRaw;
    const finish=(error,result)=>{
      input.removeListener('data',onData);
      if(typeof input.setRawMode==='function')input.setRawMode(!!wasRaw);
      input.pause();
      output.write('\n');
      error?reject(error):resolve(result);
    };
    const onData=chunk=>{
      for(const char of String(chunk)){
        if(char==='\r'||char==='\n')return finish(null,value.trim());
        if(char==='\u0003')return finish(new Error('Cancelled.'));
        if(char==='\u007f'||char==='\b')value=value.slice(0,-1);
        else if(char>=' ')value+=char;
      }
    };
    if(typeof input.setRawMode==='function')input.setRawMode(true);
    input.resume();
    input.on('data',onData);
  });
}

export {RELAY_ORIGIN};
