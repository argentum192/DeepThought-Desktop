export function parseRules(text) {
  const ids = new Set();
  return String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map((line, i) => {
    const [rawId, rawMax, ...rest] = line.split('|');
    const id = rawId.trim();
    const max = Number(rawMax);
    const answer = rest.join('|').trim();
    if (!id || ids.has(id) || !Number.isFinite(max) || max <= 0 || !answer)
      throw new Error('评分表第 ' + (i + 1) + ' 行有误。每行填写唯一空号 | 满分 | 答案与判分要求');
    ids.add(id);
    return { id, max, answer };
  });
}

export function verdict(score, max) {
  if (score === null) return '待核';
  if (score === max) return '正确';
  return score === 0 ? '错误' : '部分得分';
}

export function markKind(blank) {
  return { 正确: 'correct', 错误: 'wrong', 部分得分: 'partial', 待核: 'review' }[verdict(blank.score, blank.max)];
}

