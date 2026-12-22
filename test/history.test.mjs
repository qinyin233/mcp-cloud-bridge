import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { BridgeStore } from '../src/db.mjs';
import { manageHistory } from '../src/history.mjs';
import { createLocalMcpHandler as makeLocal } from '../src/mcp-local.mjs';

test('retention previews without mutation and preserves live chains, groups and unmerged copies', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-history-'));
  const file = path.join(dir,'test.db');
  const store = new BridgeStore(file);
  t.after(() => {
    store.close();
    assert.equal(path.dirname(fs.realpathSync(dir)),fs.realpathSync(os.tmpdir()));
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const provider='lab';
  makeLocal({store, config:{allowedWorkspaceRoots:[dir],enabledProviders:new Map([[provider,true]]),defaultProvider:provider,providers:{[provider]:{}}}});
  const {db}=store;
  const before='2020-01-01T00:00:00.000Z';
  function make(params={},active=false){
    const {taskId}=store.createTask({provider,prompt:'history',requiredModel:'auto',requiredEffort:'auto',...params});
    if(!active){
      store.cancelTask(taskId);
      db.prepare('UPDATE tasks SET updated_at=?,completed_at=? WHERE task_id=?').run(before,before,taskId);
    }
    return taskId;
  }
  const parent=make(), child=make({parentTaskId:parent}), open=make({sessionId:store.getTask(child).sessionId},true);
  const grouped=make(), keepCopy=make(), gone=make(), groupGone=make();
  const group=id=>db.prepare("INSERT INTO task_groups(group_id,provider,max_parallel,created_at) VALUES(?,?,1,?)").run(id,provider,before);
  group('keep'); group('old');
  const member=db.prepare("INSERT INTO task_group_members VALUES(?,?,?,'[]')");
  member.run('keep','a',grouped); member.run('keep','b',open); member.run('old','a',groupGone);
  db.prepare("INSERT INTO task_timeline(task_id,kind,detail,created_at) VALUES(?,'created','{}',?)").run(gone,before);
  db.prepare("INSERT INTO task_isolation(task_id,source,workspace,mode,state,source_id,tree_id,manifest,files,bytes,skipped) VALUES(?,'s','copy','snapshot','merged','1','2','[]',0,0,0)").run(keepCopy);
  db.prepare("INSERT INTO security_events(event_type,created_at,detail) VALUES('test',?,'test')").run(before);
  const reader=new DatabaseSync(file,{readOnly:true});
  let report;
  try { report=manageHistory(reader,{days:30}); } finally { reader.close(); }
  assert.equal(report.eligibleTasks,2);
  assert.equal(report.eligibleGroups,1);
  assert.equal(report.eligibleEvents,1);
  assert.ok(store.getTask(gone));
  assert.throws(()=>manageHistory(db,{days:0,apply:true}));
  manageHistory(db,{days:30,apply:true});
  assert.equal(store.getTask(gone),null);
  assert.equal(store.getTask(groupGone),null);
  for(const id of [parent,child,open,grouped,keepCopy]) assert.ok(store.getTask(id));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM task_timeline').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM security_events').get().n,0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(manageHistory(db,{days:30}).eligibleTasks,0);
  if(process.platform!=='win32' && fs.realpathSync(dir).startsWith('/tmp/')) assert.equal(fs.statSync(file).mode&0o077,0);
});
