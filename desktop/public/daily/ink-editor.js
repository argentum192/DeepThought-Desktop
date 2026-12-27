import { parseRules } from '../daily-rules.js';
import { inkLayout } from './ink-plan.js';
import { validInkRect } from './ink-rules.js';

const names = { front: '正面', back: '背面' };
const packBoxes = boxes => Array.from(boxes, ([id, rect]) => ({ id, rect }));

export function readInkBoxes(data, rules) {
  const ids = new Set(rules.map(r => r.id));
  const result = new Map();
  if (data?.format !== 'eduocr-boxes-v1' || !Array.isArray(data.boxes) ||
      !data.boxes.length || data.boxes.length > ids.size)
    throw new Error('请选择导出的本面笔迹裁框文件。');
  for (const box of data.boxes) {
    if (!ids.has(box?.id) || result.has(box.id) || !validInkRect(box.rect))
      throw new Error('空号重复、与当前评分表不符或裁框无效，请检查文件。');
    result.set(box.id, box.rect);
  }
  return result;
}

function paint(host, id, rect, current) {
  const box = document.createElement('div'), label = document.createElement('span');
  box.className = 'ink-box' + (current ? ' is-current' : '');
  const [x, y, endX, endY] = rect;
  Object.assign(box.style, {
    left: x * 100 + '%', top: y * 100 + '%',
    width: (endX - x) * 100 + '%', height: (endY - y) * 100 + '%',
  });
  label.textContent = id;
  box.append(label);
  host.append(box);
}

export function createInkEditor({ $, bind, signal, context, imageUrl, download, review, commit }) {
  const dialog = $('inkEditor'), sample = $('inkSample'), select = $('inkBlank');
  const area = $('inkSheet'), image = $('inkImage'), host = $('inkRects');
  const status = message => { $('inkEditStatus').textContent = message; };
  let snapshot, drafts, side, drag, loaded = false;
  const draft = () => drafts[side];
  const changed = () => snapshot?.pages !== context().pages || snapshot?.folder !== context().folder;

  function draw(preview) {
    host.replaceChildren();
    for (const [id, rect] of draft().boxes) {
      if (preview && id === select.value) continue;
      paint(host, id, rect, id === select.value);
    }
    if (preview) paint(host, select.value, preview, true);
    $('inkRemove').disabled = !draft().boxes.has(select.value);
    $('inkExport').disabled = !draft().boxes.size;
  }

  function refresh(selected) {
    const { rules, boxes } = draft();
    select.replaceChildren(...rules.map(({ id, answer }) =>
      new Option((boxes.has(id) ? '✓ ' : '') + id + ' · ' + answer, id)));
    select.value = selected || rules.find(r => !boxes.has(r.id))?.id || rules[0]?.id || '';
    $('inkBlankCount').textContent = names[side] + '已框 ' + boxes.size + ' / ' + rules.length + ' 空';
    draw();
  }

  function showSample() {
    if (!dialog.open || changed()) return;
    const p = snapshot.pages[Number(sample.value)];
    drag = null;
    side = p.side;
    loaded = false;
    image.onload = () => { loaded = true; status(''); };
    image.onerror = () => { loaded = false; status('无法读取样卷，请刷新扫描目录。'); };
    image.src = imageUrl(p);
    $('inkViewport').scrollTop = 0;
    status('正在读取样卷…');
    refresh();
  }

  function open() {
    snapshot = context();
    drafts = {};
    const options = [];
    snapshot.pages.forEach((p, i) => {
      const s = p.side;
      if (!drafts[s]) {
        let rules;
        try { rules = parseRules(snapshot.rules[s]); } catch { return; }
        if (!rules.length) return;
        const prior = inkLayout({ ...review.settings, preferAuto: false }, s, snapshot.rules[s]);
        drafts[s] = { rules, boxes: new Map(prior.map(b => [b.id, b.rect])) };
      }
      options.push(new Option(names[s] + ' · ' + p.name, String(i)));
    });
    if (!options.length) throw new Error('请先选择扫描目录，填写对应面的逐空评分表。');
    sample.replaceChildren(...options);
    const current = snapshot.pages.indexOf(snapshot.current);
    if (drafts[snapshot.current?.side]) sample.value = String(current);
    dialog.showModal();
    showSample();
  }

  function point(e) {
    const r = area.getBoundingClientRect();
    const unit = n => Math.max(0, Math.min(1, n));
    return [unit((e.clientX - r.left) / r.width), unit((e.clientY - r.top) / r.height)];
  }
  function rectangle(e) {
    const [x, y] = point(e), [a, b] = drag.start;
    return [Math.min(x, a), Math.min(y, b), Math.max(x, a), Math.max(y, b)];
  }
  area.addEventListener('pointerdown', e => {
    if (e.button !== 0 || drag || !loaded || !select.value || changed()) return;
    e.preventDefault();
    area.setPointerCapture(e.pointerId);
    drag = { pointer: e.pointerId, start: point(e) };
  }, { signal });
  area.addEventListener('pointermove', e => {
    if (drag?.pointer === e.pointerId) draw(rectangle(e));
  }, { signal });
  area.addEventListener('pointerup', e => {
    if (drag?.pointer !== e.pointerId) return;
    const rect = rectangle(e);
    drag = null;
    if (!validInkRect(rect)) {
      status('裁框过小或过大，请重新框选一行手写答案。');
      return draw();
    }
    const { boxes, rules } = draft(), id = select.value;
    boxes.set(id, rect);
    const next = rules.slice(select.selectedIndex + 1).find(r => !boxes.has(r.id));
    refresh(next?.id || id);
    status('已框 ' + id + (next ? '，下一空 ' + next.id : '') + '。');
  }, { signal });
  area.addEventListener('lostpointercapture', () => {
    if (drag) { drag = null; draw(); }
  }, { signal });
  bind('inkSample', 'change', showSample);
  bind('inkBlank', 'change', () => {
    draw();
    host.querySelector('.is-current')?.scrollIntoView({ block: 'nearest' });
  });
  bind('inkRemove', 'click', () => {
    draft().boxes.delete(select.value);
    refresh(select.value);
    status('已移除，保存后生效。');
  });
  bind('inkImport', 'click', () => $('inkFile').click());
  bind('inkFile', 'change', async () => {
    const f = $('inkFile').files[0], original = draft();
    $('inkFile').value = '';
    if (!f) return;
    try {
      if (f.size > 128 * 1024) throw new Error('裁框文件过大。');
      const boxes = readInkBoxes(JSON.parse(await f.text()), original.rules);
      if (!dialog.open || original !== draft() || changed()) return;
      for (const [id, rect] of boxes) original.boxes.set(id, rect);
      refresh();
      status('已导入 ' + boxes.size + ' 个框。请对照样卷核实面次和位置后保存。');
    } catch (e) { status(e instanceof SyntaxError ? '裁框文件格式有误。' : e.message); }
  });
  bind('inkExport', 'click', () => {
    const data = { format: 'eduocr-boxes-v1', boxes: packBoxes(draft().boxes) };
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      '中文填空裁框-' + names[side] + '.json');
  });
  bind('inkSave', 'click', () => {
    if (changed()) return status('扫描目录已变化，请关闭后重新框选。');
    const layouts = { ...review.settings.layouts };
    for (const [s, d] of Object.entries(drafts)) {
      if (context().rules[s] !== snapshot.rules[s]) return status('评分表已变化，请重新框选。');
      layouts[s] = { rules: snapshot.rules[s].trim(), boxes: packBoxes(d.boxes) };
    }
    try {
      commit({ ...review.settings, layouts, preferAuto: false });
      dialog.close();
    } catch { status('裁框保存失败，请检查本地存储空间。'); }
  });
  bind('inkClose', 'click', () => dialog.close());
  bind('inkEditor', 'close', () => {
    image.onload = image.onerror = null;
    image.removeAttribute('src');
    drag = snapshot = drafts = null;
  });
  return { open };
}
