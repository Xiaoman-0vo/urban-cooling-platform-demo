import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {createAccountService} from '../server/account-service.mjs';
import {createAgentServer} from '../server/agent-server.mjs';
import {loadProjectCatalog} from '../server/agent-tools.mjs';
import {loadHistoricalRuntime} from '../server/historical-lst.mjs';

const catalog = await loadProjectCatalog(fileURLToPath(new URL('../',import.meta.url)));
const context = {site_id:catalog.scene.site_id,scenario_id:catalog.scene.scenario_id,planning_mode:'mapped_pilot'};
const original = JSON.parse(await readFile(new URL('./fixtures/evaluation-readiness-real-case.json',import.meta.url),'utf8')).rows[0];
const password = 'shared-model-account-fixture';

test('missing V3 files are listed without enabling inference',async t => {
  const root = await mkdtemp(join(tmpdir(),'empty-temperature-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const runtime = await loadHistoricalRuntime({root});
  assert.equal(runtime.historicalTemperature,null);
  assert.equal(runtime.temperatureRuntime.status,'missing_assets');
  assert.ok(runtime.temperatureRuntime.missing_files.includes('tabular-v3/model.joblib'));
});

async function exerciseAccounts(t,runtime) {
  const directory = await mkdtemp(join(tmpdir(),'shared-temperature-'));
  const options = {filename:join(directory,'accounts.sqlite'),fetchImpl:()=>{throw Error('Unexpected language model request');}};
  let server,accounts,base;
  async function start() {
    accounts=createAccountService(options);
    server=createAgentServer({accounts,catalog,...runtime,port:0});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    base=`http://127.0.0.1:${server.address().port}/api/agent`;
  }
  async function stop() {
    if(!server?.listening)return;
    await new Promise(done=>{server.close(done);server.closeAllConnections();});
    accounts.close();
  }
  t.after(async()=>{await stop();await rm(directory,{recursive:true,force:true});});
  async function request(path,account,body) {
    const response=await fetch(base+path,{method:body?'POST':'GET',
      headers:{'Content-Type':'application/json','X-UrbanCool-Agent':'1',...(account?{Cookie:account.cookie,'X-UrbanCool-Account':account.id}:{})},
      body:body?JSON.stringify(body):undefined});
    return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
  }
  async function register(username) {
    const reply=await request('/account/register',null,{username,password});
    assert.equal(reply.status,201);return {id:reply.data.user.id,cookie:reply.cookie};
  }
  await start();
  const old=await register('existing_planner');
  await stop();await start();
  const fresh=await register('new_planner');
  const runIds=new Set();
  for(const [account,other] of [[old,fresh],[fresh,old]]) {
    const id=(await request('/sessions',account,{context})).data.session.id;
    const action=(planning_action,who=account)=>request('/chat',who,{context,session_id:id,planning_action});
    const saved=await action({type:'save_temperature_scenario',bounds_utm:original.bounds_utm});
    assert.equal(saved.status,200);
    const scenario=saved.data.session.pilot_temperature_scenarios.at(-1);
    assert.equal(scenario.result,null);
    const evaluate={type:'evaluate_temperature_scenario',scenario_id:scenario.id};
    assert.equal((await action(evaluate,other)).status,404);
    const evaluated=await action(evaluate);
    assert.equal(evaluated.status,200,JSON.stringify(evaluated.data.error));
    const result=evaluated.data.session.pilot_temperature_scenarios.at(-1).result;
    assert.deepEqual([result.observed_lst_c,result.baseline_lst_c,result.scenario_lst_c,result.predicted_delta_lst_c],[33.567,32.970,33.027,-0.058]);
    assert.equal(result.model_sha256,original.temperature.model_sha256);
    runIds.add(result.run_id);
    assert.equal((await request('/sessions/'+id,other)).status,404);
    assert.equal((await request('/sessions/'+id+'/evidence?run_id='+result.run_id,other)).status,404);
  }
  assert.equal(runIds.size,2);
}

test('new and existing accounts share the estimator with isolated results and no LLM key (fixture)',async t => {
  let calls=0;
  await exerciseAccounts(t,{historicalTemperature:{async evaluatePilot(query) {
    calls++;assert.deepEqual(query.bounds_utm,original.bounds_utm);
    return {...structuredClone(original.temperature),...query};
  }}});
  assert.equal(calls,2);
});

test('two accounts reproduce the registered 102 m² case using the mounted V3 model',
  {skip:process.env.URBANCOOL_LST_ROOT ? false : 'URBANCOOL_LST_ROOT is not mounted'},async t => {
    const runtime=await loadHistoricalRuntime();
    assert.equal(runtime.temperatureRuntime.status,'ready');
    const historical=await runtime.historicalTemperature.estimate({grid_id:context.site_id,date:'2022-09-28'});
    assert.equal(historical.observed_lst_c,33.567);
    assert.equal(historical.estimated_lst_c,32.970);
    await exerciseAccounts(t,runtime);
    const left=await runtime.historicalTemperature.evaluatePilot({...original.temperature});
    const right=await runtime.historicalTemperature.evaluatePilot({...original.temperature,bounds_utm:[412544,3389123,412550,3389140]});
    assert.deepEqual(right.compiled_features,left.compiled_features);
    assert.equal(right.predicted_delta_lst_c,left.predicted_delta_lst_c);
  });
