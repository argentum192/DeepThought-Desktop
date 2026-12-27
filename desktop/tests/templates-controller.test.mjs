import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createTemplatesController } from '../public/templates/controller.js';
import { createRubricOptionsStore } from '../public/templates/references.js';
import { createTemplatesView } from '../public/templates/view.js';
import { createDeferred as deferred } from './helpers/deferred.mjs';

function makeEl(tag = 'div') {
  const listeners = {};
  const cls = new Set();
  const e = {
    tagName: tag.toUpperCase(),
    type: '', className: '', textContent: '', innerHTML: '', title: '',
    value: '', disabled: false, hidden: true, open: false, dataset: {}, children: [], options: [],
    style: {},
    classList: {
      add: (...n) => n.forEach((x) => cls.add(x)),
      remove: (...n) => n.forEach((x) => cls.delete(x)),
      contains: (n) => cls.has(n),
      toggle: (n, f) => {
        const next = f === undefined ? !cls.has(n) : f;
        if (next) cls.add(n); else cls.delete(n);
      },
    },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((x) => x !== fn); },
    dispatch(type, extra = {}) {
      return Promise.all((listeners[type] || []).map((fn) => fn({ target: e, preventDefault() {}, stopPropagation() {}, ...extra })));
    },
    click() { return e.dispatch('click'); },
    replaceChildren(...cs) { e.children = [...cs]; if (tag === 'select') e.options = [...cs]; },
    appendChild(c) { e.children.push(c); if (tag === 'select') e.options.push(c); return c; },
    append(...cs) { e.children.push(...cs); },
    setAttribute() {},
    contains: () => false,
    closest: () => null,
    querySelector: (sel) => (sel === 'strong' ? (e._strong ||= makeEl('strong')) : null),
    getContext: () => ({ fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {}, drawImage() {} }),
  };
  return e;
}

function makeEditorStub() {
  return {
    questions: [],
    selectedId: null,
    setQuestions(qs) {
      this.questions = qs;
      if (!qs.some((q) => q.id === this.selectedId)) this.selectedId = qs[0]?.id || null;
    },
    getSelected() {
      return this.questions.find((q) => q.id === this.selectedId) || null;
    },
    render() {},
  };
}

function makeRig({ templates, postJsonImpl, getJsonImpl, hooksExtra = {} } = {}) {
  const els = {};
  const ids = [
    'activeTemplateSelect', 'templateList', 'tplNameInput', 'tplPageSideSelect', 'tplCanvas',
    'rubricRefError', 'rubricGenSummaryBadge', 'rubricReqInput', 'rubricRefList', 'rubricRefEmpty',
    'btnClearRefFiles', 'questionEditorEmpty', 'questionEditorForm', 'btnDeleteQuestion', 'qRubricGenStatus',
    'qNumInput', 'qMaxScoreInput', 'qTitleInput', 'qStepInput', 'qTaskPackSelect', 'qRubricInput', 'qPointsInput',
    'btnUploadRefFiles', 'rubricRefFileInput', 'rubricRefDropzone', 'btnTplAiDetect', 'btnGenSingleRubric',
    'btnTplAiRubrics', 'btnTplSave', 'btnTplDelete', 'btnNewTemplate', 'btnTplUseCurrentPaper', 'tplImageFile',
  ];
  for (const id of ids) els[id] = makeEl(id === 'activeTemplateSelect' ? 'select' : 'div');
  els.activeTemplateSelect.value = 'tplA';

  const model = {
    templates: templates || [],
    editingTemplate: null,
    tplPaperCanvas: { width: 1000, height: 1400 },
    taskPacks: [],
    config: { scanner: { cropPadding: 0.012, rotation: 0 } },
  };
  const refStore = createRubricOptionsStore({ map: new Map() });
  const alerts = [];
  const confirms = [];
  let confirmAnswer = true;
  const statusList = [];
  const hooks = {
    setStatus: (m, k) => statusList.push([m, k]),
    alert: (m) => alerts.push(m),
    confirm: (m) => {
      confirms.push(m);
      return confirmAnswer;
    },
    prompt: () => '新模板名',
    renderPaperMetaStrip: () => {},
    getCurrentPaperCanvas: () => ({ width: 2000, height: 2800 }),
    ...hooksExtra,
  };

  let controller;
  const view = createTemplatesView({
    getElement: (id) => els[id] || null,
    formatSideTag: () => '',
    doc: { createElement: (t) => makeEl(t) },
    callbacks: {
      onSelectTemplate: (id) => controller.selectTemplateForEditing(id),
      onRemoveReference: (id) => controller.removeReference(id),
    },
  });

  const postCalls = [];
  const getCalls = [];
  const postJson = async (url, body) => {
    postCalls.push({ url, body });
    if (postJsonImpl) {
      const custom = await postJsonImpl(url, body);
      if (custom !== undefined) return custom;
    }
    if (url === '/api/templates') return { template: { ...body, id: body.id || 'saved-tpl' } };
    if (url === '/api/layout/detect') return { questions: [{ id: 'q-new', question: '1', maxScore: 3, box: { x: 0.1, y: 0.1, w: 0.5, h: 0.1 } }], paperTitle: 'AI标题' };
    return { ok: true };
  };
  const getJson = async (url) => {
    getCalls.push(url);
    if (getJsonImpl) return getJsonImpl(url);
    return { templates: model.templates };
  };

  const inlineEditor = makeEditorStub();
  const tplEditor = makeEditorStub();
  controller = createTemplatesController({
    model,
    refStore,
    view,
    tplEditor,
    inlineEditor,
    getElement: (id) => els[id] || null,
    postJson,
    getJson,
    deleteJson: async () => ({ ok: true }),
    cropImage: (canvas, box, opts) => `data:image/png;base64,CROP_${box?.x || 0}_${opts.maxSide || 1600}`,
    exportFullPaperJpeg: () => 'data:image/jpeg;base64,FULL2000',
    renderPaperToCanvas: () => ({ width: 1000, height: 1400 }),
    hooks,
  });

  return {
    controller, model, refStore, els, view, tplEditor, inlineEditor,
    postCalls, getCalls, alerts, confirms, statusList,
    setConfirm: (v) => { confirmAnswer = v; },
  };
}

test('B06.3 controller receives both editor instances without creating them; flows remain separate', async () => {
  const appSrc = await fs.readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const occurrences = (appSrc.match(/new BoxCanvasEditor\(/g) || []).length;
  assert.equal(occurrences, 2, 'exactly two BoxCanvasEditor instantiations remain in app.js');

  const ctrlSrc = await fs.readFile(new URL('../public/templates/controller.js', import.meta.url), 'utf8');
  assert.ok(!ctrlSrc.includes('new BoxCanvasEditor'), 'templates controller never constructs extra editors');
  assert.ok(!ctrlSrc.includes('/api/daily/'), 'templates controller never touches daily per-blank flow endpoints');
  assert.ok(!ctrlSrc.includes('hintQuestions'), 'template layout detect is separate from whole-paper AI redetect');

  const gradeCtrlSrc = await fs.readFile(new URL('../public/grading/controller.js', import.meta.url), 'utf8');
  assert.ok(gradeCtrlSrc.includes('hintQuestions') && gradeCtrlSrc.includes('aiRedetect'), 'whole-paper AI redetect stays in grading/controller');

  const rig = makeRig();
  assert.equal(rig.controller.getEditors().tpl, rig.tplEditor);
  assert.equal(rig.controller.getEditors().inline, rig.inlineEditor);

  // Template layout recognition posts ONLY { image } (no hintQuestions) and restores button.
  await rig.controller.detectTemplateLayout();
  const detectCall = rig.postCalls.find((c) => c.url === '/api/layout/detect');
  assert.deepEqual(Object.keys(detectCall.body), ['image']);
  assert.equal(rig.tplEditor.questions.length, 1);
  assert.equal(rig.els.btnTplAiDetect.disabled, false);
});

test('B06.3 late single rubric result after switching template (even with same question id) never overwrites new question or inspector', async () => {
  const gate = deferred();
  const tplA = {
    id: 'tplA', name: '模板A', pageSide: 'auto', questions: [
      { id: 'q1', question: '1', title: 'A题', maxScore: 3, scoreStep: 1, rubric: 'A旧细则', box: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 } },
    ],
  };
  const tplB = {
    id: 'tplB', name: '模板B', pageSide: 'auto', questions: [
      { id: 'q1', question: '1', title: 'B题', maxScore: 3, scoreStep: 1, rubric: 'B原细则', box: { x: 0.1, y: 0.5, w: 0.8, h: 0.2 } },
    ],
  };
  const rig = makeRig({
    templates: [tplA, tplB],
    postJsonImpl: async (url) => {
      if (url === '/api/rubric/generate') return gate.promise;
      return undefined;
    },
  });
  rig.els.activeTemplateSelect.value = 'tplA';
  rig.controller.selectTemplateForEditing('tplA');
  const draftA = rig.model.editingTemplate;
  const aRef = { id: 'refA', kind: 'text', name: 'A参考.txt', mimeType: 'text/plain', text: 'A专属材料', binaryBytes: 0 };
  rig.refStore.getOptions('tplA').referenceFiles.push(aRef);
  rig.refStore.getOptions('tplA').requirements = 'A要求';
  rig.refStore.getOptions('tplB').requirements = 'B要求';

  const p = rig.controller.generateSingleRubric();
  // Wait until request dispatched.
  for (let i = 0; i < 20 && rig.postCalls.length === 0; i++) await Promise.resolve();
  assert.equal(rig.postCalls.length, 1, 'rubric request started');

  // Switch to template B (also has question id 'q1'!) and mutate A's options mid-flight.
  rig.els.activeTemplateSelect.value = 'tplB';
  rig.controller.selectTemplateForEditing('tplB');
  rig.refStore.getOptions('tplA').requirements = '中途改动';

  gate.resolve({
    rubric: 'A迟到的细则',
    scoringPoints: [{ id: 's1', label: '新点' }],
    modelId: 'model-A',
    elapsedMs: 1200,
    referenceFileCount: 1,
  });
  const result = await p;
  assert.equal(result.ok, true);
  assert.equal(result.staleView, true, 'flagged stale view since current template changed');

  const sentBody = rig.postCalls[0].body;
  assert.equal(sentBody.requirements, 'A要求', 'payload requirements captured at generation start');
  assert.equal(sentBody.referenceFiles.length, 1);
  assert.equal(sentBody.referenceFiles[0].text, 'A专属材料', 'reference files from template A captured at start');
  assert.ok(!sentBody.cropImage.includes('undefined'));

  assert.equal(rig.model.editingTemplate.id, 'tplB');
  assert.equal(rig.model.editingTemplate.questions[0].rubric, 'B原细则', 'B draft question untouched');
  assert.equal(rig.tplEditor.questions[0].rubric, 'B原细则', 'B editor question untouched');
  assert.equal(rig.els.qRubricInput.value, 'B原细则', 'B inspector field not overwritten by A result');
  assert.equal(draftA.questions[0].rubric, 'A迟到的细则', 'captured A draft question itself received result');
});

test('切题和单题细则绑定发起时的配置、底图、草稿和教师编辑', async () => {
  for (const kind of ['layout', 'rubric']) {
    for (const change of ['edit', 'reopen', 'canvas']) {
      const gate = deferred();
      const rig = makeRig({
        templates: [{ id: 'tplA', name: 'A', questions: [
          { id: 'q1', question: '1', rubric: '原细则', maxScore: 3, box: { x: 0, y: 0, w: 1, h: 1 } },
        ] }],
        postJsonImpl: () => gate.promise,
      });
      rig.model.config.configVersion = 'provider-at-start';
      rig.controller.selectTemplateForEditing('tplA');
      const pending = kind === 'layout' ? rig.controller.detectTemplateLayout() : rig.controller.generateSingleRubric();
      assert.equal(rig.postCalls[0].body.expectedConfigVersion, 'provider-at-start');
      if (change === 'reopen') rig.controller.selectTemplateForEditing('tplA');
      if (change === 'canvas') rig.model.tplPaperCanvas = {};
      if (change === 'edit') {
        rig.els.qRubricInput.value = '新输入';
        rig.controller.syncInspector();
      }
      gate.resolve({ questions: [{ id: 'wrong' }], rubric: '迟到的 AI 结果' });
      assert.equal((await pending).staleView, true);
      assert.equal(rig.tplEditor.questions[0].id, 'q1');
      assert.equal(rig.tplEditor.questions[0].rubric, change === 'edit' ? '新输入' : '原细则');
    }
  }
});

test('B06.3 saveTemplate preserves __auto_match__, batch partial confirm branch, and bindEvents dispose', async (t) => {
  const tpl = {
    id: 'tplA', name: '模板A', pageSide: 'auto', questions: [
      { id: 'q1', question: '1', maxScore: 2, rubric: '已有', box: { x: 0.1, y: 0.1, w: 0.8, h: 0.2 } },
      { id: 'q2', question: '2', maxScore: 2, rubric: '', box: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 } },
    ],
  };
  const rig = makeRig({
    templates: [tpl],
    getJsonImpl: async () => ({ templates: [{ ...tpl, id: 'tplA', name: '模板A已存' }] }),
    postJsonImpl: async (url, body) => {
      if (url === '/api/rubric/generate') return { rubric: `新细则:${body.question}`, scoringPoints: [], modelId: 'm1', elapsedMs: 10 };
      return undefined;
    },
  });
  rig.controller.selectTemplateForEditing('tplA');

  // Batch partial empty prompts: confirm=false -> 0 rubric requests.
  rig.setConfirm(false);
  await rig.controller.generateBatchRubrics();
  assert.equal(rig.postCalls.filter((c) => c.url === '/api/rubric/generate').length, 0);
  rig.setConfirm(true);
  await rig.controller.generateBatchRubrics();
  assert.equal(rig.postCalls.filter((c) => c.url === '/api/rubric/generate').length, 1, 'only empty q2 generated');

  // Save with active select __auto_match__ keeps __auto_match__ even though activeTemplateId differs.
  rig.els.activeTemplateSelect.value = '__auto_match__';
  rig.controller.selectTemplateForEditing('tplA');
  rig.els.tplNameInput.value = '  模板A已存  ';
  await rig.controller.saveTemplate();
  assert.equal(rig.els.activeTemplateSelect.value, '__auto_match__');
  assert.equal(rig.els.tplNameInput.value, '模板A已存');

  // bindEvents / dispose cleans up button & document-level template listeners via element ports.
  const binding = rig.controller.bindEvents({ getElement: (id) => rig.els[id] || null });
  const beforeClicks = rig.postCalls.length;
  await rig.els.btnTplSave.click();
  await new Promise((r) => setTimeout(r, 10));
  const afterClicks = rig.postCalls.length;
  assert.ok(afterClicks >= beforeClicks + 1);
  binding.dispose();
  await rig.els.btnTplSave.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rig.postCalls.length, afterClicks, 'after dispose click does not save');
});

function makeBatchRig(count, concurrency) {
  const questions = Array.from({ length: count }, (_, i) => ({
    id: `q${i + 1}`, question: String(i + 1), maxScore: 2, rubric: '',
    box: { x: (i + 1) / 10, y: 0.1, w: 0.1, h: 0.1 },
  }));
  const gates = questions.map(() => deferred());
  const rig = makeRig({
    templates: [{ id: 'tplA', name: '模板 A', questions }],
    postJsonImpl: (_, body) => gates[Number(body.question) - 1].promise,
  });
  rig.model.config.grading = { concurrency };
  rig.model.config.configVersion = 'version-A';
  rig.controller.select('tplA');
  const finish = (n) => gates[n - 1].resolve({ rubric: `细则 ${n}`, modelId: 'test' });
  return { ...rig, gates, finish, sent: () => rig.postCalls.map((c) => c.body.question) };
}

test('batch rubrics refill free slots, keep progress monotonic and report errors in question order', async () => {
  const r = makeBatchRig(5, 2);
  r.controller.setRubricRequirements('批次要求');
  const run = r.controller.generateBatchRubrics();
  await nextTurn();
  assert.deepEqual(r.sent(), ['1', '2']);
  assert.equal(r.els.btnGenSingleRubric.disabled, true);
  r.model.config.grading.concurrency = 6;
  r.controller.setRubricRequirements('下一批要求');
  r.gates[1].reject(new Error('失败 2'));
  await nextTurn();
  assert.deepEqual(r.sent(), ['1', '2', '3']);
  assert.match(r.els.btnTplAiRubrics.textContent, /1\/5/);
  r.finish(3);
  await nextTurn();
  assert.equal(r.tplEditor.questions[2].rubric, '细则 3');
  assert.deepEqual(r.sent(), ['1', '2', '3', '4']);
  r.finish(4);
  await nextTurn();
  assert.deepEqual(r.sent(), ['1', '2', '3', '4', '5']);
  r.finish(5);
  await nextTurn();
  assert.equal(r.els.btnTplAiRubrics.disabled, true);
  assert.match(r.els.btnTplAiRubrics.textContent, /4\/5/);
  r.gates[0].reject(new Error('失败 1'));
  const result = await run;
  assert.deepEqual(result.errors, ['第 1 题：失败 1', '第 2 题：失败 2']);
  assert.equal(result.okCount, 3);
  assert.equal(result.ok, false);
  assert.deepEqual(r.tplEditor.questions.map((q) => q.rubric), ['', '', '细则 3', '细则 4', '细则 5']);
  assert.ok(r.postCalls.every(({ body }) => body.expectedConfigVersion === 'version-A' && body.requirements === '批次要求'));
  assert.equal(r.els.btnGenSingleRubric.disabled, false);
  assert.equal(r.els.btnTplAiRubrics.disabled, false);
  assert.equal(r.alerts.length, 1);
});

test('batch rubrics respect serial, default and capped concurrency and preserve manual changes', async () => {
  for (const [setting, expected] of [[1, 1], [undefined, 3], [99, 6]]) {
    const r = makeBatchRig(7, setting);
    const run = r.controller.generateBatchRubrics();
    await nextTurn();
    assert.equal(r.postCalls.length, expected);
    r.els.qRubricInput.value = '人工改写';
    r.controller.syncInspector();
    r.tplEditor.questions[6].rubric = '手动补全';
    for (let i = 1; i <= 7; i++) r.finish(i);
    const result = await run;
    assert.equal(result.okCount, 5);
    assert.equal(result.errors.length, 2);
    assert.deepEqual(r.sent(), ['1', '2', '3', '4', '5', '6']);
    assert.equal(r.els.qRubricInput.value, '人工改写');
    assert.equal(r.tplEditor.questions[0].rubric, '人工改写');
    assert.equal(r.tplEditor.questions[6].rubric, '手动补全');
  }
});

test('batch rubrics stop dispatch on a changed draft, scan or model and wait for in-flight responses', async () => {
  for (const change of ['draft', 'scan', 'localConfig', 'serverConfig']) {
    const r = makeBatchRig(4, 2);
    const run = r.controller.generateBatchRubrics();
    await nextTurn();
    if (change === 'draft') r.controller.select('tplA'); // Reopening the same ID makes a new draft.
    if (change === 'scan') r.controller.useCurrentPaperForTemplate();
    if (change === 'localConfig') r.model.config.configVersion = 'version-B';
    if (change === 'serverConfig') {
      r.gates[1].reject(Object.assign(new Error('配置已变更'), { data: { code: 'CONFIG_CHANGED' } }));
    } else {
      r.finish(2);
    }
    await nextTurn();
    assert.equal(r.els.btnTplAiRubrics.disabled, true);
    assert.deepEqual(r.sent(), ['1', '2']);
    r.finish(1);
    const result = await run;
    assert.deepEqual(r.sent(), ['1', '2']);
    assert.equal(result.ok, false);
    assert.equal(result.staleView, change === 'draft');
    if (change !== 'draft') assert.match(result.errors.at(-1), /剩余 2 题未发送/);
    if (change === 'draft' || change === 'scan') {
      assert.ok(r.tplEditor.questions.every((q) => q.rubric === ''));
    } else {
      assert.equal(r.tplEditor.questions[0].rubric, '细则 1');
    }
  }
});
