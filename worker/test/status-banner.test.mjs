import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs/promises';
import {BOOT_STEPS,STAGES,activeBoot,describe,describeStop,isErrorStop} from '../public/js/server-status.js';

// Exercise the real status view and its controls without creating a server or
// performing inference. The existing conversation/composer are separate DOM nodes.
const source=(await fs.readFile(new URL('../public/js/status-ui.js',import.meta.url),'utf8')).replace(/^import[^\n]*;\r?\n/gm,'').replace(/^export /gm,'');
class Element {
  constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.attributes={};this.dataset={};this.listeners={};this.hidden=false;this.disabled=false;this.className='';this.ownText='';this.style={setProperty(){}};this.classList={contains:name=>this.className.split(' ').includes(name),toggle:(name,on)=>{const values=this.className.split(' ').filter(value=>value&&value!==name);if(on)values.push(name);this.className=values.join(' ');}};}
  set textContent(value){this.ownText=String(value);this.children=[];}get textContent(){return this.ownText+this.children.map(child=>child.textContent).join('');}
  append(...items){for(let item of items.flat(Infinity).filter(item=>item!=null&&item!==false)){if(typeof item!=='object'){const text=new Element('#text');text.textContent=item;item=text;}item.parentElement=this;this.children.push(item);}}
  prepend(...items){const old=this.children;this.children=[];this.append(...items,...old);}
  replaceChildren(...items){this.children=[];this.ownText='';this.append(...items);}
  setAttribute(name,value){this.attributes[name]=String(value);if(name==='hidden')this.hidden=true;if(name==='disabled')this.disabled=true;}
  getAttribute(name){return this.attributes[name]??null;}
  hasAttribute(name){return name in this.attributes;}
  removeAttribute(name){delete this.attributes[name];}
  addEventListener(name,fn){(this.listeners[name]??=[]).push(fn);}
  async fire(name,event={}){await Promise.all((this.listeners[name]??[]).map(fn=>fn({preventDefault(){},...event})));}
  focus(){this.document.activeElement=this;}
  querySelectorAll(selector){const matches=node=>selector==='button'?node.tagName==='BUTTON':selector==='a'?node.tagName==='A':selector.startsWith('.')?node.className.split(' ').includes(selector.slice(1).split(':')[0])&&(!selector.includes(':not([disabled])')||!node.disabled):selector==='[role="menuitem"]:not([disabled])'?node.getAttribute('role')==='menuitem'&&!node.disabled:false;return this.children.flatMap(child=>[...(matches(child)?[child]:[]),...child.querySelectorAll(selector)]);}
  querySelector(selector){return this.querySelectorAll(selector)[0]??null;}
}

function fixture({storage=new Map(),storageBlocked=false,initial={server:'offline',host:'colab'},wait={startedAt:Date.now(),stage:'offline'}}={}){
  const nodes=new Map(),doc={activeElement:null,getElementById:id=>nodes.get(id)??null};
  const h=(tag,props={},...children)=>{const el=new Element(tag);el.document=doc;for(const[key,value]of Object.entries(props)){if(value==null||value===false)continue;if(key==='class')el.className=value;else if(key==='text')el.textContent=value;else if(key==='dataset')Object.assign(el.dataset,value);else if(key.startsWith('on'))el.addEventListener(key.slice(2),value);else el.setAttribute(key,value===true?'':value);}el.append(...children);return el;};
  for(const id of ['status-pill','status-label','status-detail','colab-link','banner','server','session-toggle','conversation','prompt'])nodes.set(id,h(id.includes('pill')||id.includes('toggle')?'button':'div'));
  nodes.get('colab-link').append(h('span',{class:'colab-label'}));nodes.get('server').append(nodes.get('status-pill'),nodes.get('colab-link'));
  nodes.get('conversation').textContent='An earlier saved conversation remains readable.';nodes.get('conversation').scrollTop=175;nodes.get('prompt').value='Unsent draft for this chat';
  const status=new EventTarget();Object.assign(status,{status:initial,wait,busyElsewhere:null,restartWait(){this.dispatchEvent(new Event('change'));},async refresh(){}});
  let popover=null,opened=[],logs=0,stoppedLogs=0,shown=0;
  const store={getItem:key=>{if(storageBlocked)throw Error('blocked');return storage.get(key)??null;},setItem:(key,value)=>{if(storageBlocked)throw Error('blocked');storage.set(key,value);},removeItem:key=>{if(storageBlocked)throw Error('blocked');storage.delete(key);}};
  const env={h,icon:()=>h('svg'),isTouch:()=>false,closePopover(){popover=null;},openPopover(_anchor,panel){popover=panel;return panel;},BOOT_STEPS,STAGES,activeBoot,describe,describeStop,isErrorStop,openServerLog(){},createStartupLog(){logs++;return {element:h('pre',{text:'Real notebook log fixture'}),stop(){stoppedLogs++;}};},clock:()=>'',timeAgo:()=>'',document:doc,localStorage:{getItem:()=>null,setItem(){}},sessionStorage:store,window:{open:url=>opened.push(url)},setInterval(){},requestAnimationFrame:callback=>callback()};
  const StatusView=new Function('env','with(env){'+source+';return StatusView;}')(env);
  const view=new StatusView(status);view.onShowBanner=()=>{shown++;};view.setLaunchUrls({colab:'https://colab.research.google.com/example'});view.render();
  return {view,status,nodes,storage,doc,get popover(){return popover;},get opened(){return opened;},get logs(){return logs;},get stoppedLogs(){return stoppedLogs;},get shown(){return shown;},change(value){status.status=value;status.dispatchEvent(new Event('change'));},dismiss:()=>nodes.get('banner').querySelector('.banner-dismiss'),restore:()=>nodes.get('server').querySelector('.server-status-restore')};
}
const boot=(stage,at='2026-11-08T02:00:00Z')=>({server:'offline',host:'colab',boot:{host:'colab',stage,at,detail:stage==='failed'?'The notebook could not start.':'Notebook-reported progress'}});

test('hiding the offline card preserves old messages, scroll position and the unsent prompt',async()=>{
  const f=fixture();const conversation=f.nodes.get('conversation'),prompt=f.nodes.get('prompt');const text=conversation.textContent;
  assert.equal(f.nodes.get('banner').hidden,false);assert(f.dismiss(),'Offline card needs a hide control');
  assert.equal(f.dismiss().getAttribute('aria-label'),'Hide server status');assert.equal(f.dismiss().getAttribute('aria-controls'),'banner');
  await f.dismiss().fire('click');assert.equal(f.nodes.get('banner').hidden,true);assert.equal(f.nodes.get('banner').children.length,0);
  assert.equal(conversation.textContent,text);assert.equal(conversation.scrollTop,175);assert.equal(prompt.value,'Unsent draft for this chat');
  assert.equal(f.doc.activeElement,f.nodes.get('session-toggle'));assert.equal(f.restore().hidden,false);assert.equal(f.restore().textContent,'Show startup status');
  assert.equal(f.nodes.get('colab-link').querySelector('.colab-label').textContent,'Start','Session Start must stay available');
});

test('dismissal survives chat/status rerenders and refresh in the same tab without hiding saved chats',async()=>{
  const f=fixture();await f.dismiss().fire('click');
  f.change({server:'unregistered',host:'colab'});f.change(boot('loading'));assert(f.nodes.get('banner').hidden);assert.equal(f.logs,0);
  const refreshed=fixture({storage:f.storage,initial:boot('loading')});assert(refreshed.nodes.get('banner').hidden);assert.equal(refreshed.restore().hidden,false);assert.equal(refreshed.logs,0);
  refreshed.change({server:'ready',host:'colab',num_ctx:98304});assert(refreshed.nodes.get('banner').hidden);assert(refreshed.restore().hidden);
  refreshed.change({server:'offline',host:'colab'});assert(refreshed.nodes.get('banner').hidden);assert(!refreshed.restore().hidden);
});

test('Session can restore the startup card without launching a notebook',async()=>{
  const f=fixture();await f.dismiss().fire('click');
  await f.restore().fire('click');assert.equal(f.nodes.get('banner').hidden,false);assert.equal(f.restore().hidden,true);assert.equal(f.opened.length,0);assert.equal(f.shown,1);
  assert.equal(f.doc.activeElement,f.dismiss());
});

test('Start popover opens Google Colab and links both server and Google Drive cache-builder notebooks',async()=>{
  const f=fixture();await f.dismiss().fire('click');
  await f.nodes.get('colab-link').fire('click');assert(f.popover);assert(f.nodes.get('banner').hidden,'Merely opening the Colab popover should not override dismissal');
  const downloads=f.popover.querySelectorAll('.colab-notebook-download').map(node=>node.getAttribute('href'));
  assert.deepEqual(downloads,['/notebooks/heretic-qwen-colab.ipynb','/notebooks/heretic-qwen-colab-cache.ipynb']);
  assert(!f.popover.textContent.includes('Kaggle'));
  const colab=f.popover.querySelectorAll('.host-option').find(node=>node.dataset.host==='colab');await colab.fire('click');
  assert.deepEqual(f.opened,['https://colab.research.google.com/example']);assert.equal(f.nodes.get('banner').hidden,false);assert(f.nodes.get('banner').textContent.includes('Waiting for the Colab notebook'));
  f.change(boot('loading'));assert.equal(f.nodes.get('banner').hidden,false);assert(f.nodes.get('banner').textContent.includes('Starting on Colab'));assert(f.nodes.get('banner').textContent.includes('Loading the model onto the GPU'));
  assert(f.logs>=1);assert(f.shown>=1);
});

test('hiding startup stops its inline log feed; showing it resumes the current reported log',async()=>{
  const f=fixture({initial:boot('loading')});assert.equal(f.logs,1);await f.dismiss().fire('click');assert.equal(f.stoppedLogs,1);f.view.render();assert.equal(f.logs,1);
  await f.restore().fire('click');assert.equal(f.logs,2);assert(f.nodes.get('banner').textContent.includes('Real notebook log fixture'));
});

test('a new startup failure remains visible without starting an inline log dump, and dismissing the same failure is respected',async()=>{
  const f=fixture();await f.dismiss().fire('click');f.change(boot('failed'));assert.equal(f.nodes.get('banner').hidden,false);assert(f.nodes.get('banner').textContent.includes('The Colab notebook stopped'));assert.equal(f.logs,0,'failed boot should not auto-poll inline logs');
  f.change({server:'offline',host:'colab',boot:{host:'colab',stage:'failed',at:'2026-11-08T02:10:00Z',detail:'Stopped in the Colab notebook.'}});assert(f.nodes.get('banner').textContent.includes('Open Colab to run it again.'));assert(!f.nodes.get('banner').textContent.includes('Stopped in the Colab notebook.'));assert.equal(f.logs,0);
  await f.dismiss().fire('click');f.view.render();assert(f.nodes.get('banner').hidden);
  const refreshed=fixture({storage:f.storage,initial:{server:'offline',host:'colab',boot:{host:'colab',stage:'failed',at:'2026-11-08T02:10:00Z',detail:'Stopped in the Colab notebook.'}}});assert(refreshed.nodes.get('banner').hidden);
  refreshed.change(boot('failed','2026-11-08T03:00:00Z'));assert.equal(refreshed.nodes.get('banner').hidden,false);assert.equal(refreshed.logs,0);
});

test('blocked tab storage does not prevent hiding/restoring or change server controls',async()=>{
  const f=fixture({storageBlocked:true});await f.dismiss().fire('click');assert(f.nodes.get('banner').hidden);assert.equal(f.nodes.get('colab-link').dataset.mode,'start');await f.restore().fire('click');assert(!f.nodes.get('banner').hidden);
});

const banner=f=>f.nodes.get('banner').textContent;
const startButtons=f=>f.nodes.get('banner').querySelectorAll('button').filter(node=>/Start/.test(node.textContent));

test('the header Start is a button (nothing to drag or open in a tab); Open Colab is a link to the notebook',async()=>{
  const f=fixture(),link=f.nodes.get('colab-link');
  assert.equal(link.dataset.mode,'start');assert.equal(link.getAttribute('role'),'button');assert.equal(link.hasAttribute('href'),false);assert.equal(link.draggable,false);
  await link.fire('click');assert(f.popover,'Start opens the Colab launch menu');
  await f.popover.querySelectorAll('.host-option').find(node=>node.dataset.host==='colab').fire('click');assert.equal(f.opened.length,1);
  f.change({server:'ready',host:'colab',num_ctx:98304});assert.equal(link.dataset.mode,'open');assert.equal(link.getAttribute('role'),null);assert.equal(link.href,'https://colab.research.google.com/example');assert.equal(link.target,'_blank');
});

test('reconnecting: the Colab notebook checked in, so the page waits and offers no Start',()=>{
  const f=fixture({initial:{server:'reconnecting',host:'colab',num_ctx:98304}});
  assert.equal(f.nodes.get('banner').hidden,false);assert(banner(f).includes('Reconnecting to the Colab notebook…'));assert(banner(f).includes('reconnects by itself'));
  assert.equal(startButtons(f).length,0,'no Start button while reconnecting');assert.equal(f.nodes.get('colab-link').dataset.mode,'open');
  assert.notEqual(f.nodes.get('colab-link').querySelector('.colab-label').textContent,'Start');
  const info=describe({server:'reconnecting'},null);assert.equal(info.label,'Reconnecting');assert.equal(info.tone,'warn');assert(info.summary.includes('Reconnecting to the Colab notebook'));
  assert.equal(activeBoot({server:'reconnecting',boot:{stage:'failed'}}),null);
});

test('the banner says why the server stopped, in plain words, instead of the generic offline text',()=>{
  const cases=[
    [{reason:'idle',detail:'Nobody used it for 45 minutes',idle_minutes:45},'The server shut down after 45 minutes unused.'],
    [{reason:'idle',detail:'Nobody used it for 90 minutes'},'The server shut down after 1 h 30 min unused.'],
    [{reason:'requested',detail:'The website asked it to stop'},'The website asked it to stop.'],
    [{reason:'runtime_limit',uptime_s:42300},"Colab's 12-hour session limit was reached. It had run for 11 h 45 min."],
    [{reason:'tunnel_failed'},'The Colab notebook lost its tunnel and could not reconnect.'],
    [{reason:'crashed',detail:"RuntimeError: Ollama didn't start"},"The Colab notebook crashed: RuntimeError: Ollama didn't start."],
    [{reason:'terminated',detail:"Colab ended the notebook's session"},"Colab ended the notebook's session."],
    [{reason:'replaced'},'Another Colab server took over from it.'],
    [{reason:'browser_closed'},'Disconnected automatically after the browser closed.'],
    [{reason:'start_failed',detail:'Missing GPU'},'It stopped while starting: Missing GPU.'],
  ];
  for(const [stop,title] of cases){
    assert.equal(describeStop(stop).title,title);
    const f=fixture({initial:{server:'unregistered',host:'colab',last_stop:{...stop,at:new Date().toISOString()}}});
    assert(banner(f).includes(title),banner(f));assert(!banner(f).includes("isn't running"));assert.equal(startButtons(f).length,1,'Start stays offered');
    const info=describe({server:'unregistered',last_stop:stop},null);assert(info.summary.startsWith(title));assert(info.detail.length>0);
  }
  assert.equal(describeStop(null),null);assert.equal(describeStop({reason:'unknown'}),null);
  const f=fixture({initial:{server:'offline',host:'colab',last_stop:null}});assert(banner(f).includes("The model server isn't running"));
});

test('Ready status shows connected GPU, model name, author and quantization in pill and details panel',async()=>{
  const f=fixture({initial:{server:'ready',host:'colab',gpu_name:'G4 (RTX PRO 6000 96GB)',model_name:'Qwen4 35B-A3B Uncensored',model_author:'OpenUncensored',model_size:'35B',quant:'Q8_0',num_ctx:262144,vision:true}});
  const detail=f.nodes.get('status-detail').textContent;
  assert(detail.includes('G4 (RTX PRO 6000 96GB)'),detail);
  assert(detail.includes('Qwen4 35B-A3B Uncensored'),detail);
  assert(detail.includes('by OpenUncensored'),detail);
  assert(detail.includes('Q8_0'),detail);
  await f.nodes.get('status-pill').fire('click');
  const panelText=f.popover.textContent;
  for(const expected of ['GPU','G4 (RTX PRO 6000 96GB)','Model','Qwen4 35B-A3B Uncensored','Author','OpenUncensored','Quant','Q8_0']){
    assert(panelText.includes(expected),`Missing ${expected} in ${panelText}`);
  }
});

test('manual stop recorded as start_failed stays neutral while real start failures stay err',()=>{
  const manual={reason:'start_failed',detail:'Stopped in the Colab notebook.',at:new Date().toISOString()};
  assert.equal(describeStop(manual).title,'The Colab notebook was stopped.');
  assert.equal(describeStop(manual).short,'stopped');
  const manualInfo=describe({server:'offline',last_stop:manual},null);
  assert.equal(manualInfo.tone,'neutral');
  assert.equal(manualInfo.detail,'stopped');
  const manualView=fixture({initial:{server:'offline',host:'colab',last_stop:manual}});
  assert.equal(manualView.nodes.get('banner').dataset.tone,'neutral');

  const realFail={reason:'start_failed',detail:'Missing GPU',at:new Date().toISOString()};
  assert.equal(describe({server:'offline',last_stop:realFail},null).tone,'err');
  const failView=fixture({initial:{server:'offline',host:'colab',last_stop:realFail}});
  assert.equal(failView.nodes.get('banner').dataset.tone,'err');
});
