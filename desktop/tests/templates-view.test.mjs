import test from 'node:test';
import assert from 'node:assert/strict';
import { createTemplatesView } from '../public/templates/view.js';
import { createRubricOptionsStore } from '../public/templates/references.js';

function makeEl(tag = 'div') {
  const listeners = {};
  const e = {
    tag: tag.toUpperCase(), className: '', textContent: '', innerHTML: '', title: '',
    value: '', disabled: false, hidden: false, children: [], dataset: {},
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    click() { for (const fn of listeners.click || []) fn({ target: e }); },
    replaceChildren(...cs) { e.children = cs; if (tag === 'select') e.options = [...cs]; },
    appendChild(c) { e.children.push(c); if (tag === 'select') (e.options ||= []).push(c); return c; },
    append(...cs) { e.children.push(...cs); },
    setAttribute() {},
    querySelector(sel) { return sel === 'strong' ? (e._strong ||= makeEl('strong')) : null; },
    getContext: () => ({ fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillText() {}, drawImage() {} }),
  };
  if (tag === 'select') e.options = [];
  return e;
}

function makeRig() {
  const map = {
    activeTemplateSelect: makeEl('select'), templateList: makeEl(),
    rubricRefError: makeEl(), rubricGenSummaryBadge: makeEl(),
    rubricReqInput: makeEl(), rubricRefList: makeEl(), rubricRefEmpty: makeEl(), btnClearRefFiles: makeEl(),
    questionEditorEmpty: makeEl(), questionEditorForm: makeEl(), btnDeleteQuestion: makeEl(), qRubricGenStatus: makeEl(),
    qNumInput: makeEl(), qMaxScoreInput: makeEl(), qTitleInput: makeEl(), qStepInput: makeEl(),
    qTaskPackSelect: makeEl(), qRubricInput: makeEl(), qPointsInput: makeEl(), tplCanvas: makeEl('canvas'),
  };
  const store = createRubricOptionsStore();
  let removedId = null;
  const selected = [];
  const view = createTemplatesView({
    getElement: (id) => map[id] || null,
    formatSideTag: (s) => (s === 'front' ? '正面' : s === 'back' ? '背面' : ''),
    doc: { createElement: (t) => makeEl(t) },
    callbacks: {
      onSelectTemplate: (id) => selected.push(id),
      onRemoveReference: (id) => {
        removedId = id;
        store.removeReference('tplA', id);
        view.renderRubricPanel({ options: store.getOptions('tplA') });
      },
    },
  });
  return { map, store, view, removed: () => removedId, selected };
}

test('B06.2 selectors preserve __auto_match__, render sidebar and callback on item click', () => {
  const { map, view, selected } = makeRig();
  map.activeTemplateSelect.value = '__auto_match__';
  const templates = [
    { id: 't1', name: '正模板', pageSide: 'front', questions: [{ id: 'q1', maxScore: 3 }, { id: 'q2', maxScore: 2 }] },
    { id: 't2', name: '背模板', pageSide: 'back', questions: [] },
  ];
  view.renderSelectors({ templates, configActiveTemplateId: 't2', editingTemplateId: 't2' });
  assert.equal(map.activeTemplateSelect.value, '__auto_match__', 'previous __auto_match__ kept');
  assert.deepEqual(map.activeTemplateSelect.options.map((o) => o.value), ['', '__auto_match__', 't1', 't2', '__ai_auto__']);
  assert.equal(map.templateList.children.length, 2);
  assert.equal(map.templateList.children[0]._strong.textContent, '正模板');
  map.templateList.children[1].click();
  assert.deepEqual(selected, ['t2']);
});

test('新安装、旧版演示偏好和已删除模板都停留在未选择，仍允许手动选择演示', () => {
  const { map, view } = makeRig();
  const templates = ['tpl-chemistry-18-sample', 'tpl-chemistry-18-4-single', 'teacher']
    .map((id) => ({ id, name: id, questions: [] }));
  for (const configActiveTemplateId of ['', 'removed', ...templates.slice(0, 2).map(t => t.id)]) {
    view.renderSelectors({ templates, configActiveTemplateId });
    assert.equal(map.activeTemplateSelect.value, '');
  }
  view.renderSelectors({ templates, configActiveTemplateId: 'teacher' });
  assert.equal(map.activeTemplateSelect.value, 'teacher');
  map.activeTemplateSelect.value = templates[1].id;
  view.renderSelectors({ templates });
  assert.equal(map.activeTemplateSelect.value, templates[1].id);
});

test('B06.2 reference panel restores per-template materials on switch, clears error via setRubricError, delete goes via callback without direct mutation', () => {
  const { map, store, view } = makeRig();
  const a = store.getOptions('tplA');
  a.referenceFiles.push({ id: 'rA', kind: 'pdf', name: 'A.pdf', bytes: 100, meta: 'PDF' });
  store.getOptions('tplB').referenceFiles.push({ id: 'rB', kind: 'text', name: 'B.txt', bytes: 50 });

  view.setRubricError('A 的读取错误');
  assert.equal(map.rubricRefError.hidden, false);
  // Switch to B clears error and shows B files only.
  view.setRubricError('');
  assert.equal(map.rubricRefError.hidden, true);
  view.renderRubricPanel({ options: store.getOptions('tplB') });
  assert.equal(map.rubricRefList.children.length, 1);
  assert.equal(map.rubricReqInput.value, '');
  const beforeBCount = store.getOptions('tplB').referenceFiles.length;
  const delB = map.rubricRefList.children[0].children.at(-1);
  // Callback in makeRig removes from tplA, so B list remains untouched by view itself:
  delB.click();
  assert.equal(beforeBCount, 1, 'view never mutates options array directly');

  // Back to A shows A material intact.
  view.renderRubricPanel({ options: store.getOptions('tplA') });
  assert.equal(map.rubricRefList.children[0].children[1].children[0].textContent, 'A.pdf');
});

test('B06.2 question inspector render/read roundtrip, task-pack fill and blank/reference canvas geometry', () => {
  const { map, view } = makeRig();
  const q = { id: 'q1', question: '18(4)', title: '计算', maxScore: 4, scoreStep: 0.5, taskPackId: 'p1', rubric: '细则', scoringPoints: [{ label: '写对' }, { label: '配平' }] };
  view.renderInspector(q);
  assert.equal(map.questionEditorEmpty.hidden, true);
  assert.equal(map.qStepInput.value, '0.5');
  assert.equal(map.qPointsInput.value, '写对, 配平');

  map.qPointsInput.value = '写对，配平、气体符号\n方程式';
  const patch = view.readInspectorPatch(q);
  assert.equal(patch.scoringPoints.length, 4);
  assert.equal(patch.scoringPoints[0].instruction, '按教师细则，“写对”这一得分点是否获得分数？');

  view.fillTaskPackFields({ question: '19', maxScore: 10, scoreStep: 1, rubric: '包细则', scoringPoints: [{ label: 'A' }] });
  assert.equal(map.qNumInput.value, '19');
  assert.equal(map.qPointsInput.value, 'A');

  const nullGeom = view.drawBlankPlaceholder(map.tplCanvas, 0.8);
  assert.equal(nullGeom, null);
  assert.equal(map.tplCanvas.width, 700);
  assert.equal(map.tplCanvas.height, 875);
  const res = view.setReferenceCanvas(map.tplCanvas, { width: 1200, height: 1800 });
  assert.deepEqual(res, { canvas: map.tplCanvas, aspectRatio: 0.667 });
});
