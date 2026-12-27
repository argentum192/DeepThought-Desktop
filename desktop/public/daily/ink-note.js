// Keep model-specific labels available without requiring teachers to interpret them.
export function inkReadingDetails(doc, hint) {
  const details = doc.createElement('details');
  details.className = 'ink-readings';
  const summary = doc.createElement('summary');
  summary.textContent = '为什么提示这一空？';
  const explanation = doc.createElement('div');
  explanation.textContent = '同一模型用两种方式读这处笔迹，结果' +
    (hint.ssm === hint.pph ? '一致' : '相近') +
    '，都和批阅时读到的文字不同。请对照原卷，分数仍由你决定。';
  const readings = doc.createElement('div');
  readings.textContent = 'SSM「' + hint.ssm + '」 · PPH「' + hint.pph + '」';
  details.append(summary, explanation, readings);
  return details;
}
