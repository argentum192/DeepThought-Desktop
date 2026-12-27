// Template manager controller: owns editing draft selection, reference options binding,
// template CRUD and rubric generation. BoxCanvasEditor instances are injected from app.
// Flow separation: template layout detection (here), whole-paper AI redetect (grading/controller),
// and daily per-blank grading sheet generation (server / daily page) remain separate flows.

import {
  serializeRubricGenPayload,
  describeRubricGenExtras,
  addRubricReferenceFiles as refAddFiles,
} from './references.js';
import { cropQuestionPng, exportFullPaperJpeg, renderPaperToCanvas } from '../paper-image.js';
import { normalizeConcurrency, runConcurrent } from '../shared/concurrency.js';

export function createTemplatesController({
  model,
  refStore,
  view,
  tplEditor,
  inlineEditor,
  getElement,
  postJson,
  getJson,
  deleteJson = (url) => postJson(url, undefined),
  cropImage = (canvas, box, opts) => cropQuestionPng(canvas, box, opts),
  exportFullPaperJpeg: exportJpeg = exportFullPaperJpeg,
  renderPaperToCanvas: renderCanvas = renderPaperToCanvas,
  hooks = {},
} = {}) {
  const ui = {
    get: (id) => getElement(id),
    val: (id) => getElement(id)?.value ?? '',
    setVal: (id, v) => {
      const e = getElement(id);
      if (e) e.value = v;
    },
    setText: (id, t) => {
      const e = getElement(id);
      if (e) e.textContent = t;
    },
    setHidden: (id, h) => {
      const e = getElement(id);
      if (e) e.hidden = Boolean(h);
    },
    setDisabled: (id, d) => {
      const e = getElement(id);
      if (e) e.disabled = Boolean(d);
    },
  };

  const alertUser = (m) => (hooks.alert ? hooks.alert(m) : undefined);
  const confirmUser = (m) => (hooks.confirm ? hooks.confirm(m) : true);
  const promptUser = (m, d) => (hooks.prompt ? hooks.prompt(m, d) : null);
  const renderPanel = () => view.renderRubricPanel({ options: refStore.getOptions(model.editingTemplate?.id) });
  const renderSidebar = () =>
    view.renderSidebar({ templates: model.templates, editingTemplateId: model.editingTemplate?.id || '' });

  // The reference canvas is reused in place when the teacher loads another scan.
  let canvasRevision = 0;

  function drawPlaceholder(aspectRatio = 0.707) {
    canvasRevision++;
    model.tplPaperCanvas = view.drawBlankPlaceholder(ui.get('tplCanvas'), aspectRatio);
    return model.tplPaperCanvas;
  }

  function setReferenceCanvas(srcCanvas) {
    canvasRevision++;
    const res = view.setReferenceCanvas(ui.get('tplCanvas'), srcCanvas);
    model.tplPaperCanvas = res.canvas;
    if (model.editingTemplate) model.editingTemplate.aspectRatio = res.aspectRatio;
    return res;
  }

  function select(id) {
    const found = (model.templates || []).find((t) => t.id === id);
    if (!found) return false;
    model.editingTemplate = structuredClone(found);
    ui.setVal('tplNameInput', model.editingTemplate.name);
    if (ui.get('tplPageSideSelect')) ui.setVal('tplPageSideSelect', model.editingTemplate.pageSide || 'auto');
    if (!model.tplPaperCanvas) {
      drawPlaceholder(model.editingTemplate.aspectRatio || 0.707);
    }
    tplEditor.setQuestions(model.editingTemplate.questions);
    renderSidebar();
    view.setRubricError('');
    renderPanel();
    view.renderInspector(tplEditor.getSelected());
    return true;
  }

  function createNewTemplate() {
    const fresh = {
      id: `tpl-${Date.now().toString(36)}`,
      name: `新建试卷模板 ${(model.templates || []).length + 1}`,
      description: '',
      pageSide: 'auto',
      layoutFingerprint: null,
      aspectRatio: 0.707,
      questions: [],
    };
    model.editingTemplate = fresh;
    ui.setVal('tplNameInput', fresh.name);
    if (ui.get('tplPageSideSelect')) ui.setVal('tplPageSideSelect', 'auto');
    drawPlaceholder(0.707);
    tplEditor.setQuestions([]);
    renderSidebar();
    view.setRubricError('');
    renderPanel();
  }

  function setPageSide(pageSide) {
    if (model.editingTemplate) model.editingTemplate.pageSide = pageSide;
  }

  function setRubricRequirements(text) {
    const opts = refStore.getOptions(model.editingTemplate?.id);
    opts.requirements = text;
    view.renderRubricBadge(opts);
  }

  async function addReferences(fileList) {
    const opts = refStore.getOptions(model.editingTemplate?.id);
    const btn = ui.get('btnUploadRefFiles');
    const prevText = btn ? btn.textContent : '';
    const result = await refAddFiles(fileList, opts, {
      postJson: (url, body) => postJson(url, body),
      onStart: () => {
        ui.setDisabled('btnUploadRefFiles', true);
        ui.setText('btnUploadRefFiles', '读取中…');
        view.setRubricError('');
      },
      onFinish: () => {
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevText || '上传参考文件';
        }
        renderPanel();
      },
    });
    if (result.errors.length) {
      view.setRubricError(result.errors.join('；'));
    } else if (result.added > 0) {
      hooks.setStatus?.(`已添加 ${result.added} 份生成参考文件（当前共 ${opts.referenceFiles.length} 份）`, 'ok');
    }
    return result;
  }

  function removeReference(refId) {
    refStore.removeReference(model.editingTemplate?.id, refId);
    view.setRubricError('');
    renderPanel();
  }

  function clearReferences() {
    refStore.clearReferences(model.editingTemplate?.id);
    view.setRubricError('');
    renderPanel();
  }

  function syncInspector() {
    const q = tplEditor.getSelected();
    if (!q) return;
    Object.assign(q, view.readInspectorPatch(q));
    tplEditor.render();
    if (model.editingTemplate) model.editingTemplate.questions = tplEditor.questions;
  }

  function onTaskPackSelected(packId) {
    const pack = (model.taskPacks || []).find((p) => p.id === packId);
    if (pack) view.fillTaskPackFields(pack);
    syncInspector();
  }

  function deleteSelectedQuestion() {
    const sel = tplEditor.getSelected();
    if (!sel) return;
    const next = tplEditor.questions.filter((q) => q.id !== sel.id);
    tplEditor.setQuestions(next);
    if (model.editingTemplate) model.editingTemplate.questions = next;
  }

  async function loadTemplateImageFile(file) {
    if (!file) return false;
    try {
      const bmp = await createImageBitmap(file);
      const canvas = renderCanvas(bmp, null, {
        rotation: model.config?.scanner?.rotation ?? 0,
        maxSide: 2400,
      });
      bmp.close?.();
      setReferenceCanvas(canvas);
      return true;
    } catch (err) {
      alertUser(`读取样例卷图失败：${err.message}`);
      return false;
    }
  }

  function useCurrentPaperForTemplate() {
    const canvas = hooks.getCurrentPaperCanvas?.() || null;
    if (!canvas) {
      alertUser('阅卷台当前还没有已加载的试卷图片，请先在阅卷台打开一张扫描件，或点左侧“载入样例卷图”。');
      return false;
    }
    setReferenceCanvas(canvas);
    return true;
  }

  async function detectTemplateLayout() {
    if (!model.tplPaperCanvas) {
      alertUser('请先载入一张高清样例试卷图片，或点“使用当前阅卷页”作为底图。');
      return { ok: false, reason: 'no_canvas' };
    }
    const startDraft = model.editingTemplate;
    const configVersion = model.config?.configVersion;
    const paperCanvas = model.tplPaperCanvas;
    const revision = canvasRevision;
    const questions = tplEditor.questions;
    const original = JSON.stringify(questions);
    const stillCurrent = () => model.editingTemplate === startDraft &&
      revision === canvasRevision && model.tplPaperCanvas === paperCanvas &&
      tplEditor.questions === questions && JSON.stringify(questions) === original;
    const btn = ui.get('btnTplAiDetect');
    ui.setDisabled('btnTplAiDetect', true);
    ui.setText('btnTplAiDetect', 'AI 识别中…');
    try {
      const img = exportJpeg(paperCanvas, { maxSide: 2000, quality: 0.9 });
      const res = await postJson('/api/layout/detect', {
        image: img, ...(configVersion ? { expectedConfigVersion: configVersion } : {}),
      });
      if (!stillCurrent()) {
        if (model.editingTemplate === startDraft) hooks.setStatus?.('底图或题目已修改，已忽略旧识别结果。', 'warn');
        return { ok: false, staleView: true, reason: 'draft_changed' };
      }
      if (!res.questions?.length) {
        alertUser('AI 未识别出题目框，请手动拖动绘制。');
      } else {
        if (res.paperTitle && startDraft && !startDraft.name && !ui.get('tplNameInput')?.value) {
          ui.setVal('tplNameInput', res.paperTitle);
        }
        tplEditor.setQuestions(res.questions);
        if (model.editingTemplate === startDraft && startDraft) startDraft.questions = tplEditor.questions;
      }
      return { ok: true, response: res };
    } catch (err) {
      if (stillCurrent()) alertUser(`AI 自动切题失败：${err.message}`);
      return { ok: false, reason: 'error', error: err };
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'AI 自动识别题框';
      }
    }
  }

  function buildRubricRequestBody(q, fullPaperImage, paperCanvas, payload, padding = model.config?.scanner?.cropPadding) {
    const crop = cropImage(paperCanvas, q.box, {
      padding: Math.max(0.015, Number(padding ?? 0.015)),
      maxSide: 1600,
    });
    return {
      question: q.question,
      title: q.title,
      maxScore: q.maxScore,
      scoreStep: q.scoreStep || 1,
      cropImage: crop,
      fullPaperImage,
      ...(payload.requirements ? { requirements: payload.requirements } : {}),
      ...(payload.referenceFiles.length ? { referenceFiles: payload.referenceFiles } : {}),
    };
  }

  function applyRubricResult(targetQ, res) {
    targetQ.rubric = res.rubric;
    targetQ.scoringPoints = Array.isArray(res.scoringPoints) ? res.scoringPoints : [];
    if (!targetQ.title && res.title) targetQ.title = res.title;
    targetQ.taskPackId = '';
  }

  async function generateSingleRubric() {
    const q = tplEditor.getSelected();
    if (!q) return { ok: false, reason: 'no_selection' };
    if (!model.tplPaperCanvas) {
      alertUser('请先在上方载入一张样例试卷图片，或点“使用当前阅卷页”后再自动生成细则。');
      return { ok: false, reason: 'no_canvas' };
    }
    syncInspector();
    const draft = model.editingTemplate;
    const capturedTemplateId = draft?.id || '';
    const original = JSON.stringify(q);
    const revision = canvasRevision;
    const configVersion = model.config?.configVersion;
    const capturedOpts = refStore.getOptions(capturedTemplateId);
    const payload = serializeRubricGenPayload(structuredClone(capturedOpts));
    const extraDesc = describeRubricGenExtras(capturedOpts);
    const paperCanvas = model.tplPaperCanvas;

    ui.setDisabled('btnGenSingleRubric', true);
    ui.setDisabled('btnTplAiRubrics', true);
    ui.setText('btnGenSingleRubric', '生成中…');
    ui.setHidden('qRubricGenStatus', false);
    ui.setText(
      'qRubricGenStatus',
      extraDesc
        ? `正在${extraDesc}调用二轮复核模型生成标准答案与评分细则…`
        : '正在调用二轮复核模型分析题干并生成标准答案与评分细则…',
    );

    try {
      const fullPaperImage = exportJpeg(paperCanvas, { maxSide: 2000, quality: 0.88 });
      const body = buildRubricRequestBody(q, fullPaperImage, paperCanvas, payload);
      if (configVersion) body.expectedConfigVersion = configVersion;
      const res = await postJson('/api/rubric/generate', body);
      const sameTemplate = model.editingTemplate === draft;
      if (revision !== canvasRevision || paperCanvas !== model.tplPaperCanvas ||
          JSON.stringify(q) !== original || (sameTemplate && !tplEditor.questions.includes(q))) {
        if (sameTemplate && tplEditor.getSelected() === q) {
          ui.setText('qRubricGenStatus', '底图或本题已修改，已保留当前内容。');
        }
        return { ok: false, staleView: true, reason: 'question_changed' };
      }
      // The original draft may still exist off-screen. Never retarget by id.
      applyRubricResult(q, res);
      if (sameTemplate) {
        tplEditor.render();
        if (model.editingTemplate) model.editingTemplate.questions = tplEditor.questions;
        if (tplEditor.getSelected() === q) {
          view.renderInspector(q);
          ui.setHidden('qRubricGenStatus', false);
          const refNote = res.referenceFileCount ? `，已结合 ${res.referenceFileCount} 份参考文件` : '';
          ui.setText(
            'qRubricGenStatus',
            `已由二轮复核模型 ${res.modelId} 生成（${(res.elapsedMs / 1000).toFixed(1)}s${refNote}），请核对无误后点击“保存模板”。`,
          );
        }
        hooks.setStatus?.(`第 ${q.question} 题评分细则已由 ${res.modelId} 自动生成`, 'ok');
      }
      return { ok: true, staleView: !sameTemplate, response: res };
    } catch (err) {
      if (model.editingTemplate === draft && tplEditor.getSelected() === q) {
        ui.setHidden('qRubricGenStatus', false);
        ui.setText('qRubricGenStatus', `生成失败：${err.message}`);
      }
      return { ok: false, error: err };
    } finally {
      ui.setDisabled('btnGenSingleRubric', false);
      ui.setDisabled('btnTplAiRubrics', false);
      ui.setText('btnGenSingleRubric', 'AI 生成本题细则');
    }
  }

  async function generateBatchRubrics() {
    if (!model.tplPaperCanvas) {
      alertUser('请先载入一张样例试卷图片，或点“使用当前阅卷页”作为底图。');
      return { ok: false, reason: 'no_canvas' };
    }
    syncInspector();
    const allQs = tplEditor.questions;
    if (!allQs.length) {
      alertUser('当前模板还没有题目框，请先点击“AI 自动识别题框”或手动在试卷上框选题目。');
      return { ok: false, reason: 'no_questions' };
    }
    const emptyQs = allQs.filter((q) => !q.rubric?.trim() && !q.taskPackId);
    let targets = emptyQs;
    if (!emptyQs.length) {
      if (!confirmUser(`模板内全部 ${allQs.length} 道题都已有评分细则，是否用二轮复核模型全部重新生成并覆盖？`)) {
        return { ok: false, reason: 'cancelled' };
      }
      targets = allQs;
    } else if (emptyQs.length < allQs.length) {
      const overwriteAll = confirmUser(
        `检测到 ${emptyQs.length} 道题尚未填写细则。\n点“确定”仅补全这 ${emptyQs.length} 道空白题；点“取消”则不执行。`,
      );
      if (!overwriteAll) return { ok: false, reason: 'cancelled' };
    }

    const draft = model.editingTemplate;
    const capturedTargets = targets.map((q) => ({ q, number: q.question, original: JSON.stringify(q) }));
    const capturedOpts = refStore.getOptions(draft?.id || '');
    const payload = serializeRubricGenPayload(structuredClone(capturedOpts));
    const extraDesc = describeRubricGenExtras(capturedOpts);
    const configVersion = model.config?.configVersion;
    const padding = model.config?.scanner?.cropPadding ?? 0.015;
    const concurrency = Math.min(capturedTargets.length, normalizeConcurrency(model.config?.grading?.concurrency));
    const revision = canvasRevision;
    const paperCanvas = model.tplPaperCanvas;
    const fullPaperImage = exportJpeg(paperCanvas, { maxSide: 2000, quality: 0.88 });

    ui.setDisabled('btnTplAiRubrics', true);
    ui.setDisabled('btnGenSingleRubric', true);
    let okCount = 0;
    let completed = 0;
    let lastModel = '';
    let configChanged = false;
    const errorsByIndex = [];
    const sameDraft = () => model.editingTemplate === draft;
    const samePaper = () => canvasRevision === revision && model.tplPaperCanvas === paperCanvas;
    const shouldStop = () => !sameDraft() || !samePaper() || configChanged ||
      Boolean(configVersion && model.config?.configVersion !== configVersion);
    function showProgress() {
      const count = `${completed}/${capturedTargets.length}`;
      ui.setText('btnTplAiRubrics', `生成细则 ${count}…`);
      if (sameDraft()) {
        hooks.setStatus?.(`正在${extraDesc}批量生成细则，已处理 ${count} 题，最多同时生成 ${concurrency} 题…`, 'busy');
      }
    }

    try {
      showProgress();
      await runConcurrent(capturedTargets, concurrency, async ({ q, number, original }, i) => {
        // Check both queued and in-flight jobs. Never replace a teacher's newer edits.
        function checkTarget() {
          if (!samePaper()) throw new Error('样例卷图已更换，未写入细则');
          if (!tplEditor.questions.includes(q) || JSON.stringify(q) !== original) {
            throw new Error('题目已修改或删除，未写入细则');
          }
        }
        try {
          checkTarget();
          const body = buildRubricRequestBody(q, fullPaperImage, paperCanvas, payload, padding);
          if (configVersion) body.expectedConfigVersion = configVersion;
          const res = await postJson('/api/rubric/generate', body);
          if (!sameDraft()) return;
          checkTarget();
          applyRubricResult(q, res);
          okCount++;
          lastModel = res.modelId;
          tplEditor.render();
          if (tplEditor.getSelected() === q) {
            view.renderInspector(q);
            ui.setHidden('qRubricGenStatus', false);
            ui.setText('qRubricGenStatus', `已由二轮复核模型 ${res.modelId} 生成`);
          }
        } catch (err) {
          if (err?.data?.code === 'CONFIG_CHANGED') configChanged = true;
          errorsByIndex[i] = `第 ${number} 题：${err.message}`;
        } finally {
          completed++;
          showProgress();
        }
      }, { shouldStop });
      const sameTemplate = sameDraft();
      const errors = errorsByIndex.filter(Boolean);
      if (sameTemplate && completed < capturedTargets.length) {
        const reason = samePaper() ? '模型配置已变更' : '样例卷图已更换';
        errors.push(`${reason}，剩余 ${capturedTargets.length - completed} 题未发送`);
      }
      if (sameTemplate && model.editingTemplate) {
        model.editingTemplate.questions = tplEditor.questions;
      }
      const msg = errors.length
        ? `批量生成完成：成功 ${okCount}/${capturedTargets.length} 题；失败：${errors.join('；')}`
        : `已由二轮复核模型 ${lastModel || ''} 批量生成 ${okCount} 道题的标准答案与评分细则，请核对后点击“保存模板”。`;
      if (sameTemplate) {
        hooks.setStatus?.(msg, errors.length ? 'error' : 'ok');
        if (errors.length) alertUser(msg);
      }
      return { ok: sameTemplate && errors.length === 0, okCount, errors, staleView: !sameTemplate };
    } finally {
      ui.setDisabled('btnTplAiRubrics', false);
      ui.setDisabled('btnGenSingleRubric', false);
      ui.setText('btnTplAiRubrics', 'AI 批量生成细则');
    }
  }

  async function save() {
    if (!model.editingTemplate) return { ok: false, reason: 'no_template' };
    syncInspector();
    try {
      const pageSide = ui.val('tplPageSideSelect') || model.editingTemplate.pageSide || 'auto';
      const payload = {
        ...model.editingTemplate,
        name: ui.val('tplNameInput').trim(),
        pageSide,
        questions: tplEditor.questions,
      };
      const res = await postJson('/api/templates', payload);
      const keepActive = ui.val('activeTemplateSelect') === '__auto_match__' ? '__auto_match__' : res.template.id;
      await reloadTemplates(keepActive);
      select(res.template.id);
      hooks.setStatus?.(`模板“${res.template.name}”已保存`, 'ok');
      return { ok: true, template: res.template };
    } catch (err) {
      alertUser(`保存失败：${err.message}`);
      return { ok: false, error: err };
    }
  }

  async function saveInlineTemplate() {
    const active = hooks.getActiveTemplate ? hooks.getActiveTemplate() : null;
    const name = promptUser('保存模板名称：', active ? active.name : `试卷模板 ${new Date().toLocaleDateString()}`);
    if (!name?.trim()) return { ok: false, reason: 'cancelled' };
    try {
      const canvas = hooks.getCurrentPaperCanvas?.() || model.tplPaperCanvas;
      const saved = await postJson('/api/templates', {
        ...(active ? { id: active.id, description: active.description, pageSide: active.pageSide } : {}),
        name: name.trim(),
        aspectRatio: canvas ? canvas.width / canvas.height : 0.707,
        layoutFingerprint: active?.layoutFingerprint,
        questions: inlineEditor.questions,
      });
      const keepActive = ui.val('activeTemplateSelect') === '__auto_match__' ? '__auto_match__' : saved.template.id;
      await reloadTemplates(keepActive);
      hooks.setStatus?.(`模板“${saved.template.name}”已保存，后续试卷将自动沿用。`, 'ok');
      return { ok: true, template: saved.template };
    } catch (err) {
      hooks.setStatus?.(`保存模板失败：${err.message}`, 'error');
      return { ok: false, error: err };
    }
  }

  async function remove(targetId = null) {
    const target = targetId ? (model.templates || []).find((t) => t.id === targetId) : model.editingTemplate;
    if (!target) return { ok: false, reason: 'no_template' };
    if (!confirmUser(`确定删除模板“${target.name}”吗？`)) return { ok: false, reason: 'cancelled' };
    try {
      const deletedId = target.id;
      await deleteJson(`/api/templates/${encodeURIComponent(deletedId)}`);
      refStore.deleteTemplate(deletedId);
      if (!model.editingTemplate || model.editingTemplate.id === deletedId) model.editingTemplate = null;
      await reloadTemplates();
      if (model.templates[0]) selectTemplateForEditing(model.templates[0].id);
      else renderPanel();
      return { ok: true };
    } catch (err) {
      alertUser(err.message);
      return { ok: false, error: err };
    }
  }

  async function reloadTemplates(selectId = '') {
    const res = await getJson('/api/templates');
    model.templates = res.templates || [];
    view.renderSelectors({
      templates: model.templates,
      configActiveTemplateId: model.config?.activeTemplateId || '',
      editingTemplateId: model.editingTemplate?.id || '',
    });
    if (
      selectId &&
      (selectId === '__auto_match__' ||
        selectId === '__ai_auto__' ||
        model.templates.some((t) => t.id === selectId))
    ) {
      ui.setVal('activeTemplateSelect', selectId);
    }
    hooks.renderPaperMetaStrip?.();
    return model.templates;
  }

  function bindEvents({ getElement: getEl = getElement } = {}) {
    const removers = [];
    const on = (el, ev, fn) => {
      if (!el) return;
      el.addEventListener(ev, fn);
      removers.push(() => el.removeEventListener?.(ev, fn));
    };

    on(getEl('btnNewTemplate'), 'click', () => createNewTemplate());
    on(getEl('tplPageSideSelect'), 'change', () => setPageSide(ui.val('tplPageSideSelect')));

    const syncReq = () => setRubricRequirements(ui.val('rubricReqInput'));
    on(getEl('rubricReqInput'), 'input', syncReq);
    on(getEl('rubricReqInput'), 'change', syncReq);

    on(getEl('btnUploadRefFiles'), 'click', () => ui.get('rubricRefFileInput')?.click());
    on(getEl('rubricRefEmpty'), 'click', () => ui.get('rubricRefFileInput')?.click());
    on(getEl('rubricRefFileInput'), 'change', (e) => {
      const p = addReferences(e.target.files);
      e.target.value = '';
      return p;
    });
    on(getEl('btnClearRefFiles'), 'click', () => clearReferences());

    const refDropzone = getEl('rubricRefDropzone');
    on(refDropzone, 'dragenter', (e) => {
      e.preventDefault();
      e.stopPropagation();
      refDropzone.classList.add('drag-over');
    });
    on(refDropzone, 'dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
      refDropzone.classList.add('drag-over');
    });
    on(refDropzone, 'dragleave', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!refDropzone.contains(e.relatedTarget)) refDropzone.classList.remove('drag-over');
    });
    on(refDropzone, 'drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      refDropzone.classList.remove('drag-over');
      if (e.dataTransfer?.files?.length) return addReferences(e.dataTransfer.files);
      return undefined;
    });

    on(getEl('tplImageFile'), 'change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      return loadTemplateImageFile(file);
    });
    on(getEl('btnTplUseCurrentPaper'), 'click', () => useCurrentPaperForTemplate());
    on(getEl('btnTplAiDetect'), 'click', () => detectTemplateLayout());
    on(getEl('btnGenSingleRubric'), 'click', () => generate('single'));
    on(getEl('btnTplAiRubrics'), 'click', () => generate('batch'));
    on(getEl('btnTplSave'), 'click', () => save());
    on(getEl('btnTplDelete'), 'click', () => remove());
    on(getEl('btnDeleteQuestion'), 'click', () => deleteSelectedQuestion());

    for (const id of ['qNumInput', 'qMaxScoreInput', 'qTitleInput', 'qStepInput', 'qRubricInput', 'qPointsInput']) {
      on(getEl(id), 'input', () => syncInspector());
      on(getEl(id), 'change', () => syncInspector());
    }
    on(getEl('qTaskPackSelect'), 'change', () => onTaskPackSelected(ui.val('qTaskPackSelect')));

    return {
      dispose() {
        for (const remove of removers.splice(0)) remove();
      },
    };
  }

  function generate(scope = 'single') {
    return scope === 'batch' ? generateBatchRubrics() : generateSingleRubric();
  }

  function saveTemplate() {
    return save();
  }

  function deleteTemplate(id = null) {
    return remove(id);
  }

  function selectTemplateForEditing(id) {
    return select(id);
  }

  function acceptTemplates(list) {
    model.templates = Array.isArray(list) ? list : [];
    return model.templates;
  }

  return {
    select,
    save,
    remove,
    generate,
    acceptTemplates,
    selectTemplateForEditing,
    createNewTemplate,
    drawPlaceholder,
    setReferenceCanvas,
    setPageSide,
    setRubricRequirements,
    addReferences,
    removeReference,
    clearReferences,
    syncInspector,
    onTaskPackSelected,
    deleteSelectedQuestion,
    loadTemplateImageFile,
    useCurrentPaperForTemplate,
    detectTemplateLayout,
    generateSingleRubric,
    generateBatchRubrics,
    saveTemplate,
    saveInlineTemplate,
    deleteTemplate,
    reloadTemplates,
    bindEvents,
    getEditors: () => ({ tpl: tplEditor, inline: inlineEditor }),
  };
}
