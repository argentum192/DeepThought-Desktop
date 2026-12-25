// Reference material preparation, per-template option isolation and payload serialization.
// Limits: 8 files, 15 MiB per file, 18 MiB total binary, 40,000 text chars per text file.

import { apiJson as defaultApiJson } from '../shared/http.js';

export const MAX_REF_FILES = 8;
export const MAX_REF_SINGLE_BYTES = 15 * 1024 * 1024;
export const MAX_REF_TOTAL_BINARY_BYTES = 18 * 1024 * 1024;
export const MAX_REF_TEXT_CHARS = 40000;
export const TEXT_REF_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.html', '.htm',
  '.xml', '.tex', '.yaml', '.yml',
]);

export function formatFileSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function getFileExt(name = '') {
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx).toLowerCase() : '';
}

export function estimateDataUrlBytes(dataUrl) {
  const comma = String(dataUrl || '').indexOf(',');
  if (comma < 0) return 0;
  const b64 = dataUrl.slice(comma + 1);
  return Math.floor((b64.length * 3) / 4);
}

export function readFileAsDataUrl(file, mimeOverride = '') {
  const mime = mimeOverride || file.type || 'application/octet-stream';
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error(`读取文件“${file.name}”失败`));
      reader.readAsDataURL(file);
    });
  }
  return file.arrayBuffer().then((ab) => {
    const bytes = new Uint8Array(ab);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return `data:${mime};base64,${btoa(binary)}`;
  });
}

export function createRubricOptionsStore({ map = new Map() } = {}) {
  function getOptions(templateId) {
    const key = templateId || '__default__';
    if (!map.has(key)) map.set(key, { requirements: '', referenceFiles: [] });
    return map.get(key);
  }

  return {
    getOptions,
    getMap: () => map,
    removeReference(templateId, refId) {
      const opts = getOptions(templateId);
      opts.referenceFiles = opts.referenceFiles.filter((item) => item.id !== refId);
      return opts;
    },
    clearReferences(templateId) {
      const opts = getOptions(templateId);
      opts.referenceFiles = [];
      return opts;
    },
    deleteTemplate(templateId) {
      map.delete(templateId);
    },
  };
}

export function makeReferenceId() {
  return `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export async function prepareImageReferenceFile(
  file,
  { createBitmap = (b) => createImageBitmap(b), doc = globalThis.document, readDataUrl } = {},
) {
  const readUrl = readDataUrl || readFileAsDataUrl;
  const supportedDirect = /^image\/(png|jpeg|webp)$/.test(file.type);
  let width = 0;
  let height = 0;
  let dataUrl = '';
  let mimeType = file.type;
  let bmp = null;

  try {
    bmp = await createBitmap(file);
    width = bmp.width;
    height = bmp.height;
    const maxDim = Math.max(width, height);
    const needsResize = maxDim > 2048 || !supportedDirect || file.size > 4 * 1024 * 1024;
    if (needsResize) {
      const scale = maxDim > 2048 ? 2048 / maxDim : 1;
      const outW = Math.max(1, Math.round(width * scale));
      const outH = Math.max(1, Math.round(height * scale));
      const canvas = doc.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(bmp, 0, 0, outW, outH);
      mimeType = file.type === 'image/png' && outW * outH <= 1600 * 1600 ? 'image/png' : 'image/jpeg';
      dataUrl =
        mimeType === 'image/png'
          ? canvas.toDataURL('image/png')
          : canvas.toDataURL('image/jpeg', 0.9);
      width = outW;
      height = outH;
    } else {
      dataUrl = await readUrl(file);
    }
  } catch {
    if (!supportedDirect) {
      throw new Error(`图片“${file.name}”无法解码，请转为 PNG 或 JPG 后重试`);
    }
    dataUrl = await readUrl(file);
  } finally {
    bmp?.close?.();
  }

  const bytes = estimateDataUrlBytes(dataUrl);
  if (bytes > MAX_REF_SINGLE_BYTES) {
    throw new Error(`图片“${file.name}”体积超过 15 MB 上限`);
  }
  return {
    id: makeReferenceId(),
    name: file.name,
    kind: 'image',
    mimeType,
    dataUrl,
    previewUrl: dataUrl,
    bytes,
    binaryBytes: bytes,
    sourceSize: file.size,
    meta: width && height ? `图片 · ${width}×${height} · ${formatFileSize(bytes)}` : `图片 · ${formatFileSize(bytes)}`,
  };
}

export async function prepareReferenceFile(file, deps = {}) {
  const postJson =
    deps.postJson ||
    ((url, body) => defaultApiJson(url, { method: 'POST', body: JSON.stringify(body) }));
  const readUrl = deps.readDataUrl || readFileAsDataUrl;
  const ext = getFileExt(file.name);
  const mime = (file.type || '').toLowerCase();

  if (ext === '.doc' || mime === 'application/msword') {
    throw new Error(`暂不支持旧版 .doc（${file.name}），请先另存为 .docx 或 PDF 后上传`);
  }
  if (file.size > MAX_REF_SINGLE_BYTES) {
    throw new Error(`文件“${file.name}”超过 15 MB 上限，请压缩或拆分后上传`);
  }

  if (mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'].includes(ext)) {
    return prepareImageReferenceFile(file, deps);
  }

  if (mime === 'application/pdf' || ext === '.pdf') {
    const header = await file.slice(0, 5).text();
    if (header !== '%PDF-') {
      throw new Error(`PDF 文件“${file.name}”格式无效或已损坏`);
    }
    const rawUrl = await readUrl(file);
    const base64 = rawUrl.slice(rawUrl.indexOf(',') + 1);
    const dataUrl = `data:application/pdf;base64,${base64}`;
    return {
      id: makeReferenceId(),
      name: file.name,
      kind: 'pdf',
      mimeType: 'application/pdf',
      dataUrl,
      bytes: file.size,
      binaryBytes: file.size,
      sourceSize: file.size,
      meta: `PDF · ${formatFileSize(file.size)}`,
    };
  }

  if (
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === '.docx'
  ) {
    const dataUrl = await readUrl(file);
    const res = await postJson('/api/rubric/parse-reference', {
      name: file.name,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      dataUrl,
    });
    const parsed = res.file;
    const images = Array.isArray(parsed.images) ? parsed.images : [];
    const imgBytes = images.reduce((sum, im) => sum + estimateDataUrlBytes(im.dataUrl), 0);
    const metaParts = ['Word'];
    if (parsed.charCount) metaParts.push(`${parsed.charCount.toLocaleString()} 字`);
    if (parsed.imageCount) metaParts.push(`${parsed.imageCount} 图`);
    return {
      id: makeReferenceId(),
      name: parsed.name || file.name,
      kind: 'docx',
      mimeType: parsed.mimeType,
      text: parsed.text || '',
      images,
      bytes: file.size,
      binaryBytes: imgBytes,
      sourceSize: file.size,
      meta: metaParts.join(' · '),
    };
  }

  if (mime.startsWith('text/') || mime === 'application/json' || TEXT_REF_EXTENSIONS.has(ext)) {
    let text = (await file.text()).replace(/^\uFEFF/, '').trim();
    if (!text) throw new Error(`文本文件“${file.name}”内容为空`);
    let truncated = false;
    if (text.length > MAX_REF_TEXT_CHARS) {
      text = text.slice(0, MAX_REF_TEXT_CHARS) + '\n[注：参考文本过长，已自动截断]';
      truncated = true;
    }
    return {
      id: makeReferenceId(),
      name: file.name,
      kind: 'text',
      mimeType: 'text/plain',
      text,
      images: [],
      bytes: file.size,
      binaryBytes: 0,
      sourceSize: file.size,
      meta: `文本 · ${text.length.toLocaleString()} 字${truncated ? '（已截断）' : ''}`,
    };
  }

  throw new Error(`暂不支持“${file.name}”格式，请上传图片、PDF、Word（.docx）或文本文件`);
}

export async function addRubricReferenceFiles(fileList, options, deps = {}) {
  const files = Array.from(fileList || []);
  if (!files.length) return { added: 0, errors: [], options };
  const onStart = deps.onStart || (() => {});
  const onFinish = deps.onFinish || (() => {});
  onStart();
  const errors = [];
  let added = 0;

  try {
    for (const file of files) {
      if (options.referenceFiles.length >= MAX_REF_FILES) {
        errors.push(`最多同时上传 ${MAX_REF_FILES} 份参考文件`);
        break;
      }
      const dup = options.referenceFiles.find(
        (existing) => existing.name === file.name && existing.sourceSize === file.size,
      );
      if (dup) continue;

      try {
        const prepared = await prepareReferenceFile(file, deps);
        const currentBin = options.referenceFiles.reduce((sum, item) => sum + (item.binaryBytes || 0), 0);
        if (currentBin + (prepared.binaryBytes || 0) > MAX_REF_TOTAL_BINARY_BYTES) {
          errors.push(`参考文件总大小超过 18 MB 上限，无法继续添加“${file.name}”`);
          continue;
        }
        options.referenceFiles.push(prepared);
        added++;
      } catch (err) {
        errors.push(err.message || `读取“${file.name}”失败`);
      }
    }
    return { added, errors, options };
  } finally {
    onFinish({ added, errors });
  }
}

export function serializeRubricGenPayload(options = { requirements: '', referenceFiles: [] }) {
  const requirements = String(options.requirements || '').trim();
  const referenceFiles = (options.referenceFiles || []).map((f) => {
    if (f.kind === 'image' || f.kind === 'pdf') {
      return { name: f.name, mimeType: f.mimeType, dataUrl: f.dataUrl };
    }
    return {
      name: f.name,
      kind: f.kind,
      mimeType: f.mimeType,
      text: f.text || '',
      ...(f.images?.length ? { images: f.images } : {}),
    };
  });
  return { requirements, referenceFiles };
}

export function describeRubricGenExtras(options = { requirements: '', referenceFiles: [] }) {
  const hasReq = Boolean(String(options.requirements || '').trim());
  const count = (options.referenceFiles || []).length;
  if (hasReq && count) return `结合生成要求与 ${count} 份参考文件`;
  if (hasReq) return '结合生成要求';
  if (count) return `结合 ${count} 份参考文件`;
  return '';
}
