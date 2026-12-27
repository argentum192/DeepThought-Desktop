import { validateMaskLayout } from '../print-mask.js';
import { positionBlanks } from './output.js';
import {
  anchorOptions,
  fitAnchorPair,
  isPoint,
  makeRegistration,
  withRegistration,
} from './registration.js';

const fields = {
  dx: 'registrationX',
  dy: 'registrationY',
  angle: 'registrationAngle',
};
const selects = ['registrationFirst', 'registrationSecond'];

export function createRegistrationPanel({
  $,
  bind,
  refresh,
  notice,
  persist,
  proof,
  cancelPlacement,
  reference,
  match,
}) {
  let source,
    draft,
    picking,
    matching,
    detail = '',
    error = '';

  function readInputs() {
    return Object.fromEntries(
      Object.entries(fields).map(([key, id]) => [key, $(id).valueAsNumber]),
    );
  }
  function fillInputs(values) {
    for (const [key, id] of Object.entries(fields)) {
      const value = Number.isFinite(values?.[key]) ? values[key] : 0;
      $(id).value = String(Number(value.toFixed(4)));
    }
  }
  function cancel() {
    source = draft = picking = matching = null;
    detail = error = '';
  }
  function start(page, rows, preset, dims) {
    cancel();
    if (!page || !rows?.length) return;
    const baseline = positionBlanks(rows, preset, { baseline: true });
    const { eligible, first, second } = anchorOptions(baseline, dims);
    const sameBasis =
      eligible.length > 0 &&
      eligible.every(
        (b) =>
          preset &&
          Object.hasOwn(preset, b.id) &&
          isPoint(preset[b.id]) &&
          b.x === preset[b.id][0] &&
          b.y === preset[b.id][1],
      );
    source = {
      page,
      rows,
      preset,
      dims,
      baseline,
      eligible,
      sample: sameBasis && reference(page),
    };
    for (const id of selects) {
      $(id).replaceChildren(...eligible.map((b) => new Option(b.id, b.id)));
    }
    $('registrationFirst').value = first?.id ?? '';
    $('registrationSecond').value = second?.id ?? '';
    fillInputs(rows[0].pageRegistration);
  }
  function sync(page, rows, preset, dims, enabled, busy) {
    if (!enabled || !rows?.length) {
      cancel();
      return;
    }
    if (
      (busy && matching) ||
      source?.page !== page ||
      source?.rows !== rows ||
      source?.preset !== preset ||
      Object.keys(dims).some((k) => dims[k] !== source.dims[k])
    ) {
      start(page, rows, preset, dims);
    }
    const { eligible, sample } = source;
    const saved = rows[0].pageRegistration;
    const blocked = busy || !!picking || !!matching;
    $('registrationReference').textContent = sample
      ? '仅在本机对照「' + sample.name + '」的印刷内容，匹配只生成预览。'
      : '先在同面样卷点击「同面复用位置」，再切到另一页匹配。';
    $('matchRegistration').disabled = blocked || !sample;
    for (const id of selects) $(id).disabled = blocked || eligible.length < 2;
    for (const id of Object.values(fields))
      $(id).disabled = blocked || !eligible.length;
    $('pickRegistration').disabled = blocked || eligible.length < 2;
    $('previewRegistration').disabled = blocked || !eligible.length;
    $('saveRegistration').disabled = busy || !draft || !!error;
    $('resetRegistration').disabled = blocked || !saved;
    $('cancelRegistration').disabled = busy;
    $('pageRegistration').dataset.preview = String(
      !!draft || !!picking || !!matching,
    );
    const status = $('registrationStatus');
    status.classList.toggle('error', !!error);
    const offset =
      page.side === 'back'
        ? [dims.backX, dims.backY]
        : [dims.frontX, dims.frontY];
    const message =
      error ||
      detail ||
      (!eligible.length
        ? '没有可校准的原始位置，请先复用同面位置或逐空手动设置。'
        : saved && (saved.width !== dims.width || saved.height !== dims.height)
          ? '纸张尺寸已改变，请按当前尺寸重新预览并保存。'
          : saved
            ? '本页校准已保存，重新取点会以原始位置为基准。'
            : eligible.length < 2
              ? '可用参照点不足两个，请直接输入偏移。'
              : '建议选相距较远的两空，核对原图后再保存。');
    status.textContent =
      message +
      (offset.some(Boolean)
        ? ' 勾叉另含打印机偏移（右 ' +
          offset[0] +
          '、下 ' +
          offset[1] +
          ' mm）。'
        : '');
  }
  bind('matchRegistration', 'click', async () => {
    if (!source?.sample || $('matchRegistration').disabled) return;
    cancelPlacement();
    const captured = source;
    matching = captured;
    draft = null;
    error = '';
    detail = '正在本机对照同面样卷…';
    refresh();
    try {
      const fit = await match(captured.sample, captured.page, captured.dims);
      if (matching !== captured) return;
      matching = null;
      fillInputs(fit);
      preview(
        '匹配 ' + fit.count + ' 处，均方根偏差 ' + fit.rms.toFixed(2) + ' mm。',
      );
    } catch (e) {
      if (matching !== captured) return;
      matching = null;
      error = e.message;
      refresh();
      notice(error, true);
    }
  });
  function preview(extra = '') {
    if (!source) return;
    cancelPlacement();
    const { rows, baseline, page, dims, preset } = source;
    draft = picking = null;
    detail = error = '';
    try {
      const fit = makeRegistration(baseline, dims, readInputs());
      const next = withRegistration(rows, fit);
      const blanks = positionBlanks(next, preset);
      draft = { rows: next, blanks, fit };
      const check = [];
      for (const b of blanks) {
        if (b.x == null || b.y == null) continue;
        if (!isPoint([b.x, b.y]))
          throw new Error('第 ' + b.id + ' 空超出纸边，请减少偏移或转角。');
        // Until a score is known, check that either verdict would fit.
        if (b.score == null)
          check.push({ ...b, score: 0 }, { ...b, score: b.max });
        else check.push(b);
      }
      validateMaskLayout(
        [{ name: page.name, side: page.side, blanks: check }],
        dims,
      );
      const missing = blanks.filter((b) => !isPoint([b.x, b.y])).length;
      detail =
        extra +
        '预览未保存，校准 ' +
        Object.keys(fit.points).length +
        ' 空。' +
        (missing ? '还有 ' + missing + ' 空需手动定位。' : '') +
        '请核对各处落笔位置。';
    } catch (e) {
      error = e.message;
    }
    refresh();
    notice(error || detail, !!error);
  }
  function displayNextPoint() {
    const i = picking.targets.length;
    detail =
      '请在原图点击第 ' +
      picking.refs[i].id +
      ' 空的落笔处（' +
      (i + 1) +
      ' / 2）。';
    refresh();
    notice(detail);
  }
  function pick(point) {
    if (!picking || !isPoint(point)) return;
    picking.targets.push(point);
    if (picking.targets.length === 1) return displayNextPoint();
    try {
      const fit = fitAnchorPair(
        picking.refs.map((b) => [b.x, b.y]),
        picking.targets,
        source.dims,
      );
      fillInputs(fit);
      preview('参照点偏差 ' + fit.residual.toFixed(2) + ' mm。');
    } catch (e) {
      picking = null;
      error = e.message;
      refresh();
      notice(error, true);
    }
  }
  bind('pickRegistration', 'click', () => {
    if (!source || $('pickRegistration').disabled) return;
    cancelPlacement();
    const refs = selects.map((id) =>
      source.eligible.find((b) => b.id === $(id).value),
    );
    draft = null;
    if (!refs[0] || !refs[1] || refs[0] === refs[1]) {
      error = '请先选择两个不同的空。';
      refresh();
      return;
    }
    error = '';
    picking = { refs, targets: [] };
    displayNextPoint();
  });
  for (const id of Object.values(fields))
    bind(id, 'input', () => {
      if (!source || picking || (!draft && !error)) return;
      draft = null;
      error = '';
      detail = '参数已变化，请重新预览。';
      refresh();
    });
  bind('previewRegistration', 'click', () => {
    if (!$('previewRegistration').disabled) preview();
  });
  bind('cancelRegistration', 'click', () => {
    cancel();
    refresh();
    notice('已返回当前保存的位置。');
  });
  bind('saveRegistration', 'click', async () => {
    if (!source || !draft || error || $('saveRegistration').disabled) return;
    const values = readInputs();
    if (Object.keys(values).some((k) => values[k] !== draft.fit[k]))
      return preview();
    await persist(source, draft.rows);
  });
  bind('resetRegistration', 'click', async () => {
    if (source && !$('resetRegistration').disabled)
      await persist(source, withRegistration(source.rows, null));
  });
  bind('registrationProof', 'click', () => {
    if (!$('registrationProof').disabled) proof();
  });

  return {
    sync,
    cancel,
    pick,
    get active() {
      return !!draft || !!picking || !!matching;
    },
    get picking() {
      return !!picking;
    },
    get targets() {
      return picking?.targets || [];
    },
    get draft() {
      return draft;
    },
    get invalid() {
      return !!error || !!picking || !!matching;
    },
  };
}
