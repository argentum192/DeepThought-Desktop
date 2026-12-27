// Template manager view: selectors, sidebar, rubric reference panel, question inspector
// and reference canvas helpers. Renders via DOM + callbacks only (no fetch / persistence).

import { formatFileSize } from './references.js';
import { isDemoTemplate, realTemplatePreference } from './choice.js';

export function createTemplatesView({
  getElement,
  formatSideTag = () => '',
  callbacks = {},
  doc = null,
} = {}) {
  const getDoc = () => doc || globalThis.document;
  const el = (id) => getElement(id);

  function renderSidebar({ templates = [], editingTemplateId = '' } = {}) {
    const list = el('templateList');
    if (!list) return;
    list.replaceChildren();
    const d = getDoc();
    for (const tpl of templates) {
      const btn = d.createElement('button');
      btn.type = 'button';
      btn.className = 'tpl-item' + (editingTemplateId === tpl.id ? ' active' : '');
      const totalPts = tpl.questions.reduce((s, q) => s + (Number(q.maxScore) || 0), 0);
      const sideLabel = formatSideTag(tpl.pageSide && tpl.pageSide !== 'auto' ? tpl.pageSide : '');
      btn.innerHTML = `<strong></strong><span>${sideLabel ? `[${sideLabel}] ` : ''}${tpl.questions.length} 道题 · 满分 ${totalPts} 分</span>`;
      const strong = typeof btn.querySelector === 'function' ? btn.querySelector('strong') : null;
      if (strong) strong.textContent = tpl.name;
      btn.addEventListener('click', () => callbacks.onSelectTemplate?.(tpl.id));
      list.appendChild(btn);
    }
  }

  function renderSelectors({
    templates = [],
    configActiveTemplateId = '',
    editingTemplateId = '',
  } = {}) {
    const sel = el('activeTemplateSelect');
    if (!sel) return;
    const prev = sel.value || realTemplatePreference(configActiveTemplateId);
    sel.replaceChildren();
    const d = getDoc();

    const placeholder = d.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '请选择模板或 AI 切题';
    sel.appendChild(placeholder);
    const autoMatchOpt = d.createElement('option');
    autoMatchOpt.value = '__auto_match__';
    autoMatchOpt.textContent = '按扫描顺序套用正反模板';
    sel.appendChild(autoMatchOpt);

    for (const tpl of templates) {
      const opt = d.createElement('option');
      opt.value = tpl.id;
      const sideLabel = formatSideTag(tpl.pageSide && tpl.pageSide !== 'auto' ? tpl.pageSide : '');
      opt.textContent = `${sideLabel ? `[${sideLabel}] ` : ''}${tpl.name}（${tpl.questions.length}题）`;
      if (isDemoTemplate(tpl.id)) opt.textContent = '[演示] ' + opt.textContent;
      sel.appendChild(opt);
    }
    const autoOpt = d.createElement('option');
    autoOpt.value = '__ai_auto__';
    autoOpt.textContent = 'AI 自动切题（无需模板）';
    sel.appendChild(autoOpt);

    if (prev && [...sel.options].some((o) => o.value === prev)) {
      sel.value = prev;
    } else {
      sel.value = '';
    }
    renderSidebar({ templates, editingTemplateId });
  }

  function setRubricError(message = '') {
    const errorEl = el('rubricRefError');
    if (!errorEl) return;
    errorEl.textContent = message;
    errorEl.hidden = !message;
  }

  function renderRubricBadge(options) {
    const badge = el('rubricGenSummaryBadge');
    if (!badge || !options) return;
    const hasReq = Boolean(String(options.requirements || '').trim());
    const fileCount = (options.referenceFiles || []).length;
    const parts = [];
    if (hasReq) parts.push('已填要求');
    if (fileCount > 0) parts.push(`${fileCount} 份参考`);
    badge.textContent = parts.join(' · ');
    badge.hidden = parts.length === 0;
  }

  function renderRubricPanel({ options }) {
    if (!options) return;
    const d = getDoc();
    const reqInput = el('rubricReqInput');
    if (reqInput && reqInput.value !== options.requirements) reqInput.value = options.requirements;

    const listEl = el('rubricRefList');
    const emptyEl = el('rubricRefEmpty');
    const clearBtn = el('btnClearRefFiles');
    if (listEl && emptyEl && clearBtn) {
      listEl.replaceChildren();
      const files = options.referenceFiles || [];
      emptyEl.hidden = files.length > 0;
      listEl.hidden = files.length === 0;
      clearBtn.hidden = files.length === 0;

      for (const f of files) {
        const li = d.createElement('li');
        li.className = 'ref-file-item';

        if (f.kind === 'image' && f.previewUrl) {
          const img = d.createElement('img');
          img.className = 'ref-thumb';
          img.src = f.previewUrl;
          img.alt = f.name;
          li.appendChild(img);
        } else {
          const badge = d.createElement('span');
          badge.className = `ref-badge kind-${f.kind}`;
          badge.textContent = f.kind === 'pdf' ? 'PDF' : f.kind === 'docx' ? 'DOC' : 'TXT';
          li.appendChild(badge);
        }

        const info = d.createElement('div');
        info.className = 'ref-file-info';
        const nameEl = d.createElement('span');
        nameEl.className = 'ref-file-name';
        nameEl.textContent = f.name;
        nameEl.title = f.name;
        const metaEl = d.createElement('span');
        metaEl.className = 'ref-file-meta';
        metaEl.textContent = f.meta || formatFileSize(f.bytes);
        info.append(nameEl, metaEl);

        const delBtn = d.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ref-remove-btn';
        delBtn.title = `移除 ${f.name}`;
        delBtn.setAttribute('aria-label', `移除 ${f.name}`);
        delBtn.textContent = '✕';
        delBtn.addEventListener('click', () => callbacks.onRemoveReference?.(f.id));

        li.append(info, delBtn);
        listEl.appendChild(li);
      }
    }
    renderRubricBadge(options);
  }

  function renderInspector(q) {
    el('questionEditorEmpty').hidden = Boolean(q);
    el('questionEditorForm').hidden = !q;
    el('btnDeleteQuestion').disabled = !q;
    el('qRubricGenStatus').hidden = true;
    if (!q) return;

    el('qNumInput').value = q.question || '';
    el('qMaxScoreInput').value = q.maxScore ?? 3;
    el('qTitleInput').value = q.title || '';
    el('qStepInput').value = String(q.scoreStep || 1);
    el('qTaskPackSelect').value = q.taskPackId || '';
    el('qRubricInput').value = q.rubric || '';
    el('qPointsInput').value = (q.scoringPoints || []).map((p) => p.label).join(', ');
  }

  function readInspectorPatch(currentQ) {
    const pointNames = el('qPointsInput')
      .value.split(/[,，、\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      question: el('qNumInput').value.trim() || currentQ.question,
      maxScore: Number(el('qMaxScoreInput').value) || currentQ.maxScore,
      title: el('qTitleInput').value.trim(),
      scoreStep: Number(el('qStepInput').value) || 1,
      taskPackId: el('qTaskPackSelect').value,
      rubric: el('qRubricInput').value,
      scoringPoints: pointNames.map((label, idx) => ({
        id: `pt_${idx + 1}`,
        label,
        instruction: `按教师细则，“${label}”这一得分点是否获得分数？`,
      })),
    };
  }

  function fillTaskPackFields(pack) {
    if (!pack) return;
    el('qNumInput').value = pack.question;
    el('qMaxScoreInput').value = pack.maxScore;
    el('qStepInput').value = String(pack.scoreStep);
    el('qRubricInput').value = pack.rubric;
    el('qPointsInput').value = (pack.scoringPoints || []).map((p) => p.label).join(', ');
  }

  function drawBlankPlaceholder(canvasEl, aspectRatio = 0.707) {
    const c = canvasEl || el('tplCanvas');
    c.width = 700;
    c.height = Math.round(700 / aspectRatio);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fdfdf9';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = '#e6ece4';
    ctx.lineWidth = 1;
    for (let y = 80; y < c.height; y += 64) {
      ctx.beginPath();
      ctx.moveTo(40, y);
      ctx.lineTo(c.width - 40, y);
      ctx.stroke();
    }
    ctx.fillStyle = '#9aa89f';
    ctx.font = '16px Microsoft YaHei, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('请载入高清扫描样例卷，或点击“使用当前阅卷页”作为底图', c.width / 2, c.height / 2);
    return null;
  }

  function setReferenceCanvas(canvasEl, srcCanvas) {
    const c = canvasEl || el('tplCanvas');
    c.width = srcCanvas.width;
    c.height = srcCanvas.height;
    c.getContext('2d').drawImage(srcCanvas, 0, 0);
    return { canvas: c, aspectRatio: Math.round((c.width / c.height) * 1000) / 1000 };
  }

  return {
    renderSelectors,
    renderSidebar,
    setRubricError,
    renderRubricBadge,
    renderRubricPanel,
    renderInspector,
    readInspectorPatch,
    fillTaskPackFields,
    drawBlankPlaceholder,
    setReferenceCanvas,
  };
}
