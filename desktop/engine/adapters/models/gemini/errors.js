// Never show raw response bodies, request headers, URLs, or credentials.
export async function apiError(response, label, secrets = []) {
  let error;
  try {
    error = (await response.json())?.error;
  } catch {}
  const status =
    typeof error?.status === 'string' && /^[A-Z_]+$/.test(error.status) ? error.status : '';
  const reasons = (Array.isArray(error?.details) ? error.details : [])
    .map((d) => d?.reason)
    .filter((r) => typeof r === 'string' && /^[A-Z_]{1,100}$/.test(r));
  let message = typeof error?.message === 'string' ? error.message : '';
  for (const secret of secrets) {
    if (!secret) continue;
    message = message.replaceAll(secret, '[已隐藏密钥]');
    const trimmed = typeof secret === 'string' ? secret.trim() : '';
    if (trimmed) message = message.replaceAll(trimmed, '[已隐藏密钥]');
  }
  message = message
    .replace(
      /(?:AIza[\w-]+|AQ\.[\w.-]+|sk-or-v1-[\w-]+|sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/gi,
      '[已隐藏密钥]',
    )
    .replace(/https?:\/\/\S+/g, '[网址]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 600);
  if (/eligible paid billing account/i.test(message))
    message =
      '服务端要求符合条件的付费结算账号及受支持地区；请核查该项目的结算资格和服务可用地区。' +
      message;
  const fallback = {
    400: '请求未被接受',
    401: '身份验证失败',
    403: '请求被拒绝（需查看具体原因）',
    404: '模型或接口不可用',
    429: '配额或调用频率受限',
  };
  return new Error(
    `${label} HTTP ${response.status}：${[status, ...reasons, message].filter(Boolean).join(' · ') || fallback[response.status] || '服务暂不可用'}`,
  );
}
