import assert from 'node:assert/strict';
import {test,before,after} from 'node:test';
import {parseAgentMessages,ACTION_SCHEMA} from '../src/agent.js';
import {startStack} from './dev-stack.mjs';

let stack;
before(async()=>{stack=await startStack({port:8857,mockPort:11557,state:'.test-state/agent',vars:{TIMING_SCALE:'0.1'}});});
after(async()=>{await stack?.stop();});

test('agent validation rejects unsupported roles and oversized context',()=>{
  assert.throws(()=>parseAgentMessages({messages:[{role:'tool',content:'x'}]},100));
  assert.throws(()=>parseAgentMessages({messages:[{role:'user',content:'xx'}]},1));
  assert.equal(ACTION_SCHEMA.properties.action.enum.length,11);
  assert(ACTION_SCHEMA.required.includes('content'));
});

test('coding helper step requires relay key and runs against the connected Colab server',async()=>{
  const before=stack.mock.stats().chatCalls;
  const denied=await fetch(stack.url+'/v1/agent/step',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({messages:[{role:'user',content:'Must require key.'}]})});
  assert.equal(denied.status,401);
  assert.equal(stack.mock.stats().chatCalls,before);

  const ok=await fetch(stack.url+'/v1/agent/step',{method:'POST',headers:{'content-type':'application/json','x-relay-key':stack.relayKey},body:JSON.stringify({messages:[{role:'user',content:'Inspect the project.'}]})});
  assert.equal(ok.status,200);
  const events=(await ok.text()).trim().split('\n').map(JSON.parse);
  assert.equal(events.at(-1).event,'done');
  assert.equal(events.at(-1).action.action,'answer');
  assert.equal(stack.mock.stats().chatCalls,before+1);
});
