const $=id=>document.getElementById(id);
const phaseLabels={
  idle:'Not started',
  checking:'Checking local tools',
  installing:'Installing local tools',
  connecting:'Connecting to Colab',
  downloading:'Preparing model files',
  loading:'Loading Qwen on Colab',
  ready:'Qwen is ready',
  running:'OpenCode is open',
  stopping:'Closing',
  stopped:'Closed',
  error:'Needs attention',
};
const activePhases=new Set(['checking','installing','connecting','downloading','loading','ready','stopping']);
const terminalPhases=new Set(['idle','stopped','error']);
let state={phase:'idle',title:'Ready when you are',detail:'Choose your project folder, start your Google Colab notebook, then open OpenCode.',events:[],rememberedKey:false,secureStorageAvailable:true,canRetry:true};
let actionError='',initialized=false,folderEdited=false,tokenChanged=false,submitting=false,eventSignature='',eventStream=null,reconnectTimer=null,reconnectAttempt=0,streamStopped=false,serverStartedAt=null,activityTouched=false,wasActive=false;
const storageKey='heretic-qwen-setup-capability';
const fragment=location.hash.slice(1),params=new URLSearchParams(fragment);
let capability=params.get('cap')||params.get('capability')||params.get('token')||fragment;
if(!/^[A-Za-z0-9_-]{32,200}$/.test(capability||'')){try{capability=sessionStorage.getItem(storageKey)||'';}catch{capability='';}}
if(/^[A-Za-z0-9_-]{32,200}$/.test(capability||'')){try{sessionStorage.setItem(storageKey,capability);}catch{};history.replaceState(null,'',location.pathname+location.search);}else capability='';

function busy(){return activePhases.has(state.phase)||submitting;}
function setError(element,message){element.textContent=message||'';element.hidden=!message;}
function clearErrors(){actionError='';for(const name of ['folder-error','token-error','form-error'])setError($(name),'');$('folder').removeAttribute('aria-invalid');$('token').removeAttribute('aria-invalid');}
function messageOf(error){return typeof error?.message==='string'?error.message:'The local setup request could not be completed.';}
function connectionNotice(message,{retry=false}={}){$('connection-message').textContent=message||'';$('connection-notice').hidden=!message;$('reconnect').hidden=!retry;}
function accessError(){$('workspace').hidden=true;$('access-error').hidden=false;$('local-connection').textContent='Local connection unavailable';}

async function api(path,body,options={}){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),options.timeout||20000);
  let response;
  try{response=await fetch(path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+capability,...(body!==undefined?{'content-type':'application/json'}:{})},body:body===undefined?undefined:JSON.stringify(body),cache:'no-store',credentials:'same-origin',signal:controller.signal});}
  catch{throw new Error('The local setup is not responding. Check that your launcher is still open.');}
  finally{clearTimeout(timer);}
  let value;
  try{value=await response.json();}catch{throw new Error('The local setup returned an unreadable response.');}
  if(!response.ok){const error=new Error(typeof value.error==='string'?value.error:value.error?.message||value.message||'The setup request was not accepted.');error.status=response.status;error.code=value.error?.code||value.code;throw error;}
  return value;
}

function formatTime(time){
  const date=new Date(time||Date.now());
  return Number.isNaN(date.getTime())?'—':new Intl.DateTimeFormat(undefined,{hour:'2-digit',minute:'2-digit',hour12:false}).format(date);
}
function renderEvents(events){
  const rows=Array.isArray(events)?events.slice(-200):[];
  const signature=JSON.stringify(rows);if(signature===eventSignature)return;eventSignature=signature;
  const list=$('events'),atBottom=list.scrollHeight-list.scrollTop-list.clientHeight<32,oldTop=list.scrollTop;
  const anchor=[...list.children].find(row=>row.offsetTop+row.offsetHeight>oldTop),anchorId=anchor?.dataset.eventId,offset=anchor?anchor.offsetTop-oldTop:0;
  const fragment=document.createDocumentFragment();
  for(const [index,event]of rows.entries()){
    const row=document.createElement('li');row.className='event-row';row.dataset.level=event.level||'info';row.dataset.eventId=String(event.id??index+'-'+event.time+'-'+event.text);
    const time=document.createElement('time');time.className='event-time';time.textContent=formatTime(event.time||event.at||event.timestamp);if(event.time)time.dateTime=String(event.time);
    const copy=document.createElement('p');copy.className='event-copy';copy.textContent=String(event.text||event.message||'');
    row.append(time,copy);fragment.append(row);
  }
  list.replaceChildren(fragment);$('empty-activity').hidden=!!rows.length;$('event-count').textContent=rows.length?String(rows.length):'';
  if(atBottom){list.scrollTop=list.scrollHeight;$('latest').hidden=true;}
  else{const next=[...list.children].find(row=>row.dataset.eventId===anchorId);list.scrollTop=next?next.offsetTop-offset:oldTop;$('latest').hidden=false;}
}

function validColab(value){try{const url=new URL(value);return url.protocol==='https:'&&url.hostname==='colab.research.google.com'?url.href:null;}catch{return null;}}

function render(next){
  if(!next||typeof next!=='object')return;
  state={...state,...(next.state&&typeof next.state==='object'?next.state:next)};
  const phase=typeof state.phase==='string'?state.phase:'idle',isBusy=busy(),running=phase==='running';
  document.body.dataset.phase=phase;
  $('status-label').textContent=phase==='installing'&&state.source==='notebook'?'Preparing Colab runtime':phaseLabels[phase]||'In progress';
  $('status-heading').textContent=state.title||phaseLabels[phase]||'Setup in progress';
  $('status-detail').textContent=state.detail||'';
  $('setup-fields').disabled=isBusy||running;
  $('busy-mark').hidden=!isBusy||running||phase==='stopping';
  $('stop-actions').hidden=!(isBusy||running);
  $('cancel').textContent=running?'Close OpenCode':phase==='stopping'?'Closing…':'Cancel setup';
  $('cancel').disabled=phase==='stopping';
  $('shutdown-colab').hidden=!running;
  $('close-help').textContent=running?'You can close this setup window. Your Colab notebook stays running until you stop it in Colab.':'Open your Colab notebook and run all cells; this page connects automatically.';
  $('start').textContent=running?'OpenCode is running':isBusy?'Connecting…':phase==='error'&&state.canRetry?'Try again':'Start Qwen';
  if(!isBusy&&!running){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 20 20');svg.setAttribute('aria-hidden','true');const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d','M4 10h12m-5-5 5 5-5 5');svg.append(path);$('start').append(svg);}
  $('start').disabled=isBusy||running||(phase==='error'&&state.canRetry===false);
  $('start-help').textContent=running?'OpenCode is connected to your Colab server.':'OpenCode opens as soon as your Colab server is ready.';
  if(!initialized){if(state.folder){$('folder').value=state.folder;folderEdited=true;}if(typeof state.browser==='boolean')$('browser').checked=state.browser;if(typeof state.resume==='boolean')$('resume').checked=state.resume;initialized=true;}
  if(state.folder&&!folderEdited&&document.activeElement!==$('folder'))$('folder').value=state.folder;
  const saved=!!state.rememberedKey;
  $('saved-token').hidden=!saved||tokenChanged;$('token-entry').hidden=saved&&!tokenChanged;$('saved-token-actions').hidden=!saved;
  $('remember-token').disabled=isBusy||running||state.secureStorageAvailable===false;
  const rememberHelp=$('remember-token').nextElementSibling?.querySelector('.help');
  if(rememberHelp)rememberHelp.textContent=state.secureStorageAvailable===false?'Secure storage is unavailable. The key is used for this launch only.':'Protected with your Windows account encryption.';
  if(state.secureStorageAvailable===false)$('remember-token').checked=false;
  if(state.error){const message=typeof state.error==='string'?state.error:state.error.message;setError($('form-error'),message||'Setup could not finish. Check the activity log.');}
  else if(actionError)setError($('form-error'),actionError);else if(phase!=='error')setError($('form-error'),'');
  const notebook=validColab(state.notebookUrl)||'https://colab.research.google.com/';
  $('notebook-link').href=notebook;
  const journey=['tools','connect','model','terminal'];
  const reported=['error','stopping','stopped'].includes(phase)?state.lastStage:phase;
  const step=['checking','folder','browser'].includes(reported)?0:reported==='installing'?(state.source==='notebook'?2:0):reported==='connecting'?1:['downloading','loading'].includes(reported)?2:['ready','running'].includes(reported)?3:-1;
  for(const [index,name] of journey.entries()){const row=document.querySelector('[data-step="'+name+'"]');if(!row)continue;const status=running||index<step?'complete':index===step?(phase==='error'?'error':['stopping','stopped'].includes(phase)?'stopped':'active'):'pending';row.dataset.state=status;row.querySelector('small').textContent={complete:'Done',active:'In progress',error:'Needs attention',stopped:'Stopped',pending:'Pending'}[status];}
  renderEvents(state.events);
  if(!terminalPhases.has(phase)&&!running&&!wasActive){if(!serverStartedAt)serverStartedAt=Date.now();if(!activityTouched)$('activity').open=true;}
  if(phase==='idle'&&!state.startedAt)serverStartedAt=null;
  if(state.startedAt){const value=new Date(state.startedAt).getTime();if(Number.isFinite(value))serverStartedAt=value;}
  wasActive=isBusy;
  $('troubleshoot-forget').disabled=isBusy||running||!state.rememberedKey;
  if(state.modelInfo){
    const family=state.modelInfo.family||'Qwen';
    const prefix=state.modelInfo.size&&state.modelInfo.size!==family?family+' '+state.modelInfo.size:(state.modelInfo.size||family);
    $('selected-model-name').textContent=[prefix,state.modelInfo.quant].filter(Boolean).join(' · ');
    $('selected-context').textContent=state.modelInfo.num_ctx?state.modelInfo.num_ctx.toLocaleString()+' tokens':'Detected from Colab';
    $('launch-model').textContent=$('selected-model-name').textContent;
  }
  if(phase==='error')$('troubleshooting').open=true;
  $('local-connection').textContent=state.connection==='retrying'?'Local setup connected · retrying the Colab relay':'Connected to local setup';
}

async function refresh(){const next=await api('/api/state');render(next);return next;}
function applyActionState(value){if(value?.phase||value?.state)render(value);}

async function connectEvents(){
  if(streamStopped||!capability)return;eventStream?.abort();const controller=new AbortController();eventStream=controller;
  try{
    const response=await fetch('/api/events',{headers:{authorization:'Bearer '+capability,accept:'text/event-stream'},cache:'no-store',credentials:'same-origin',signal:controller.signal});
    if(!response.ok||!response.body)throw new Error('Live setup updates are unavailable.');
    reconnectAttempt=0;connectionNotice('');
    const reader=response.body.getReader(),decoder=new TextDecoder();let buffer='';
    try{while(!controller.signal.aborted){const next=await reader.read();if(next.done)break;buffer+=decoder.decode(next.value,{stream:true});if(buffer.length>512*1024)throw new Error('Live setup updates exceeded the allowed size.');let boundary;
      while((boundary=buffer.search(/\r?\n\r?\n/))>=0){const match=/\r?\n\r?\n/.exec(buffer.slice(boundary));const block=buffer.slice(0,boundary);buffer=buffer.slice(boundary+match[0].length);const data=block.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');if(!data)continue;let value;try{value=JSON.parse(data);}catch{throw new Error('Live setup returned an unreadable update.');}if(value&&typeof value==='object'&&(value.phase||value.state))render(value);}
    }}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    if(!controller.signal.aborted)throw new Error('Live setup updates disconnected.');
  }catch(error){if(controller.signal.aborted||streamStopped)return;reconnectAttempt++;if(reconnectAttempt>6){connectionNotice('Live updates paused. Your last reported stage is shown.',{retry:true});$('local-connection').textContent='Live updates paused';return;}connectionNotice('Live updates disconnected. Reconnecting…');$('local-connection').textContent='Reconnecting to local setup…';clearTimeout(reconnectTimer);reconnectTimer=setTimeout(()=>{void refresh().catch(()=>{});void connectEvents();},Math.min(1000*2**(reconnectAttempt-1),10000));}
}

$('folder').addEventListener('input',()=>{folderEdited=true;$('folder').removeAttribute('aria-invalid');setError($('folder-error'),'');});
$('browse').addEventListener('click',async()=>{
  clearErrors();const button=$('browse');button.disabled=true;button.setAttribute('aria-busy','true');
  try{const result=await api('/api/folder',{},{timeout:300000});if(result.folder){$('folder').value=result.folder;folderEdited=true;}if(result.cancelled)$('folder').focus();applyActionState(result);}
  catch(error){setError($('folder-error'),messageOf(error));}
  finally{button.disabled=busy()||state.phase==='running';button.removeAttribute('aria-busy');}
});
$('open-colab').addEventListener('click',async()=>{try{await api('/api/open-colab',{});}catch(error){actionError=messageOf(error);setError($('form-error'),actionError);}});
$('troubleshoot-forget').addEventListener('click',()=>{$('forget-dialog').returnValue='';$('forget-dialog').showModal();});
$('change-token').addEventListener('click',()=>{tokenChanged=true;render(state);$('token').focus();});
$('reveal-token').addEventListener('click',()=>{const show=$('token').type==='password';$('token').type=show?'text':'password';$('reveal-token').setAttribute('aria-label',show?'Hide key':'Show key');$('reveal-token').title=show?'Hide key':'Show key';});
$('forget-token').addEventListener('click',()=>{$('forget-dialog').returnValue='';$('forget-dialog').showModal();});
$('forget-dialog').addEventListener('close',async()=>{if($('forget-dialog').returnValue!=='forget')return;$('forget-dialog').returnValue='';try{const result=await api('/api/forget-key',{});tokenChanged=false;state.rememberedKey=false;render(result?.phase||result?.state?result:state);$('token').focus();}catch(error){actionError=messageOf(error);setError($('form-error'),actionError);}});
$('shutdown-colab').addEventListener('click',async()=>{
  $('shutdown-colab').disabled=true;
  try{await api('/api/shutdown-colab',{});}
  catch(error){actionError=messageOf(error);setError($('form-error'),actionError);}
  finally{$('shutdown-colab').disabled=false;}
});
$('setup-form').addEventListener('submit',async event=>{
  event.preventDefault();if(busy()||state.phase==='running'||state.canRetry===false&&state.phase==='error')return;clearErrors();
  const folder=$('folder').value.trim(),relayKey=$('token').value.trim();
  if(!folder){setError($('folder-error'),'Choose the project folder you want Qwen to work in.');$('folder').setAttribute('aria-invalid','true');$('folder').focus();return;}
  if((!state.rememberedKey||tokenChanged)&&!/^\S{16,4096}$/.test(relayKey)){setError($('token-error'),'Paste your QWEN_RELAY_KEY (at least 16 characters, no spaces).');$('token').setAttribute('aria-invalid','true');$('token').focus();return;}
  const payload={folder,relayKey:(!state.rememberedKey||tokenChanged)?relayKey:'',rememberKey:state.rememberedKey&&!tokenChanged?true:$('remember-token').checked&&state.secureStorageAvailable!==false,browser:$('browser').checked,resume:$('resume').checked,installConsent:$('install-consent').checked};
  submitting=true;serverStartedAt=Date.now();render(state);
  try{const result=await api('/api/start',payload,{timeout:30000});$('token').value='';payload.relayKey='';applyActionState(result);if(!result?.phase&&!result?.state)await refresh();}
  catch(error){payload.relayKey='';$('token').value='';actionError=messageOf(error);setError($('form-error'),actionError);try{await refresh();}catch{};}
  finally{submitting=false;render(state);}
});
$('cancel').addEventListener('click',async()=>{if(state.phase==='stopping')return;$('cancel').disabled=true;try{const result=await api('/api/cancel',{});applyActionState(result);if(!result?.phase&&!result?.state)await refresh();}catch(error){actionError=messageOf(error);setError($('form-error'),actionError);$('cancel').disabled=false;}});
$('reconnect').addEventListener('click',async()=>{reconnectAttempt=0;connectionNotice('Reconnecting…');try{await refresh();await connectEvents();}catch(error){connectionNotice(messageOf(error),{retry:true});}});
$('activity').addEventListener('toggle',()=>{if(initialized)activityTouched=true;});
$('events').addEventListener('scroll',()=>{if($('events').scrollHeight-$('events').scrollTop-$('events').clientHeight<28)$('latest').hidden=true;});
$('latest').addEventListener('click',()=>{$('events').scrollTop=$('events').scrollHeight;$('latest').hidden=true;});

setInterval(()=>{if(!serverStartedAt){$('elapsed').textContent='';return;}const seconds=Math.max(0,Math.floor(((state.endedAt?new Date(state.endedAt).getTime():Date.now())-serverStartedAt)/1000));$('elapsed').textContent=seconds<60?seconds+'s elapsed':Math.floor(seconds/60)+'m '+String(seconds%60).padStart(2,'0')+'s elapsed';},1000);
const ping=async()=>{if(!capability)return;try{await api('/api/ping',{});}catch{}};
setInterval(()=>{void ping();},10000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)void ping();});
window.addEventListener('beforeunload',event=>{if(activePhases.has(state.phase)&&state.phase!=='running'){event.preventDefault();event.returnValue='';}});
window.addEventListener('pagehide',()=>{streamStopped=true;eventStream?.abort();clearTimeout(reconnectTimer);$('token').value='';if(capability)navigator.sendBeacon('/api/leave',new Blob([JSON.stringify({capability})],{type:'application/json'}));});

if(matchMedia('(max-width:720px)').matches)$('activity').open=false;
if(!capability)accessError();
else{try{await refresh();await ping();void connectEvents();}catch(error){if(error.status===401||error.status===403)accessError();else connectionNotice(messageOf(error),{retry:true});}}
