import { canAdoptTrial } from '../grading/trial-record.js';

// The dialog never receives the grading session or writer. Only its explicit
// adoption button can authorize the caller to submit this score.
export function previewSingleTrial(item, result, signal, doc = globalThis.document) {
  if (signal.aborted) return false;
  const dialog = doc.createElement('dialog');
  dialog.className = 'single-trial';
  dialog.setAttribute('aria-label', '主评试判结果');
  const add = (parent, tag, text, className = '') => {
    const el = doc.createElement(tag);
    el.className = className;
    el.textContent = text;
    parent.appendChild(el);
    return el;
  };
  const manual = Number.isFinite(item.manualScore);
  const current = manual ? item.manualScore : item.result?.score;
  const previous = Number.isFinite(current) ? current + ' 分' : '待核';
  const eligible = canAdoptTrial(item, result);
  const proposed = eligible ? result.score + ' 分' : '待核';
  add(dialog, 'h3', '第 ' + item.questionDef.question + ' 题 · 主评试判（未保存）');
  const scores = add(dialog, 'div', '', 'single-trial-scores');
  add(scores, 'span', (manual ? '当前人工分 ' : '当前成绩 ') + previous);
  add(scores, 'strong', '试判 ' + proposed + ' / 满分 ' + item.questionDef.maxScore + ' 分');
  if (result.transcription) add(dialog, 'p', '识别作答　' + result.transcription);
  const reason = result.fullReason || result.shortReason || result.resolution;
  if (reason) add(dialog, 'p', '判分依据　' + reason);
  if (!eligible) {
    add(dialog, 'p', '试判未给出可采用的分数，原成绩保持不变。', 'single-trial-warning');
  } else if (manual) {
    add(dialog, 'p', '采用后将清除人工改分记录，用试判的 ' + proposed +
      ' 替换原人工分 ' + previous + '。', 'single-trial-warning');
  }
  const actions = add(dialog, 'div', '', 'single-trial-actions');
  const discard = add(actions, 'button', '保留原成绩', 'btn secondary');
  discard.autofocus = true;
  discard.addEventListener('click', () => dialog.close());
  let adopted = false;
  if (eligible) {
    const apply = add(actions, 'button', manual ? '确认覆盖人工分并保存' : '采用并保存', 'btn primary');
    apply.addEventListener('click', () => {
      adopted = true;
      dialog.close();
    });
  }
  // Keep page navigation shortcuts out of the modal. Native Esc still cancels.
  dialog.addEventListener('keydown', (e) => e.stopPropagation());
  const cancel = () => dialog.close();
  doc.body.appendChild(dialog);
  dialog.showModal();
  return new Promise((resolve) => {
    signal.addEventListener('abort', cancel, { once: true });
    dialog.addEventListener('close', () => {
      signal.removeEventListener('abort', cancel);
      dialog.remove();
      resolve(adopted && !signal.aborted);
    }, { once: true });
  });
}
