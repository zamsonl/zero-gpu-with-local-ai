import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {DEFAULT_CREDENTIAL_PATH,secureKeyStorageAvailable,createWindowsDpapiProtector,loadSavedRelayKey,saveRelayKey,forgetRelayKey} from '../credential-store.mjs';

const KEY='synthetic_relay_key_storage_test_8247';
async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'qwen-credential-test-'));
  t.after(async()=>{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));await fs.rm(root,{recursive:true,force:true});});
  const key=randomBytes(32),iv=randomBytes(12);
  const protector={protect:async bytes=>{const cipher=createCipheriv('aes-256-gcm',key,iv);return Buffer.concat([cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);},unprotect:async bytes=>{const cipher=createDecipheriv('aes-256-gcm',key,iv);cipher.setAuthTag(bytes.subarray(-16));return Buffer.concat([cipher.update(bytes.subarray(0,-16)),cipher.final()]);}};
  return {file:path.join(root,'vault.json'),platform:'win32',protector,root};
}
test('encrypted save/load replaces atomically and forgetting removes only the selected credential',async t=>{
  const f=await fixture(t);assert.equal(await loadSavedRelayKey(f),null);
  const result=await saveRelayKey(KEY,f);assert.equal(result.protected,true);
  const encoded=await fs.readFile(f.file,'utf8');assert(!encoded.includes(KEY));assert.equal(JSON.parse(encoded).protection,'windows-dpapi-current-user');
  assert.equal(await loadSavedRelayKey(f),KEY);
  const replacement=KEY+'_new';await saveRelayKey(replacement,f);assert.equal(await loadSavedRelayKey(f),replacement);
  assert.deepEqual(await fs.readdir(f.root),['vault.json']);
  assert.equal(await forgetRelayKey(f),true);assert.equal(await forgetRelayKey(f),false);assert.equal(await loadSavedRelayKey(f),null);
});
test('invalid or unavailable credentials fail safely without exposing key text or plaintext fallback',async t=>{
  const f=await fixture(t);
  for(const bad of ['short','has spaces in key','x'.repeat(5000)])await assert.rejects(saveRelayKey(bad,f),error=>error.code==='INVALID_RELAY_KEY'&&!error.message.includes(bad));
  assert.equal(secureKeyStorageAvailable('linux'),false);assert.equal(secureKeyStorageAvailable('win32'),true);
  await assert.rejects(saveRelayKey(KEY,{...f,platform:'linux'}),error=>error.code==='SECURE_STORAGE_UNAVAILABLE'&&!error.message.includes(KEY));
  assert.deepEqual(await fs.readdir(f.root),[]);
  await saveRelayKey(KEY,f);
  await assert.rejects(loadSavedRelayKey({...f,platform:'darwin'}),{code:'SECURE_STORAGE_UNAVAILABLE'});
  await assert.rejects(loadSavedRelayKey({...f,protector:{unprotect:async()=>{throw new Error(KEY);}}}),error=>error.code==='SAVED_KEY_UNAVAILABLE'&&!error.message.includes(KEY));
});
test('corrupt, oversized, extra-field and decrypted malformed stores are rejected',async t=>{
  const f=await fixture(t);
  for(const value of ['{',JSON.stringify({version:1,protection:'plaintext',ciphertext:KEY}),JSON.stringify({version:1,protection:'windows-dpapi-current-user',ciphertext:'YQ==',key:KEY}),'x'.repeat(17000)]){
    await fs.writeFile(f.file,value);await assert.rejects(loadSavedRelayKey(f),error=>error.code==='SAVED_KEY_UNAVAILABLE'&&!error.message.includes(KEY));
  }
  await saveRelayKey(KEY,f);
  await assert.rejects(loadSavedRelayKey({...f,protector:{unprotect:async()=>Buffer.from('short')}}),{code:'SAVED_KEY_UNAVAILABLE'});
});
test('failed replacement keeps the previous saved key and erases its temporary encrypted file',async t=>{
  const f=await fixture(t);await saveRelayKey(KEY,f);
  await assert.rejects(saveRelayKey(KEY+'_new',{...f,fs:{...fs,rename:async()=>{throw new Error(KEY);}}}),error=>error.code==='SAVED_KEY_WRITE_FAILED'&&!error.message.includes(KEY));
  assert.equal(await loadSavedRelayKey(f),KEY);assert.deepEqual(await fs.readdir(f.root),['vault.json']);
});
test('DPAPI child uses fixed code, clean environment and stdin rather than secret arguments',async()=>{
  let captured,received;
  const protector=createWindowsDpapiProtector({env:{SystemRoot:'C:\\Windows',PATH:'safe',QWEN_RELAY_KEY:KEY,OPENAI_API_KEY:'unrelated'},spawnProcess:(command,args,options)=>{
    captured={command,args,options};const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr={resume(){}};child.stdin=new EventEmitter();child.stdin.end=value=>{received=value;queueMicrotask(()=>{child.stdout.emit('data',Buffer.from('protected result').toString('base64'));child.emit('close',0);});};return child;
  }});
  assert.equal((await protector.protect(Buffer.from(KEY))).toString(),'protected result');
  assert.equal(Buffer.from(received,'base64').toString(),KEY);assert(!JSON.stringify(captured).includes(KEY));assert.equal(captured.options.env.QWEN_RELAY_KEY,undefined);assert.equal(captured.options.env.OPENAI_API_KEY,undefined);assert.equal(captured.options.shell,false);assert.equal(captured.options.windowsHide,true);
  const script=Buffer.from(captured.args.at(-1),'base64').toString('utf16le');assert(script.includes('CurrentUser'));assert(!script.includes(KEY));assert(script.includes('[Console]::In.ReadToEnd()'));
});
test('actual Windows account encryption roundtrips only a synthetic key', {skip:process.platform!=='win32'},async t=>{
  const f=await fixture(t);delete f.protector;
  await saveRelayKey(KEY,f);assert.equal(await loadSavedRelayKey(f),KEY);
  assert(!String(await fs.readFile(f.file)).includes(KEY));assert(DEFAULT_CREDENTIAL_PATH.endsWith('relay-key.dpapi.json'));
});
test('a broken DPAPI input pipe stops its helper and exposes only a safe error',async()=>{
  let killed=0;
  const protector=createWindowsDpapiProtector({spawnProcess:()=>{
    const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr={resume(){}};child.stdin=new EventEmitter();child.stdin.end=()=>queueMicrotask(()=>child.stdin.emit('error',new Error(KEY)));child.kill=()=>{killed++;};return child;
  }});
  await assert.rejects(protector.protect(Buffer.from(KEY)),error=>error.code==='SAVED_KEY_UNAVAILABLE'&&!error.message.includes(KEY));assert.equal(killed,1);
});
