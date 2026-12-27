import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  planPaperBatch,
  runPaperBatch,
} from '../public/grading/paper-batch.js';
import { buildQueueFiles } from '../public/queue/selectors.js';
import { bindPaperBatch } from '../public/app/paper-batch-panel.js';
import { createDeferred } from './helpers/deferred.mjs';

const question = (id) => ({ id, box: { x: id === 'F' ? 0.1 : 0.5 } });
const done = (unresolvedCount = 0) => ({
  completeEvent: { persisted: true, summary: { unresolvedCount } },
});

function options() {
  return {
    queue: buildQueueFiles({
      folder: {
        configured: true,
        files: [3, 2, 1, 4].map((n) => ({ name: n + '.png', mtimeMs: n })),
      },
    }),
    config: {
      provider: { active: 'google', hasGoogleApiKey: true },
      scanner: { rotation: 90, frontTemplateId: 'F', backTemplateId: 'B' },
      grading: { concurrency: 2 },
    },
    folderKey: 'folder',
    isGraded: () => false,
    templateId: '__auto_match__',
    templates: ['F', 'B'].map((id) => ({
      id,
      name: id,
      questions: [question(id)],
    })),
  };
}
const images = {
  load: async (page, folder, rotation) => ({
    width: 200,
    height: 200,
    name: page.name,
    rotation,
    toDataURL: () => page.name,
  }),
  crop: (canvas, box) => [canvas.name, canvas.rotation, box.x],
};

test('整卷批次先配对再跳过已评页，使用批次开始时的模板和旋转角，按文件独立提交', async () => {
  const input = options();
  input.isGraded = (page) => page.name === '1.png';
  const plan = planPaperBatch(input);
  input.templates[1].questions[0].box.x = 0.8;
  input.config.scanner.rotation = 0;
  const submitted = [];
  const gate = createDeferred();
  const run = runPaperBatch(plan, {
    ...images,
    postPaper: async ({ body }) => {
      submitted.push(body);
      if (body.sourceFile === '2.png') await gate.promise;
      return done();
    },
  });
  await nextTurn();
  assert.deepEqual(
    submitted.map((p) => p.sourceFile),
    ['2.png', '3.png', '4.png'],
  );
  assert.deepEqual(
    submitted.map((p) => p.pairing.partner),
    ['1.png', '4.png', '3.png'],
  );
  assert.deepEqual(
    submitted.map((p) => p.templateId),
    ['B', 'F', 'B'],
  );
  assert.deepEqual(submitted[0].items[0].image, ['2.png', 90, 0.5]);
  assert.ok(
    submitted.every(
      (p) =>
        p.onlyUngraded &&
        p.expectedConfigVersion === plan.expectedConfigVersion,
    ),
  );
  gate.resolve();
  assert.equal((await run).saved, 3);
});

test('双面队列固定选正面模板时显示冲突页数，取消不启动，确认后仍允许固定使用', async (t) => {
  const input = options();
  input.templates[0].pageSide = 'front';
  const elements = new Map();
  const getElement = (id) => {
    if (!elements.has(id))
      elements.set(
        id,
        Object.assign(new EventTarget(), {
          classList: { toggle() {} },
          showModal() {
            this.open = true;
          },
          close() {
            this.open = false;
          },
        }),
      );
    return elements.get(id);
  };
  getElement('activeTemplateSelect').value = 'F';
  let permit = false,
    checks = 0;
  const prompts = [];
  const dispose = bindPaperBatch({
    getElement,
    state: { config: input.config, templates: input.templates, gradeRecords: {} },
    getActiveQueueFiles: () => input.queue,
    getActiveFolderKey: () => input.folderKey,
    getCachedEntryForQueueItem: () => null,
    cancelAutoNext() {},
    confirmTemplateConflict: (msg) => {
      prompts.push(msg);
      return permit;
    },
    recordWriter: {
      flush: async () => {
        checks++;
        return false;
      },
    },
  });
  t.after(dispose);
  getElement('btnBatchGrade').dispatchEvent(new Event('click'));
  assert.match(getElement('paperBatchPlan').textContent, /背面用「F」.*标为正面/);
  assert.match(getElement('paperBatchStatus').textContent, /2 页的正反面与模板不一致.*题框/);
  getElement('btnBatchStart').dispatchEvent(new Event('click'));
  await nextTurn();
  assert.equal(prompts.length, 1);
  assert.equal(checks, 0);
  permit = true;
  getElement('btnBatchStart').dispatchEvent(new Event('click'));
  await nextTurn();
  assert.equal(prompts.length, 2);
  assert.equal(checks, 1);
});

test('示例卷和已变化的扫描件不能从旧队列启动连批', () => {
  for (const [state, hint] of [
    [{ activeSourceKind: 'sample' }, /示例卷/],
    [{ pageNeedsRecheck: true }, /重新打开当前页/],
  ]) {
    const elements = new Map();
    function getElement(id) {
      if (!elements.has(id)) {
        elements.set(
          id,
          Object.assign(new EventTarget(), {
            classList: { toggle() {} },
            showModal() {
              this.open = true;
            },
            close() {
              this.open = false;
            },
          }),
        );
      }
      return elements.get(id);
    }
    const dispose = bindPaperBatch({ state, getElement, cancelAutoNext() {} });
    getElement('btnBatchGrade').dispatchEvent(new Event('click'));
    assert.match(getElement('paperBatchStatus').textContent, hint);
    assert.equal(getElement('btnBatchStart').hidden, true);
    dispose();
  }
});

test('不同页面的自动题框仅用于对应页，切题和评分携带相同配置版本', async () => {
  const plan = planPaperBatch({ ...options(), templateId: '__ai_auto__' });
  assert.ok(plan.expectedGradingPolicy);
  const result = await runPaperBatch(plan, {
    ...images,
    detect: async (body) => {
      assert.equal(body.onlyUngraded, true);
      assert.equal(body.folderKey, plan.folderKey);
      assert.equal(body.expectedConfigVersion, plan.expectedConfigVersion);
      assert.equal(body.expectedGradingPolicy, plan.expectedGradingPolicy);
      assert.equal(body.image, body.sourceFile);
      if (body.sourceFile === '1.png') await nextTurn();
      return { questions: [question(body.sourceFile)] };
    },
    postPaper: async ({ body }) => {
      assert.equal(body.expectedConfigVersion, plan.expectedConfigVersion);
      assert.equal(body.expectedGradingPolicy, plan.expectedGradingPolicy);
      assert.equal(body.items[0].questionDef.id, body.sourceFile);
      assert.equal(body.items[0].image[0], body.sourceFile);
      return done();
    },
  });
  assert.equal(result.failure, undefined);
  assert.equal(result.saved, 4);
});

test('自动切题中暂停，停止发送后续评分并释放全部画布', async () => {
  const plan = planPaperBatch({ ...options(), templateId: '__ai_auto__' });
  const gate = createDeferred();
  const layouts = [],
    canvases = [];
  let paused = false,
    submitted = 0;
  const run = runPaperBatch(plan, {
    ...images,
    load: async (...args) => {
      const canvas = await images.load(...args);
      canvases.push(canvas);
      return canvas;
    },
    detect: async (body) => {
      layouts.push(body);
      await gate.promise;
      return { questions: [question('F')] };
    },
    postPaper: async () => {
      submitted++;
      return done();
    },
    shouldStop: () => paused,
  });
  await nextTurn();
  assert.deepEqual(
    layouts.map((x) => x.image),
    ['1.png', '2.png'],
  );
  assert.ok(layouts.every((x) => x.onlyUngraded && x.expectedConfigVersion));
  paused = true;
  gate.resolve();
  const result = await run;
  assert.equal(result.paused, true);
  assert.equal(submitted, 0);
  assert.equal(canvases.length, 2);
  assert.ok(canvases.every((c) => c.width === 0 && c.height === 0));
});

test('整卷遇到断流或待核暂停时等待其他已提交页保存，后续页保持未评', async () => {
  for (const fault of ['stream', 'pending']) {
    const plan = planPaperBatch(options());
    plan.pauseOnUnresolved = true;
    const gate = createDeferred();
    const calls = [];
    const run = runPaperBatch(plan, {
      ...images,
      postPaper: async ({ body }) => {
        calls.push(body.sourceFile);
        if (body.sourceFile === '1.png') {
          return fault === 'stream'
            ? { streamError: true, errorMessage: '断流' }
            : done(1);
        }
        await gate.promise;
        return done();
      },
    });
    await nextTurn();
    gate.resolve();
    const result = await run;
    assert.deepEqual(calls, ['1.png', '2.png']);
    assert.equal(result.saved, fault === 'stream' ? 1 : 2);
    assert.equal(result.paused, true);
    assert.equal(result.pauseForReview, fault === 'pending');
    if (fault === 'stream') assert.match(result.failure, /1.png.*断流/);
  }
});

test('缺少对应面模板和重名卷在开始前拦截，另一窗口已保存的卷可跳过', async () => {
  const input = options();
  assert.throws(
    () => planPaperBatch({ ...input, templates: input.templates.slice(0, 1) }),
    /2.png.*题框/,
  );
  assert.throws(
    () => planPaperBatch({ ...input, queue: [...input.queue, input.queue[0]] }),
    /同名/,
  );
  const result = await runPaperBatch(planPaperBatch(input), {
    ...images,
    postPaper: async ({ body }) =>
      body.sourceFile === '1.png'
        ? { streamError: true, errorCode: 'ALREADY_GRADED' }
        : done(),
  });
  assert.equal(result.skipped, 1);
  assert.equal(result.saved, 3);
  assert.equal(result.paused, false);
});
