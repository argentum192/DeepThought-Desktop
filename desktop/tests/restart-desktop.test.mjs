import test from 'node:test';
import assert from 'node:assert/strict';
import { stopSourceServer } from '../../scripts/restart-desktop.mjs';
import { defaultControlPipeName } from '../lib/instance-control.mjs';
import { checkDailyService, validatePageBlanksResponse } from '../public/daily/batch.js';

test('restart: verify this installation and wait for port release without killing other processes', async () => {
  const root = process.cwd();
  const record = { pid: 77, installRoot: root, pipeName: defaultControlPipeName(root), listenPort: 4318, token:'a'.repeat(48) };
  const actions = [];
  let busy = 2;
  const opts = {root, busy:async()=>busy-- > 0, wait:async()=>{}, read:async()=>JSON.stringify(record),
    send:async (pipe, line)=>{
      assert.equal(pipe,record.pipeName);
      const [command, key] = line.split(' ');
      assert.equal(key, record.token);
      actions.push(command);
      return command==='STATUS' ? JSON.stringify({...record,ok:true}) : 'BYE';
    }};
  await stopSourceServer(opts);
  assert.deepEqual(actions,['STATUS','CLOSE']);
  await stopSourceServer(opts);
  assert.equal(actions.length,2);
  for(const wrong of [{pid:22},{installRoot:root+'-other'},{listenPort:4321},{ok:false}]){
    await assert.rejects(stopSourceServer({...opts,busy:async()=>true,send:async(_,line)=>{
      assert.match(line,/^STATUS /);
      return JSON.stringify({...record,ok:true,...wrong});
    }}),/无法确认/);
  }
});

test('daily: stale service fails preflight without submitting a scan; incompatible response is not saved',async()=>{
  const request = async (path,body)=>{
    assert.equal(path,'/api/daily/capabilities');
    assert.equal(body,undefined);
    return {crossReview:1,singleSide:true};
  };
  await checkDailyService(request);
  await assert.rejects(checkDailyService(async()=>({})),/重启阅卷服务/);
  await assert.rejects(checkDailyService(async()=>{throw Object.assign(Error('old'),{status:404})}),/未调用模型/);
  await assert.rejects(checkDailyService(async()=>{throw Error('network')}),/network/);
  for (const route of ['review','human']){
    const b={id:'17',max:3,score:route==='review'?3:null,audit:{v:1,route,reasonCode:'reviewed'}};
    assert.throws(()=>validatePageBlanksResponse([b],'17 | 3 | X',{requireAudit:true,deferReview:true}),/整页复核结果/);
  }
});
