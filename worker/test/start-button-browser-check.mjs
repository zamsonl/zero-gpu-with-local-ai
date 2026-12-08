// Real-browser check of the Start control in Session (top right) and offline/reconnecting banners:
//   A. Session -> Start opens the Colab popover with "Open Google Colab", server notebook download,
//      and Google Drive cache builder download, at desktop (1280 px) and phone width (390 px, touch).
//      On desktop the press moves a few pixels (link-drag regression test).
//   B. A server that stopped says why (idle) instead of "isn't running", and Start stays offered.
//   C. A notebook that checked in moments ago but whose tunnel doesn't answer shows "Reconnecting to
//      the Colab notebook…" with no Start anywhere.
// node test/run-tests.mjs test/start-button-browser-check.mjs /path/to/playwright/index.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {RELAY_KEY,startStack} from './dev-stack.mjs';

if(!process.argv[2])throw new Error('Pass the entry path of an already installed Playwright package.');
const {chromium}=await import(pathToFileURL(path.resolve(process.argv[2])).href);
const stack=await startStack({port:8854,mockPort:11554,state:'.test-state/start-button',register:false});
const relay=(route,body,method='POST')=>fetch(stack.url+route,{method,headers:{'x-relay-key':RELAY_KEY,'content-type':'application/json'},body:body&&JSON.stringify(body)});
const reset=async()=>{
  await stack.sql("DELETE FROM state WHERE k IN ('boot','server_idle','server_stop','target')");
  stack.mock.setDown(false);
};
const result={};
let browser;
try{
  browser=await chromium.launch({headless:true});
  const open=async({width,touch})=>{
    const context=await browser.newContext({viewport:{width,height:touch?844:860},isMobile:touch,hasTouch:touch});
    const page=await context.newPage();
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(()=>{window.__openedUrls=[];window.open=url=>{window.__openedUrls.push(String(url));return null;};});
    await page.goto(stack.url,{waitUntil:'networkidle'});
    await page.waitForFunction(()=>document.getElementById('status-label').textContent!=='Checking');
    return {page,context,errors,press:selector=>touch?page.tap(selector):page.click(selector)};
  };
  const startFromSession=async({width,touch})=>{
    await reset();
    const {page,context,errors,press}=await open({width,touch});
    await press('#session-toggle');
    await page.waitForSelector('#colab-link[data-mode="start"]',{state:'visible'});
    const link=await page.evaluate(()=>{const a=document.getElementById('colab-link');return {text:a.textContent.trim(),role:a.getAttribute('role'),href:a.getAttribute('href'),draggable:a.draggable};});
    assert.deepEqual(link,{text:'Start',role:'button',href:null,draggable:false},'Session Start is a button');
    if(touch)await press('#colab-link');
    else{
      const box=await page.locator('#colab-link').boundingBox();const x=box.x+box.width/2,y=box.y+box.height/2;
      await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+6,y+2,{steps:4});await page.mouse.up();
    }
    await page.waitForSelector('.host-popover [data-host="colab"]:not([disabled])',{state:'visible',timeout:5000});
    const downloads=await page.locator('.host-popover .colab-notebook-download').evaluateAll(els=>els.map(e=>e.getAttribute('href')));
    assert.deepEqual(downloads,['/notebooks/heretic-qwen-colab.ipynb','/notebooks/heretic-qwen-colab-cache.ipynb']);
    await press('.host-popover [data-host="colab"]');
    await page.waitForFunction(()=>document.getElementById('banner').textContent.includes('Waiting for the Colab notebook'),null,{timeout:10000});
    const opened=await page.evaluate(()=>window.__openedUrls);
    assert.equal(opened.length,1);assert(opened[0].startsWith('https://colab.research.google.com/'));
    assert.equal(await page.isVisible('#session-rail'),false,'Session closes so the start-up card shows');
    assert.deepEqual(errors,[]);
    await context.close();
    return {opened:opened[0],downloads};
  };
  result.desktop=await startFromSession({width:1280,touch:false});
  result.phone=await startFromSession({width:390,touch:true});

  // B. The last server shut itself down after 45 minutes unused.
  await reset();
  assert.equal((await relay('/_relay/register',{target:stack.mock.url,host:'colab',num_ctx:65536,control:true})).status,200);
  assert.equal((await relay('/_relay/unregister',{target:stack.mock.url,reason:'idle',detail:'Nobody used it for 45 minutes',uptime_s:5400,idle_minutes:45})).status,200);
  {
    const {page,context,errors}=await open({width:1280,touch:false});
    const card=await page.locator('#banner').innerText();
    assert(card.includes('The server shut down after 45 minutes unused.'),card);
    assert(!card.includes("isn't running"),card);
    assert.equal(await page.locator('#banner .banner-action').innerText(),'Start server');
    assert((await page.locator('#status-detail').textContent()).includes('shut down when idle'));
    result.stopReason=card.split('\n')[0];
    assert.deepEqual(errors,[]);
    await context.close();
  }

  // C. The notebook checked in moments ago but its tunnel doesn't answer: reconnecting, no Start.
  await reset();
  assert.equal((await relay('/_relay/register',{target:stack.mock.url,host:'colab',num_ctx:65536,control:true})).status,200);
  await relay(`/_relay/command?target=${encodeURIComponent(stack.mock.url)}&idle=20&tunnel=reconnecting`,undefined,'GET');
  stack.mock.setDown(true);
  for(const viewport of [{width:1280,touch:false},{width:390,touch:true}]){
    const {page,context,errors,press}=await open(viewport);
    await page.waitForFunction(()=>document.getElementById('banner').textContent.includes('Reconnecting to the Colab notebook'));
    assert.equal(await page.locator('#banner button',{hasText:'Start'}).count(),0,'no Start on the card');
    assert.equal(await page.locator('#status-label').textContent(),'Reconnecting');
    await press('#session-toggle');
    assert.notEqual((await page.locator('#colab-link').innerText()).trim(),'Start','no Start in Session');
    assert.deepEqual(errors,[]);
    await context.close();
  }
  result.reconnecting='no Start at 1280 and 390 px';
  console.log(JSON.stringify({passed:true,...result},null,2));
}finally{
  await browser?.close();await stack.stop();
}
