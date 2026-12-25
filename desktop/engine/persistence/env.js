// Only parse data: never evaluate shell syntax or expand environment variables.
export function parseEnv(text) {
  if (typeof text !== 'string' || text.length > 65536) throw new Error('.env 文件过大或格式无效');
  const allowed = ['DECISIONS_API_KEY'];
  const result = {};
  for (const [i, raw] of text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) throw new Error(`.env 第 ${i + 1} 行格式无效`);
    const [, name, rest] = match;
    if (!allowed.includes(name))
      throw new Error(`.env 第 ${i + 1} 行包含不支持的字段；仅接受 DECISIONS_API_KEY`);
    if (Object.hasOwn(result, name)) throw new Error(`${name} 重复定义`);
    let value;
    if (/^["']/.test(rest)) {
      const quote = rest[0],
        end = rest.indexOf(quote, 1);
      if (end < 0 || !/^\s*(?:#.*)?$/.test(rest.slice(end + 1)))
        throw new Error(`.env 第 ${i + 1} 行引号格式无效`);
      value = rest.slice(1, end);
    } else value = rest.replace(/\s+#.*$/, '').trim();
    if (!value || /\s|\$|`/.test(value)) throw new Error(`${name} 为空或包含无效字符`);
    result[name] = value;
  }
  for (const name of allowed) if (!result[name]) throw new Error(`.env 缺少 ${name}`);
  return result;
}

export function parseEnvFlexible(text) {
  try {
    return { ...parseEnv(text), ignoredKeys: [] };
  } catch {
    if (typeof text !== 'string' || text.length > 65536) throw new Error('.env 文件过大或格式无效');
    let key = '';
    const ignoredKeys = [];
    for (const [i, raw] of text
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .entries()) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match) throw new Error(`.env 第 ${i + 1} 行格式无效`);
      const [, name, rest] = match;
      let value;
      if (/^["']/.test(rest)) {
        const quote = rest[0],
          end = rest.indexOf(quote, 1);
        if (end < 0 || !/^\s*(?:#.*)?$/.test(rest.slice(end + 1)))
          throw new Error(`.env 第 ${i + 1} 行引号格式无效`);
        value = rest.slice(1, end);
      } else {
        value = rest.replace(/\s+#.*$/, '').trim();
      }
      if (name === 'DECISIONS_API_KEY') {
        if (key) throw new Error('DECISIONS_API_KEY 重复定义');
        if (!value || /\s|\$|`/.test(value))
          throw new Error('DECISIONS_API_KEY 为空或包含无效字符');
        key = value;
      } else {
        ignoredKeys.push(name);
      }
    }
    if (!key) throw new Error('.env 缺少 DECISIONS_API_KEY');
    return { DECISIONS_API_KEY: key, ignoredKeys };
  }
}
