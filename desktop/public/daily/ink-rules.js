// Local review is strictly advisory. These functions take a saved blank and
// return either a separate piece of evidence or null. No scoring fields.
export function validInkRect(rect, cropped = false) {
  if (!Array.isArray(rect) || rect.length !== 4 ||
      !rect.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return false;
  const width = rect[2] - rect[0], height = rect[3] - rect[1];
  return width > 0 && height > 0 && (cropped === true ||
    (width >= .005 && height >= .005 && height <= .2 && width * height <= .075));
}

function clean(text) {
  return typeof text === 'string' ? text.normalize('NFC').replace(/\s+/gu, '') : '';
}

function usable(s) {
  return s.length <= 120 && /\p{Script=Han}/u.test(s) &&
    !/[#?？□�\u0000-\u001f]/u.test(s) &&
    !/^(?:未作答|空白|无作答|无法辨认|无法识别|看不清|字迹不清|未识别)$/u.test(s);
}

export function inkEligible(blank) {
  return Boolean(blank && !blank.manual && !blank.scoreEdited && !blank.pendingReview &&
    blank.audit?.route !== 'human' && Number.isFinite(blank.max) && blank.max > 0 &&
    blank.score === blank.max && usable(clean(blank.transcription)));
}

// Auto-detection is for short handwritten Chinese phrases. A formula with a
// Chinese condition or a note in parentheses is not a Chinese fill-in.
export function autoCandidate(blank) {
  return inkEligible(blank) && /^\p{Script=Han}{1,32}$/u.test(clean(blank.transcription));
}

// Only unambiguous lists of accepted phrases, never infer synonyms from a
// grading explanation such as “缺…判错” or “不接受…”.
function sameAllowedWriting(rule, words) {
  const text = clean(rule);
  if (/(?:不接受|判错|不给分|不得分|必须|除外|缺少|不含|不可|仅限|扣分|错误|但)/u.test(text)) return false;
  const match = text.match(/^([^，,。；;]+)[，,](?:也可接受|也接受|亦可接受|亦接受|可接受|也可写作)[：:]?([^，,。；;]+)[。]?$/u);
  const choices = match ? [match[1], ...match[2].split(/[、或]/u)] : text.replace(/。$/u, '').split('或');
  const options = choices.map(w => w.replace(/^[“「"]|[”」"]$/gu, ''));
  return options.length >= 2 && options.every(s => /^\p{Script=Han}{1,30}$/u.test(s)) &&
    words.every(w => options.includes(w));
}

// Return an exact distance fraction so ties stay ties, including repeated and
// supplementary characters. A smaller distance is a higher similarity.
function distance(x, y) {
  const a = Array.from(x), b = Array.from(y);
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row.push(Math.min(row[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1])));
    prev = row;
  }
  return { edits: prev[b.length], length: Math.max(a.length, b.length) };
}

export function inkDisagreement(blank, prediction) {
  if (!inkEligible(blank)) return null;
  const base = clean(blank.transcription), ssm = clean(prediction?.ssm), pph = clean(prediction?.pph);
  if (!usable(ssm) || !usable(pph) || base === ssm || base === pph) return null;
  const pair = distance(ssm, pph);
  if (pair.edits * 2 > pair.length) return null;
  for (const text of [ssm, pph]) {
    const other = distance(text, base);
    if (pair.edits * other.length >= other.edits * pair.length) return null;
  }
  if (sameAllowedWriting(blank.answer, [base, ssm, pph])) return null;
  return { ssm, pph, exact: ssm === pph };
}

export function inkSummary(hint) {
  return '批阅时读作「' + hint.base + '」，复核时读作「' + hint.ssm + '」' +
    (hint.ssm === hint.pph ? '' : '或「' + hint.pph + '」') + '。';
}
