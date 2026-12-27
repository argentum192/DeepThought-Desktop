import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunSession } from '../public/grading/run-session.js';
import { createGradingSession } from '../public/grading/session.js';
import { createRecordWriter } from '../public/grading/record-writer.js';
import { createGradeRecordsStore, gradeRecordVersion } from '../lib/store/grade-records.mjs';
import { saveSingleTrial } from '../public/grading/trial-record.js';
import { previewSingleTrial } from '../public/overlay/single-trial.js';
import { buildCardFooterHtml } from '../public/overlay/detail-card.js';
import { createDeferred, flushMicrotasks } from './helpers/deferred.mjs';

function rig({ manual = 0, score = 3, failWrite = false } = {}) {
  const session = createGradingSession();
  const question = { id: 'a', question: '1', maxScore: 3 };
  const old = { ...question, score: 1, route: 'single_model', fullReason: '原依据' };
  session.restore({
    items: [{ questionDef: question }], resultsById: { a: old }, manualScoresById: { a: manual },
  });
  const item = session.getRows()[0];
  const context = { fileName: 'paper.png', folderKey: 'folder', pageToken: 1, mtimeMs: 10 };
  const result = { ...old, score, fullReason: '试判依据' };
  const record = { fileName: context.fileName, mtimeMs: 10, questions: [{ ...old, manualScore: manual }] };
  const model = createDeferred();
  const choice = createDeferred();
  const events = [];
  const apiJson = async (_, options) => {
    if (!options) return { record, version: 'v1' };
    const { record: next } = JSON.parse(options.body);
    events.push(next);
    if (failWrite) throw new Error('409');
    return { ok: true, record: next, version: 'v2' };
  };
  const run = createRunSession({
    getPageContext: () => context,
    isPageTokenCurrent: (token) => context.pageToken === token,
    postQuestion: () => model.promise,
    hooks: {
      ownsItem: (it) => it === item,
      updateStage: () => events.push('changed row'),
      setResult: session.setResult,
      clearManualScore: session.clearManualScore,
      previewSingleTrial: () => { events.push('preview'); return choice.promise; },
      saveSingleTrial: (args) => saveSingleTrial({
        ...args, rows: session.getRows(), apiJson,
        writer: { hasPending: () => false, bindSavedVersion: (_, __, v) => events.push(v) },
      }),
      saveSnapshot: () => events.push('queued'),
      cacheSavedTrial: () => events.push('cached'),
    },
  });
  return { run, item, context, model, choice, events, old, result, record };
}

test('主评试判保留原成绩和依据，明确采用后只提交一次，覆盖人工零分或非零分均带记录版本', async () => {
  for (const manual of [0, 2, null]) {
    const { run, item, model, choice, events, old, result } = rig({ manual });
    assert.match(buildCardFooterHtml(item, { effectiveScore: () => manual ?? 1 }), /主评试判/);
    const pending = run.regradeQuestion(item);
    model.resolve({ result });
    await flushMicrotasks();
    assert.deepEqual(events, ['preview']);
    assert.equal(item.result, old);
    assert.equal(item.manualScore, manual);
    choice.resolve(true);
    assert.equal((await pending).applied, true);
    assert.equal(item.manualScore, null);
    assert.equal(item.result, result);
    assert.deepEqual(events[1].recordGuard, { version: 'v1', confirmManualOverwrite: true });
    assert.equal(events[1].questions[0].manualScore, null);
    assert.equal(events[1].questions[0].score, 3);
    assert.deepEqual(events.slice(2), ['v2', 'cached']);
  }
});

test('关闭、换页、手改、题目变化、试判失败、待核和写入冲突均保留旧成绩，拒绝过期响应', async () => {
  for (const reason of ['close', 'switch', 'manual', 'template', 'failed', 'unknown', 'changed', '409']) {
    const { run, item, context, model, choice, events, old, result, record } =
      rig({ score: reason === 'unknown' ? null : 3, failWrite: reason === '409' });
    const pending = run.regradeQuestion(item);
    if (reason === 'switch') context.pageToken++;
    model.resolve({ result: reason === 'failed' ? { ...result, reviewError: '503' } : result });
    await flushMicrotasks();
    if (reason === 'manual') {
      item.manualScore = 2;
      run.notifyManualOverride(item.id);
    }
    if (reason === 'template') context.templateChoice = 'other';
    if (reason === 'changed') record.questions[0].manualScore = 1;
    choice.resolve(reason !== 'close');
    assert.equal((await pending).applied, false, reason);
    assert.equal(item.manualScore, reason === 'manual' ? 2 : 0, reason);
    assert.equal(item.result, old, reason);
    assert.equal(events.filter((e) => e !== 'preview').length, reason === '409' ? 1 : 0, reason);
  }
});

test('主评试判展示新旧分值，人工 0 需要明确确认，关闭和放弃不会采用', async () => {
  class Element extends EventTarget {
    children = [];
    appendChild(el) { this.children.push(el); }
    setAttribute() {}
    showModal() {}
    close() { this.dispatchEvent(new Event('close')); }
    remove() { this.removed = true; }
  }
  for (const action of ['apply', 'discard', 'escape', 'abort', 'unknown']) {
    const doc = { body: new Element(), createElement: () => new Element() };
    const { item, result } = rig({ score: action === 'unknown' ? null : 3 });
    const controller = new AbortController();
    const preview = previewSingleTrial(item, result, controller.signal, doc);
    const dialog = doc.body.children[0];
    const [discard, adopt] = dialog.children.at(-1).children;
    if (action === 'unknown') assert.equal(adopt, undefined);
    else {
      assert.match(dialog.children.at(-2).textContent, /3 分.*人工分 0 分/);
      assert.match(adopt.textContent, /确认覆盖人工分/);
    }
    if (action === 'apply') adopt.dispatchEvent(new Event('click'));
    else if (action === 'escape') dialog.close();
    else if (action === 'abort') controller.abort();
    else discard.dispatchEvent(new Event('click'));
    assert.equal(await preview, action === 'apply');
    assert.equal(dialog.removed, true);
  }
});

test('采用试判保留其他题人工零分和依据。另一窗口只改依据也会使本次试判过期', async () => {
  for (const conflict of ['none', 'before-read', 'before-write']) {
    let db = {};
    const store = createGradeRecordsStore({
      gradeRecordsFile: 'in-memory',
      withFileLock: (_, callback) => callback(),
      readJson: async () => structuredClone(db),
      writeJson: async (_, value) => { db = structuredClone(value); },
    });
    const { item, context, result, record } = rig();
    const { folderKey, fileName } = context;
    const read = async () => (await store.loadGradeRecords(folderKey))[fileName];
    const other = { id: 'b', question: '2', maxScore: 3, score: 2, manualScore: 0, fullReason: '另一题依据' };
    const saved = await store.upsertGradeRecord(folderKey, {
      ...record, questions: [...record.questions, other],
    });
    const writer = createRecordWriter({ post: () => assert.fail('试判不得写入延迟队列') });
    writer.bindSavedVersion(folderKey, fileName, gradeRecordVersion(saved));
    const changeReason = () => store.upsertGradeRecord(folderKey, {
      ...saved, questions: saved.questions.map((q) => q.id === item.id ? { ...q, fullReason: '另一窗口修改' } : q),
    });
    let posts = 0;
    const apiJson = async (_, options) => {
      if (!options) {
        const record = await read();
        return { record, version: gradeRecordVersion(record) };
      }
      posts++;
      if (conflict === 'before-write') await changeReason();
      const record = await store.upsertGradeRecord(folderKey, JSON.parse(options.body).record);
      return { ok: true, record, version: gradeRecordVersion(record) };
    };
    if (conflict === 'before-read') await changeReason();
    const adopt = () => saveSingleTrial({
      apiJson, writer, entry: { ...context, item }, isCurrent: () => true, result,
      rows: [item, { id: other.id, questionDef: other, result: other, manualScore: 0 }],
    });
    if (conflict === 'none') await adopt();
    else await assert.rejects(adopt, /成绩与当前页不一致|成绩已变化/);
    const latest = await read();
    assert.equal(posts, conflict === 'before-read' ? 0 : 1);
    assert.equal(latest.questions[0].manualScore, conflict === 'none' ? null : 0);
    assert.equal(latest.questions[0].fullReason, conflict === 'none' ? '试判依据' : '另一窗口修改');
    assert.deepEqual(latest.questions[1], saved.questions[1]);
    assert.equal(writer.savedVersion(folderKey, fileName), gradeRecordVersion(conflict === 'none' ? latest : saved));
    assert.equal(writer.hasPending(), false);
  }
});
