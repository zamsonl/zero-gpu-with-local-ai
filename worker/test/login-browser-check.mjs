// Real-browser check of the owner sign-in (AUTH_MODE "login") at 1280 px and at phone width
// (390 px, touch). Local dev stacks with made-up passwords and a fake model; never the live site.
//   A. Before sign-in the page shows only the sign-in screen and fetches nothing but /v1/session;
//      the Username field has focus, the fields carry the autocomplete hints, nothing overflows.
//   B. A wrong password says so and keeps the screen; Enter submits; five failures give the
//      rate-limit message.
//   C. Signing in (Enter, "Keep me signed in") loads the app and sets a strict HttpOnly cookie.
//   D. Settings > Account names the user, recommends a longer password (this one has 4 digits),
//      and Sign out returns to the sign-in screen.
//   E. Sign out on all devices signs out another browser too: its next request brings the
//      sign-in screen back with "Your session ended".
//   F. AUTH_MODE "login" without OWNER_PASSWORD: the app opens as before, with the warning strip
//      naming the command, and the page still fits the window.
// node test/run-tests.mjs test/login-browser-check.mjs /path/to/playwright/index.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {startStack} from './dev-stack.mjs';

if(!process.argv[2])throw new Error('Pass the entry path of an already installed Playwright package.');
const {chromium}=await import(pathToFileURL(path.resolve(process.argv[2])).href);
const shots=process.argv[3]?path.resolve(process.argv[3]):null;
if(shots)fs.mkdirSync(shots,{recursive:true});
const USERNAME='test-owner',PIN='5791';
const common={auth:'login',ownerUsername:USERNAME,vars:{TIMING_SCALE:'0.05',KAGGLE_CACHE_DATASET:'',KAGGLE_CACHE_ID:''}};
const [stack,open]=await Promise.all([
  startStack({...common,port:8954,mockPort:11954,state:'.test-state/login-browser',ownerPassword:PIN}),
  startStack({...common,port:8955,mockPort:11955,state:'.test-state/login-browser-open'}),
]);
const result={};
let browser;
try{
  browser=await chromium.launch({headless:true});
  const newPage=async(base,{width,touch})=>{
    const context=await browser.newContext({viewport:{width,height:touch?844:860},isMobile:touch,hasTouch:touch});
    const page=await context.newPage();
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    const api=[];page.on('request',request=>{const url=new URL(request.url());if(url.pathname.startsWith('/v1/'))api.push(request.method()+' '+url.pathname);});
    await page.goto(base,{waitUntil:'networkidle'});
    return {page,context,errors,api};
  };
  const fits=page=>page.evaluate(()=>({scroll:document.documentElement.scrollWidth,width:innerWidth,bodyScroll:document.body.scrollWidth}));
  const shot=async(page,name)=>{if(shots)await page.screenshot({path:path.join(shots,name+'.png')});};
  const loginShown=page=>page.waitForSelector('#login:not([hidden])',{state:'visible',timeout:10000});
  // Settings sits at the foot of the chats list, which is a drawer on a phone.
  const openSettings=async(page,touch)=>{
    if(touch){await page.tap('#sidebar-open');await page.waitForSelector('#settings-open',{state:'visible'});await page.tap('#settings-open');}
    else await page.click('#settings-open');
  };

  for(const viewport of [{width:1280,touch:false},{width:390,touch:true}]){
    const tag=viewport.width+'px';
    await stack.sql("DELETE FROM state WHERE k LIKE 'login_fail:%'");
    const {page,context,errors,api}=await newPage(stack.url,viewport);
    // A. Only the sign-in screen, and only the public session check.
    await loginShown(page);
    assert.equal(await page.isVisible('#app'),false,'the app is hidden');
    assert.deepEqual(api,['GET /v1/session'],'nothing private is fetched before sign-in');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'login-username','Username has focus');
    const fields=await page.evaluate(()=>({
      user:document.getElementById('login-username').getAttribute('autocomplete'),
      pass:document.getElementById('login-password').getAttribute('autocomplete'),
      type:document.getElementById('login-password').type,
      remember:document.querySelector('label[for="login-remember"]').textContent.trim(),
      button:document.getElementById('login-submit').textContent.trim(),
      app:document.querySelector('.login-app').textContent.trim(),
      title:document.title,
    }));
    assert.deepEqual(fields,{user:'username',pass:'current-password',type:'password',remember:'Keep me signed in on this device',button:'Sign in',app:'Heretic Qwen',title:'Sign in – Heretic Qwen'});
    const size=await fits(page);
    assert(size.scroll<=size.width&&size.bodyScroll<=size.width,`no sideways scroll at ${tag}: ${JSON.stringify(size)}`);
    const card=await page.locator('.login-card').boundingBox();
    assert(card.x>=15.5&&card.x+card.width<=viewport.width-15.5,`card keeps a 16px gutter at ${tag}: ${JSON.stringify(card)}`);
    await shot(page,`login-${tag}`);
    // Keyboard: Tab goes Username, Password, Keep me signed in, Sign in.
    if(!viewport.touch){
      const order=[];for(let i=0;i<3;i++){await page.keyboard.press('Tab');order.push(await page.evaluate(()=>document.activeElement?.id));}
      assert.deepEqual(order,['login-password','login-remember','login-submit']);
      await page.focus('#login-username');
    }

    // B. A wrong password, submitted with Enter.
    await page.fill('#login-username',USERNAME);
    await page.fill('#login-password','0000');
    await page.press('#login-password','Enter');
    await page.waitForSelector('#login-error:not([hidden])');
    assert.equal(await page.locator('#login-error').innerText(),'Wrong username or password.');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'login-password','back in Password to try again');
    assert.equal(await page.getAttribute('#login-password','aria-invalid'),'true');
    assert.equal(await page.isVisible('#app'),false);
    await shot(page,`login-error-${tag}`);

    // C. The right password, Keep me signed in, Enter.
    await page.fill('#login-password',PIN);
    if(viewport.touch)await page.tap('#login-remember');else await page.check('#login-remember');
    await page.press('#login-password','Enter');
    await page.waitForSelector('#app:not([hidden])',{timeout:10000});
    await page.waitForFunction(()=>document.getElementById('status-label').textContent!=='Checking');
    assert.equal(await page.isVisible('#login'),false);
    assert(api.includes('GET /v1/chats')&&api.includes('GET /v1/status'),'the app loads after sign-in: '+api.join(', '));
    assert.equal(api.indexOf('POST /v1/login'),api.lastIndexOf('POST /v1/login')-1,'two sign-in attempts');
    assert(api.indexOf('GET /v1/chats')>api.lastIndexOf('POST /v1/login'),'chats only after sign-in');
    assert.notEqual(await page.title(),'Sign in – Heretic Qwen');
    const cookies=await context.cookies(stack.url);
    const cookie=cookies.find(c=>c.name==='__Host-qwen_session');
    assert(cookie,'the session cookie is kept: '+JSON.stringify(cookies.map(c=>c.name)));
    assert.equal(cookie.httpOnly,true);assert.equal(cookie.secure,true);assert.equal(cookie.sameSite,'Strict');assert.equal(cookie.path,'/');
    assert(Math.abs(cookie.expires-(Date.now()/1000+30*86400))<300,'kept for 30 days');
    assert.equal(await page.evaluate(()=>document.cookie.includes('qwen_session')),false,'scripts cannot read it');
    await shot(page,`app-${tag}`);

    // D. Settings > Account.
    await openSettings(page,viewport.touch);
    await page.waitForSelector('.settings-dialog[open]');
    const account=page.locator('.settings-section',{has:page.locator('.settings-section-title',{hasText:'Account'})});
    await account.scrollIntoViewIfNeeded();
    const text=await account.innerText();
    assert(text.includes(`Signed in as ${USERNAME}.`),text);
    assert(text.includes('shorter than 12 characters'),text);
    assert(text.includes('npx wrangler secret put OWNER_PASSWORD'),text);
    const dialogSize=await fits(page);assert(dialogSize.scroll<=dialogSize.width,'Settings fits at '+tag);
    const buttons=await account.locator('button').allInnerTexts();
    assert.deepEqual(buttons.map(b=>b.trim()),['Sign out','Sign out on all devices']);
    await shot(page,`account-${tag}`);
    await Promise.all([page.waitForEvent('load'),account.getByRole('button',{name:'Sign out',exact:true}).click()]);
    await loginShown(page);
    assert.equal((await context.cookies(stack.url)).some(c=>c.name==='__Host-qwen_session'),false,'Sign out removed the cookie');
    assert.deepEqual(errors,[]);
    result[tag]={signIn:'ok',wrongPassword:'shown',account:'ok',signOut:'ok'};
    await context.close();
  }

  // B (rate limit). Five failures from this browser, then the limit's message.
  await stack.sql("DELETE FROM state WHERE k LIKE 'login_fail:%'");
  {
    const {page,context,errors}=await newPage(stack.url,{width:390,touch:true});
    await loginShown(page);
    await page.fill('#login-username',USERNAME);
    for(let i=0;i<6;i++){
      await page.fill('#login-password','111'+i);
      await page.press('#login-password','Enter');
      await page.waitForFunction(()=>!document.getElementById('login-submit').disabled&&!document.getElementById('login-error').hidden);
    }
    const message=await page.locator('#login-error').innerText();
    assert.equal(message,'Too many failed sign-ins from this network. Try again in 15 minutes.');
    await shot(page,'login-limited-390px');
    assert.deepEqual(errors,[]);
    result.rateLimit=message;
    await context.close();
  }
  await stack.sql("DELETE FROM state WHERE k LIKE 'login_fail:%'");

  // E. Sign out on all devices reaches another browser.
  {
    const signIn=async viewport=>{
      const opened=await newPage(stack.url,viewport);
      await loginShown(opened.page);
      await opened.page.fill('#login-username',USERNAME);await opened.page.fill('#login-password',PIN);
      await opened.page.click('#login-submit');
      await opened.page.waitForSelector('#app:not([hidden])');
      return opened;
    };
    const laptop=await signIn({width:1280,touch:false});
    const phone=await signIn({width:390,touch:true});
    const phoneCookie=(await phone.context.cookies(stack.url)).find(c=>c.name==='__Host-qwen_session');
    assert.equal(phoneCookie.expires,-1,'without Keep me signed in: a browser-session cookie');
    await openSettings(laptop.page,false);
    await laptop.page.waitForSelector('.settings-dialog[open]');
    await laptop.page.getByRole('button',{name:'Sign out on all devices'}).click();
    await laptop.page.waitForSelector('.dialog:not(.settings-dialog)[open]');
    assert((await laptop.page.locator('.dialog:not(.settings-dialog)[open]').innerText()).includes('this one included'));
    await Promise.all([laptop.page.waitForEvent('load'),laptop.page.getByRole('button',{name:'Sign out everywhere'}).click()]);
    await loginShown(laptop.page);
    // The phone still shows the app until it next asks the server for something.
    await openSettings(phone.page,true);
    await loginShown(phone.page);
    assert.equal(await phone.page.locator('#login-lead').innerText(),'Your session ended. Sign in again to continue.');
    assert.equal(await phone.page.locator('dialog[open]').count(),0,'Settings closed behind the sign-in screen');
    assert.equal(await phone.page.isVisible('#app'),false);
    await shot(phone.page,'session-ended-390px');
    await phone.page.fill('#login-username',USERNAME);await phone.page.fill('#login-password',PIN);
    await Promise.all([phone.page.waitForEvent('load'),phone.page.press('#login-password','Enter')]);
    await phone.page.waitForSelector('#app:not([hidden])');
    assert.equal(await phone.page.isVisible('#login'),false,'signed in again after the reload');
    assert.deepEqual([...laptop.errors,...phone.errors],[]);
    result.signOutEverywhere='the other browser was asked to sign in again';
    await laptop.context.close();await phone.context.close();
  }

  // F. No OWNER_PASSWORD yet: open as before, with the warning.
  for(const viewport of [{width:1280,touch:false},{width:390,touch:true}]){
    const tag=viewport.width+'px';
    const {page,context,errors,api}=await newPage(open.url,viewport);
    await page.waitForSelector('#site-warning:not([hidden])');
    assert.equal(await page.isVisible('#login'),false);
    assert(await page.isVisible('#app'));
    const warning=await page.locator('#site-warning').innerText();
    assert(warning.includes('anyone with this link can use this site'),warning);
    assert.equal(await page.locator('#site-warning code').innerText(),'npx wrangler secret put OWNER_PASSWORD');
    assert(api.includes('GET /v1/chats'),'the app loads without a sign-in');
    const layout=await page.evaluate(()=>({scrollW:document.documentElement.scrollWidth,w:innerWidth,appBottom:document.getElementById('app').getBoundingClientRect().bottom,h:innerHeight,composer:document.getElementById('composer').getBoundingClientRect().bottom}));
    assert(layout.scrollW<=layout.w,`no sideways scroll at ${tag}: ${JSON.stringify(layout)}`);
    assert(Math.abs(layout.appBottom-layout.h)<=1,`the app still ends at the window's bottom at ${tag}: ${JSON.stringify(layout)}`);
    assert(layout.composer<=layout.h,`the composer stays on screen at ${tag}`);
    await shot(page,`warning-${tag}`);
    assert.deepEqual(errors,[]);
    result['warning-'+tag]=warning.replace(/\s+/g,' ');
    await context.close();
  }
  console.log(JSON.stringify({passed:true,...result},null,2));
}finally{
  await browser?.close();await Promise.all([stack.stop(),open.stop()]);
}
