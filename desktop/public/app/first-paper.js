import { createBindingCollector } from '../shell.js';
import { AI_AUTO_TEMPLATE, AUTO_MATCH_TEMPLATE, formatSideTag } from '../queue/selectors.js';
import { exportLayoutJpeg, LAYOUT_JPEG_MAX_SIDE } from '../queue/paper-view.js';
import { loadScan } from '../grading/paper-batch.js';
import { buildExecutionPlan } from '../shared/execution-plan.js';
import { gradingPolicySnapshot } from '../shared/grading-policy.js';
import { BoxCanvasEditor } from '../template-editor.js';
import {
  checkedQuestions, checkFirstPaper, createFirstPaperMemory, describeScanOrder, firstPaperSignature,
  previewRotation, samplePages, templateForSide,
} from '../templates/first-paper.js';

export function createFirstPaper(deps) {
  const {
    state, getElement: $, apiJson, configClient, getActiveQueueFiles,
    getActiveFolderKey, getCachedEntryForQueueItem, setStatus,
  } = deps;
  const memory = createFirstPaperMemory();
  let accepted;
  let busy = false;
  let selectionWrites = 0;
  let generation = 0;
  let cancel;
  const selected = () => $('activeTemplateSelect').value;

  function snapshot() {
    return {
      folderKey: getActiveFolderKey(),
      queue: getActiveQueueFiles(),
      scanner: state.config.scanner,
      templates: state.templates,
      id: selected(),
      activeFileKey: state.activeFileKey,
      activeRotation: state.paperRotation,
      configVersion: state.config.configVersion,
    };
  }

  function context() {
    return JSON.stringify([
      state.view, state.activeSourceKind, state.activeFileKey, state.activeFileMtime,
      state.paperRotation, state.pageNeedsRecheck, getActiveFolderKey(),
      getActiveQueueFiles().slice(0, 2).map(p => [p.key, p.mtimeMs, p.size]),
      state.templates, state.config.configVersion, gradingPolicySnapshot(state.config),
    ]);
  }

  function isApproved() {
    return Boolean(accepted && selected() && !state.pageNeedsRecheck &&
      accepted.signature === firstPaperSignature(snapshot()));
  }

  function questionsFor(page) {
    return checkedQuestions(accepted.input, page, accepted.approval);
  }

  async function ensure({ batch = false, force = false } = {}) {
    if (busy || state.gradingBusy || state.dailyBusy || state.view !== 'grade') return false;
    if (selectionWrites) {
      setStatus('扫描方式或模板正在保存，请稍后再试。', 'info');
      return false;
    }
    if (state.activeSourceKind === 'sample') {
      if (!batch && !force && selected()) return true;
      setStatus('当前是示例卷，请先从队列打开实际试卷。', 'info');
      return false;
    }
    if (state.pageNeedsRecheck || !getActiveQueueFiles().length) {
      setStatus('请先打开扫描件并核对原图。', 'info');
      return false;
    }
    busy = true;
    deps.cancelAutoNext({ silent: true });
    try {
      const ticket = generation;
      const input = snapshot();
      const initial = context();
      const signature = firstPaperSignature(input);
      const previous = input.id && await memory.read(input);
      if (ticket !== generation || initial !== context() || signature !== firstPaperSignature(snapshot())) return false;
      if (previous && !force) {
        accepted = { input, signature, approval: previous };
        return true;
      }
      return await show(input, { batch, force, previous, initial });
    } catch (err) {
      setStatus('首卷核对失败，未开始评分。' + err.message, 'error');
      return false;
    } finally {
      busy = false;
    }
  }

  function show(input, { batch, force, previous, initial }) {
    const dialog = $('firstPaperDialog');
    const mode = $('firstPaperMode');
    const choice = $('firstPaperTemplate');
    const front = $('firstPaperFront');
    const back = $('firstPaperBack');
    const ack = $('firstPaperDemoAck');
    const status = $('firstPaperStatus');
    const preview = $('firstPaperPreview');
    const confirm = $('btnFirstPaperConfirm');
    const detect = $('btnFirstPaperDetect');
    const zoom = $('btnFirstPaperZoom');
    const reset = $('btnFirstPaperReset');
    const bindings = createBindingCollector();
    let request, cards = [], loading = false, saving = false, detecting = false, closed = false;
    let resolve;
    const result = new Promise((done) => { resolve = done; });
    const release = () => {
      request?.abort();
      for (const { canvas } of cards) canvas.width = canvas.height = 0;
      cards = [];
      preview.replaceChildren();
    };
    const finish = (ok) => {
      if (closed) return;
      closed = true;
      bindings.dispose();
      cancel = null;
      release();
      if (dialog.open) dialog.close();
      resolve(ok);
    };
    cancel = () => finish(false);

    function message(text, error = false) {
      status.textContent = text;
      status.classList.toggle('error', error);
    }
    function settings() {
      const scanner = { ...input.scanner, firstSide: mode.value };
      if (choice.value === AUTO_MATCH_TEMPLATE) {
        scanner.frontTemplateId = front.value;
        scanner.backTemplateId = back.value;
      }
      return { ...input, scanner, id: choice.value };
    }
    function assertCurrent(scanner = input.scanner) {
      const keys = ['firstSide', 'frontTemplateId', 'backTemplateId', 'rotation', 'cropPadding'];
      if (closed || !dialog.open || initial !== context() || state.gradingBusy || state.dailyBusy ||
          selected() !== input.id || keys.some(key => scanner[key] !== state.config.scanner[key])) {
        throw new Error('扫描件、模板或设置已变化，请关闭后重新核对。');
      }
    }
    function validation() {
      const info = checkFirstPaper(settings(), cards.map(c => c.page));
      if (!cards.length || cards.some(c => !c.canvas.width)) return '请等待样页载入。';
      if (info.error) return info.error;
      if (info.demo && !ack.checked) return '请确认使用演示模板，或换用本次试卷的模板。';
      if (cards.some(c => !c.editor.questions.length)) return '请先点击“发送样页给 AI 切题”，确认题框后再继续。';
      return '';
    }
    function update() {
      const ai = choice.value === AI_AUTO_TEMPLATE;
      const info = checkFirstPaper(settings(), cards.map(c => c.page));
      const waiting = loading || saving || detecting;
      for (const field of [mode, choice, front, back, ack]) field.disabled = saving || detecting;
      $('firstPaperPair').hidden = choice.value !== AUTO_MATCH_TEMPLATE;
      front.parentElement.hidden = mode.value === 'single-back';
      back.parentElement.hidden = mode.value === 'single';
      $('firstPaperDemoNote').hidden = !info.demo;
      confirm.disabled = waiting || Boolean(validation());
      reset.disabled = waiting || !cards.some(c => c.original?.length);
      detect.hidden = !ai;
      detect.disabled = waiting || !cards.length || cards.every(c => c.original?.length);
      preview.inert = saving || detecting;
      $('firstPaperHint').textContent = ai
        ? '点「发送样页给 AI 切题」才会发送图片，可能产生费用。调整的题框只用于这张样页，其他页会分别识别。'
        : '预览不会发送图片。这里调过的题框会用于本批同一面的试卷，原模板不变。换扫描方式或模板后请重新核对。';
      if (!waiting) {
        const error = validation();
        const missing = cards.length === 1 && ['front', 'back'].includes(mode.value);
        message(error || (missing ? '本次仅核对一面。请确认扫描方式，或切换为单面。' :
          '请核对正反面、题号和题框，确保没有漏掉答案。共 ' + cards.reduce((sum, c) => sum + c.editor.questions.length, 0) + ' 个题框。'));
      }
    }

    function renderBoxes(side) {
      const current = settings();
      for (const card of cards) {
        if (side && card.page.side !== side) continue;
        const restored = previous && current.id === input.id && mode.value === input.scanner.firstSide &&
          front.value === (input.scanner.frontTemplateId || '') && back.value === (input.scanner.backTemplateId || '') &&
          checkedQuestions(input, card.page, previous);
        card.original = templateForSide(current, card.page.side)?.questions || restored || [];
        card.editor.setQuestions(restored || card.original);
      }
      update();
    }

    function renderOrder() {
      const { total, sides, rows, missing } = describeScanOrder(input.queue, mode.value);
      const source = state.folder.configured ? state.folder.displayPath : '本地导入';
      $('firstPaperSource').textContent = '预计 ' + total + ' 份 · ' + input.queue.length + ' 页 · ' + source;
      $('firstPaperSource').title = source;
      const table = $('firstPaperOrderRows');
      table.replaceChildren();
      function row(tag, values) {
        const line = document.createElement('tr');
        for (const value of values) {
          const cell = document.createElement(tag);
          cell.textContent = cell.title = value;
          line.appendChild(cell);
        }
        table.appendChild(line);
      }
      row('th', ['份次', ...sides.map(formatSideTag)]);
      rows.forEach((names, i) => row('td', ['第' + (i + 1) + '份', ...names]));
      const warning = $('firstPaperMissing');
      warning.hidden = !missing;
      warning.textContent = missing ? '第 ' + total + ' 份缺' + formatSideTag(missing) + '，请检查是否漏扫或应选单面。' : '';
    }

    async function load() {
      release();
      request = new AbortController();
      const { signal } = request;
      const current = settings();
      const pages = samplePages(input.queue, mode.value, (page) =>
        !(batch && current.id === AI_AUTO_TEMPLATE &&
          (Object.hasOwn(state.gradeRecords, page.name) || getCachedEntryForQueueItem(page))));
      loading = true;
      update();
      message('正在读取样页…');
      try {
        for (const page of pages) {
          const canvas = await loadScan(page, input.folderKey, previewRotation(current, page),
            { signal, maxSide: LAYOUT_JPEG_MAX_SIDE });
          if (signal.aborted) {
            canvas.width = canvas.height = 0;
            return;
          }
          const figure = document.createElement('figure');
          const caption = document.createElement('figcaption');
          caption.textContent = '第 ' + page.paperNumber + ' 份 · ' + formatSideTag(page.side) + '　' + page.name;
          const sheet = document.createElement('div');
          sheet.className = 'sheet';
          const overlayEl = document.createElement('div');
          overlayEl.className = 'edit-layer';
          sheet.append(canvas, overlayEl);
          figure.append(caption, sheet);
          preview.appendChild(figure);
          const editor = new BoxCanvasEditor({ overlayEl, allowCreate: false });
          cards.push({ page, canvas, editor });
        }
        loading = false;
        renderBoxes();
        if (!cards.length) message('没有需要切题的未评页。');
      } catch (err) {
        if (signal.aborted) return;
        release();
        loading = false;
        update();
        message('无法读取样页，请核对扫描目录。' + err.message, true);
      }
    }

    async function detectBoxes() {
      if (detect.disabled || choice.value !== AI_AUTO_TEMPLATE) return;
      const signal = request.signal;
      detecting = true;
      update();
      try {
        const plan = buildExecutionPlan(state.config);
        if (!plan.paper.available || !plan.capabilities.generativeVisionCount) {
          throw new Error(plan.paper.reason || '请先配置支持 AI 切题的读图模型。');
        }
        const features = await apiJson('/api/grade/capabilities', { signal });
        if (!features?.onlyUngraded || !features.gradingPolicyGuard) {
          throw new Error('请重启阅卷服务并刷新页面后再切题。');
        }
        for (const card of cards) {
          if (card.original.length) continue;
          assertCurrent();
          message('正在识别 ' + card.page.name + ' 的题框…');
          const { questions } = await apiJson('/api/layout/detect', {
            method: 'POST', signal,
            body: {
              folderKey: input.folderKey, sourceFile: card.page.name, onlyUngraded: batch,
              image: exportLayoutJpeg(card.canvas), expectedConfigVersion: plan.configVersion,
              expectedGradingPolicy: gradingPolicySnapshot(state.config),
            },
          });
          signal.throwIfAborted();
          assertCurrent();
          if (!questions?.length) throw new Error('未识别到题框，请更换模板或重试。');
          card.editor.setQuestions(questions);
          card.original = questions;
        }
        detecting = false;
        update();
      } catch (err) {
        if (signal.aborted) return;
        detecting = false;
        update();
        message('切题失败，未开始评分。' + err.message, true);
      }
    }

    async function apply() {
      if (confirm.disabled || validation()) return;
      const current = settings();
      const approval = { boxes: {}, ai: [] };
      for (const { page, editor } of cards) {
        if (current.id === AI_AUTO_TEMPLATE) {
          const { key, mtimeMs, size, side } = page;
          approval.ai.push({ key, mtimeMs, size, side, rotation: previewRotation(input, page),
            questions: structuredClone(editor.questions) });
        } else {
          approval.boxes[page.side] = editor.questions.map(q => ({ ...q.box }));
        }
      }
      saving = true;
      update();
      message('正在保存核对设置…');
      try {
        assertCurrent();
        const scanner = {};
        for (const key of ['firstSide', 'frontTemplateId', 'backTemplateId']) {
          if (current.scanner[key] !== input.scanner[key]) scanner[key] = current.scanner[key];
        }
        if (Object.keys(scanner).length || current.id !== state.config.activeTemplateId) {
          await configClient.patch({ scanner, activeTemplateId: current.id });
        }
        assertCurrent(current.scanner);
        $('activeTemplateSelect').value = current.id;
        deps.analyzeActivePaper();
        deps.renderFolderQueue();
        deps.renderSettingsForm();
        const applied = snapshot();
        if (applied.id !== current.id || Object.keys(scanner).some(key => scanner[key] !== applied.scanner[key])) {
          throw new Error('核对设置尚未生效，请重试。');
        }
        void memory.write(applied, approval);
        accepted = { input: applied, signature: firstPaperSignature(applied), approval };
        finish(true);
        if (force) setStatus('已核对首卷，可以开始阅卷。', 'ok');
      } catch (err) {
        if (closed || !dialog.open) return;
        saving = false;
        update();
        message(err.message, true);
      }
    }

    function copyOptions(target, source, value) {
      target.replaceChildren(...Array.from($(source).options, opt => opt.cloneNode(true)));
      target.value = value || '';
    }
    copyOptions(mode, 'scanFirstSide', input.scanner.firstSide);
    copyOptions(choice, 'activeTemplateSelect', input.id);
    copyOptions(front, 'autoFrontTplSelect', input.scanner.frontTemplateId);
    copyOptions(back, 'autoBackTplSelect', input.scanner.backTemplateId);
    ack.checked = false;
    renderOrder();
    confirm.textContent = force ? '保存核对结果' : batch ? '确认并查看批次' : '确认并开始阅卷';
    preview.classList.remove('zoomed');
    zoom.textContent = '放大查看';
    bindings.on(zoom, 'click', () => {
      zoom.textContent = preview.classList.toggle('zoomed') ? '适应窗口' : '放大查看';
    });
    bindings.on(reset, 'click', () => cards.forEach(card => card.editor.setQuestions(card.original)));
    bindings.on(ack, 'change', update);
    bindings.on(mode, 'change', () => { ack.checked = false; renderOrder(); load(); });
    bindings.on(choice, 'change', () => { ack.checked = false; load(); });
    for (const select of [front, back]) {
      bindings.on(select, 'change', () => {
        ack.checked = false;
        renderBoxes(select === front ? 'front' : 'back');
      });
    }
    bindings.on(detect, 'click', detectBoxes);
    bindings.on(confirm, 'click', apply);
    bindings.on($('btnFirstPaperCancel'), 'click', cancel);
    bindings.on(dialog, 'cancel', cancel);
    bindings.on(dialog, 'close', cancel);
    dialog.showModal();
    load();
    return result;
  }

  function forgetDemo() {
    cancelPending();
    memory.forgetDemo();
    accepted = null;
  }
  function cancelPending() {
    generation++;
    cancel?.();
  }
  async function saveSelection(patch) {
    forgetDemo();
    selectionWrites++;
    try {
      await configClient.patch(patch);
    } finally {
      selectionWrites--;
    }
  }
  return { ensure, questionsFor, isApproved, forgetDemo, saveSelection, cancel: cancelPending };
}
