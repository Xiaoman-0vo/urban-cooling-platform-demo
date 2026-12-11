import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {clientAddress,createAccountService} from '../server/account-service.mjs';
import {createAgentServer} from '../server/agent-server.mjs';
import {loadProjectCatalog} from '../server/agent-tools.mjs';

const password='registration-test-passphrase';
const catalog=await loadProjectCatalog(fileURLToPath(new URL('../',import.meta.url)));

async function serve(t,filename,options={}) {
  const accounts=createAccountService({filename,...options});
  const server=createAgentServer({accounts,catalog,port:0});
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const base=`http://127.0.0.1:${server.address().port}/api/agent`;
  let closed=false;
  const close=async()=>{
    if(closed)return;closed=true;
    await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});
    accounts.close();
  };
  t.after(close);
  async function request(path,{method='GET',body,headers={}}={}) {
    const response=await fetch(base+path,{method,headers:{
      ...(method==='GET'?{}:{'X-UrbanCool-Agent':'1'}),
      ...(body===undefined?{}:{'Content-Type':'application/json'}),...headers,
    },body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,data:await response.json()};
  }
  return {request,close};
}

async function workspace(t) {
  const directory=await mkdtemp(join(tmpdir(),'urbancool-registration-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  return join(directory,'accounts.sqlite');
}

test('registration policy rejects unknown modes and weak or missing invite codes',async t=>{
  const filename=await workspace(t);
  assert.throws(()=>createAccountService({filename,registration:'public'}),/open、invite 或 closed/);
  assert.throws(()=>createAccountService({filename,registration:'invite'}),/URBANCOOL_INVITE_CODE/);
  assert.throws(()=>createAccountService({filename,registration:'invite',inviteCodes:['short']}),/12 至 128/);
  assert.throws(()=>createAccountService({filename,registration:'invite',inviteCodes:['',' ']}),/URBANCOOL_INVITE_CODE/);
});

test('open registration stays the local default and is reported to the page',async t=>{
  const {request}=await serve(t,await workspace(t));
  assert.deepEqual((await request('/account')).data,{enabled:true,user:null,registration:'open'});
  assert.equal((await request('/account/register',{method:'POST',body:{username:'Open_User',password}})).status,201);
});

test('invite registration needs a matching code while login is unaffected',async t=>{
  const filename=await workspace(t);
  const {request}=await serve(t,filename,{registration:'invite',inviteCodes:['team-invite-0001','second-invite-0002']});
  assert.equal((await request('/account')).data.registration,'invite');
  const missing=await request('/account/register',{method:'POST',body:{username:'Invitee',password}});
  assert.equal(missing.status,403);
  assert.equal(missing.data.error.code,'invite_required');
  const wrong=await request('/account/register',{method:'POST',body:{username:'Invitee',password,invite_code:'team-invite-0009'}});
  assert.equal(wrong.status,403);
  const accepted=await request('/account/register',{method:'POST',body:{username:'Invitee',password,invite_code:' second-invite-0002 '}});
  assert.equal(accepted.status,201);
  assert.equal((await request('/account/login',{method:'POST',body:{username:'Invitee',password}})).status,200);
});

test('closed registration refuses sign-up but existing accounts can still log in',async t=>{
  const filename=await workspace(t);
  const open=await serve(t,filename);
  assert.equal((await open.request('/account/register',{method:'POST',body:{username:'Existing',password}})).status,201);
  await open.close();
  const {request}=await serve(t,filename,{registration:'closed'});
  assert.equal((await request('/account')).data.registration,'closed');
  const refused=await request('/account/register',{method:'POST',body:{username:'Newcomer',password}});
  assert.equal(refused.status,403);
  assert.equal(refused.data.error.code,'registration_closed');
  assert.equal((await request('/account/login',{method:'POST',body:{username:'Existing',password}})).status,200);
});

test('client address uses the right-most forwarded entry only behind a trusted proxy',()=>{
  const request=forwarded=>({socket:{remoteAddress:'172.18.0.1'},headers:forwarded===undefined?{}:{'x-forwarded-for':forwarded}});
  assert.equal(clientAddress(request('198.51.100.7')),'172.18.0.1');
  assert.equal(clientAddress(request('203.0.113.9, 198.51.100.7'),true),'198.51.100.7');
  assert.equal(clientAddress(request(' 2001:db8::5 '),true),'2001:db8::5');
  assert.equal(clientAddress(request('not-an-address'),true),'172.18.0.1');
  assert.equal(clientAddress(request(''),true),'172.18.0.1');
  assert.equal(clientAddress(request(),true),'172.18.0.1');
});

async function exhaust(request,forwarded) {
  for(let attempt=0;attempt<20;attempt++){
    const reply=await request('/account/login',{method:'POST',body:{username:'Nobody',password},headers:{'X-Forwarded-For':forwarded}});
    assert.equal(reply.status,401);
  }
}

test('behind a trusted proxy each visitor gets a separate login limit',async t=>{
  const {request}=await serve(t,await workspace(t),{trustProxy:true});
  await exhaust(request,'198.51.100.7');
  const blocked=await request('/account/login',{method:'POST',body:{username:'Nobody',password},headers:{'X-Forwarded-For':'198.51.100.7'}});
  assert.equal(blocked.status,429);
  const other=await request('/account/login',{method:'POST',body:{username:'Nobody',password},headers:{'X-Forwarded-For':'203.0.113.9'}});
  assert.equal(other.status,401);
});

test('without proxy trust a forged forwarded header cannot reset the limit',async t=>{
  const {request}=await serve(t,await workspace(t));
  await exhaust(request,'198.51.100.7');
  const forged=await request('/account/login',{method:'POST',body:{username:'Nobody',password},headers:{'X-Forwarded-For':'203.0.113.9'}});
  assert.equal(forged.status,429);
});
