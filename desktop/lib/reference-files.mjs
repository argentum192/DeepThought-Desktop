// Zero-dependency reference file parser and validator for AI rubric/reference-answer generation.
// Supports images (PNG/JPEG/WebP), PDF documents, Word (.docx via built-in zlib), and text/Markdown files.

import { inflateRawSync } from 'node:zlib';
import path from 'node:path';

export const MAX_REFERENCE_FILES = 8;
export const MAX_SINGLE_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_TOTAL_BINARY_BYTES = 18 * 1024 * 1024;
export const MAX_SINGLE_TEXT_CHARS = 40000;
export const MAX_TOTAL_TEXT_CHARS = 60000;
export const MAX_DOCX_IMAGES = 6;
export const MAX_DOCX_SINGLE_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_DOCX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_ZIP_XML_BYTES = 20 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.csv',
  '.tsv',
  '.json',
  '.html',
  '.htm',
  '.xml',
  '.tex',
  '.yaml',
  '.yml',
]);

const IMAGE_EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function sanitizeFilename(name, fallback = '参考文件') {
  const cleaned = String(name || '')
    .replace(/[\r\n\t\0]/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, 120);
}

function parseGenericDataUrl(dataUrl) {
  const m = /^data:([^;,]+)?;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || '').trim());
  if (!m) return null;
  const mimeType = (m[1] || 'application/octet-stream').toLowerCase().trim();
  const base64 = m[2].replace(/\s+/g, '');
  return { mimeType, base64 };
}

function decodeXmlEntities(str) {
  return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g, (_, entity) => {
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'amp') return '&';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    }
    return '';
  });
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * Extract readable plain text (preserving paragraphs, tables, superscripts/subscripts, and OMML math text)
 * from a WordprocessingML XML string (word/document.xml, footnotes.xml, etc.).
 */
export function extractWordXmlText(xml) {
  if (!xml) return '';

  // Preserve chemical/math superscripts and subscripts inside short runs so formulas like SO_{4}^{2-} stay unambiguous
  let processed = xml.replace(/<w:r\b[^>]*>[\s\S]*?<\/w:r>/g, (run) => {
    const vertMatch = /<w:vertAlign\b[^>]*\bw:val="(superscript|subscript)"[^>]*\/?>/.exec(run);
    if (!vertMatch) return run;
    const textParts = [];
    for (const m of run.matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      textParts.push(m[1]);
    }
    const combined = textParts.join('');
    if (!combined || combined.length > 16) return run;
    const marker = vertMatch[1] === 'superscript' ? '^' : '_';
    return `${marker}{${combined}}`;
  });

  processed = processed
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>\s*<\/w:tc>/g, '\t')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/\t\s*<\/w:tr>/g, '\n')
    .replace(/<\/w:tr>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeXmlEntities(processed)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return decoded;
}

/**
 * Parse a ZIP archive buffer by reading its End of Central Directory & Central Directory entries.
 * Returns a Map<entryName, { compression, compressedSize, uncompressedSize, localHeaderOffset }>.
 */
function readZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw badRequest('Word 文件（.docx）格式无效或已损坏');
  }

  // Locate End of Central Directory (signature 0x06054b50)
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw badRequest('Word 文件（.docx）格式无效或已损坏');
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buf.length) {
    throw badRequest('Word 文件（.docx）索引损坏');
  }

  const entries = new Map();
  let pos = cdOffset;
  for (let i = 0; i < entryCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const compression = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    entries.set(name, { compression, compressedSize, uncompressedSize, localHeaderOffset });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntryBuffer(buf, entry, maxBytes) {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== 0x04034b50) {
    throw badRequest('Word 文件（.docx）内部条目损坏');
  }
  const nameLen = buf.readUInt16LE(offset + 26);
  const extraLen = buf.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw badRequest('Word 文件（.docx）内部数据不完整');
  }
  const raw = buf.subarray(dataStart, dataEnd);
  if (entry.compression === 0) {
    if (raw.length > maxBytes) throw badRequest('Word 文件内部数据过大');
    return raw;
  }
  if (entry.compression === 8) {
    return inflateRawSync(raw, { maxOutputLength: maxBytes });
  }
  throw badRequest('Word 文件使用了不支持的压缩格式');
}

/**
 * Extract document text (body + footnotes/endnotes) and up to MAX_DOCX_IMAGES embedded raster images
 * from a .docx Buffer using only Node.js built-in zlib.
 */
export function extractDocxContent(buf, filename = '参考文档.docx') {
  const entries = readZipEntries(buf);
  const docEntry = entries.get('word/document.xml');
  if (!docEntry) {
    throw badRequest(`文件“${filename}”不是有效的 Word（.docx）文档`);
  }

  const xmlSections = [];
  const primaryXml = readZipEntryBuffer(buf, docEntry, MAX_ZIP_XML_BYTES).toString('utf8');
  const mainText = extractWordXmlText(primaryXml);
  if (mainText) xmlSections.push(mainText);

  for (const extraName of ['word/footnotes.xml', 'word/endnotes.xml']) {
    const extraEntry = entries.get(extraName);
    if (!extraEntry) continue;
    try {
      const extraText = extractWordXmlText(
        readZipEntryBuffer(buf, extraEntry, MAX_ZIP_XML_BYTES).toString('utf8'),
      );
      if (extraText) xmlSections.push(extraText);
    } catch {
      // ignore unreadable optional footnote xml
    }
  }

  const mediaNames = [...entries.keys()]
    .filter((n) => n.startsWith('word/media/') && IMAGE_EXT_MIME[path.extname(n).toLowerCase()])
    .sort(naturalCompare);

  const images = [];
  let totalImgBytes = 0;
  for (const mediaName of mediaNames) {
    if (images.length >= MAX_DOCX_IMAGES) break;
    const entry = entries.get(mediaName);
    if (!entry) continue;
    const estSize = entry.uncompressedSize || entry.compressedSize;
    if (estSize < 512 || estSize > MAX_DOCX_SINGLE_IMAGE_BYTES) continue;
    if (totalImgBytes + estSize > MAX_DOCX_TOTAL_IMAGE_BYTES) continue;
    try {
      const imgBuf = readZipEntryBuffer(buf, entry, MAX_DOCX_SINGLE_IMAGE_BYTES);
      if (imgBuf.length < 512 || totalImgBytes + imgBuf.length > MAX_DOCX_TOTAL_IMAGE_BYTES)
        continue;
      const mimeType = IMAGE_EXT_MIME[path.extname(mediaName).toLowerCase()];
      const data = imgBuf.toString('base64');
      totalImgBytes += imgBuf.length;
      images.push({
        name: path.basename(mediaName),
        mimeType,
        data,
        dataUrl: `data:${mimeType};base64,${data}`,
        bytes: imgBuf.length,
      });
    } catch {
      // skip corrupt embedded image
    }
  }

  let text = xmlSections.join('\n\n').trim();
  if (text.length > MAX_SINGLE_TEXT_CHARS) {
    text = text.slice(0, MAX_SINGLE_TEXT_CHARS) + '\n[注：参考文档正文过长，已自动截断]';
  }

  if (!text && images.length === 0) {
    throw badRequest(
      `Word 文件“${filename}”中未提取到可读取的文字或图片，建议另存为 PDF 或截图后上传`,
    );
  }

  return { text, images };
}

function validateEmbeddedImage(img, parentName) {
  const parsed = parseGenericDataUrl(
    img?.dataUrl || (img?.mimeType && img?.data ? `data:${img.mimeType};base64,${img.data}` : ''),
  );
  if (!parsed || !/^image\/(png|jpeg|webp)$/.test(parsed.mimeType)) {
    throw badRequest(`参考文件“${parentName}”中的附图格式无效`);
  }
  const bytes = Buffer.byteLength(parsed.base64, 'base64');
  if (bytes > MAX_DOCX_SINGLE_IMAGE_BYTES) {
    throw badRequest(`参考文件“${parentName}”中的单张附图过大`);
  }
  return {
    name: sanitizeFilename(img?.name, '附图'),
    mimeType: parsed.mimeType,
    data: parsed.base64,
    dataUrl: `data:${parsed.mimeType};base64,${parsed.base64}`,
    bytes,
  };
}

/**
 * Validate and normalize a single teacher-uploaded reference file into a model-ready representation:
 * - image: { name, kind: 'image', mimeType, data, dataUrl, bytes }
 * - pdf:   { name, kind: 'pdf', mimeType: 'application/pdf', data, dataUrl, bytes }
 * - docx:  { name, kind: 'docx', mimeType, text, images[], bytes }
 * - text:  { name, kind: 'text', mimeType: 'text/plain', text, images: [], bytes }
 */
export function parseReferenceFile(raw) {
  if (!raw || typeof raw !== 'object') {
    throw badRequest('参考文件数据格式无效');
  }
  const name = sanitizeFilename(raw.name, '参考文件');
  const ext = path.extname(name).toLowerCase();
  const declaredMime = String(raw.mimeType || '')
    .toLowerCase()
    .trim();

  if (ext === '.doc' || declaredMime === 'application/msword') {
    throw badRequest(`暂不支持旧版 .doc 格式（${name}），请先另存为 .docx 或 PDF 后上传`);
  }

  // Pre-extracted text/docx object (e.g. from frontend upload or /api/rubric/parse-reference)
  if (!raw.dataUrl && (typeof raw.text === 'string' || Array.isArray(raw.images))) {
    let text = String(raw.text || '')
      .replace(/^\uFEFF/, '')
      .trim();
    if (text.length > MAX_SINGLE_TEXT_CHARS) {
      text = text.slice(0, MAX_SINGLE_TEXT_CHARS) + '\n[注：参考文本过长，已自动截断]';
    }
    const rawImages = Array.isArray(raw.images) ? raw.images.slice(0, MAX_DOCX_IMAGES) : [];
    const images = rawImages.map((img) => validateEmbeddedImage(img, name));
    if (!text && images.length === 0) {
      throw badRequest(`参考文件“${name}”内容为空`);
    }
    const kind = raw.kind === 'docx' || ext === '.docx' ? 'docx' : 'text';
    const imageBytes = images.reduce((sum, im) => sum + im.bytes, 0);
    return {
      name,
      kind,
      mimeType:
        kind === 'docx'
          ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          : 'text/plain',
      text,
      images,
      bytes: Buffer.byteLength(text, 'utf8') + imageBytes,
      binaryBytes: imageBytes,
    };
  }

  const parsed = parseGenericDataUrl(raw.dataUrl);
  if (!parsed) {
    throw badRequest(`参考文件“${name}”数据格式无效`);
  }

  const effectiveMime =
    parsed.mimeType !== 'application/octet-stream' ? parsed.mimeType : declaredMime;
  const buf = Buffer.from(parsed.base64, 'base64');
  if (!buf.length) {
    throw badRequest(`参考文件“${name}”内容为空`);
  }
  if (buf.length > MAX_SINGLE_FILE_BYTES) {
    throw badRequest(
      `参考文件“${name}”超过 ${Math.round(MAX_SINGLE_FILE_BYTES / (1024 * 1024))} MB 上限，请压缩或拆分后上传`,
    );
  }

  // 1. Raster images (PNG / JPEG / WebP)
  if (/^image\/(png|jpeg|webp)$/.test(effectiveMime) || IMAGE_EXT_MIME[ext]) {
    const mimeType = /^image\/(png|jpeg|webp)$/.test(effectiveMime)
      ? effectiveMime
      : IMAGE_EXT_MIME[ext];
    return {
      name,
      kind: 'image',
      mimeType,
      data: parsed.base64,
      dataUrl: `data:${mimeType};base64,${parsed.base64}`,
      bytes: buf.length,
      binaryBytes: buf.length,
    };
  }

  // 2. PDF documents
  if (effectiveMime === 'application/pdf' || ext === '.pdf') {
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw badRequest(`PDF 参考文件“${name}”文件头无效，请确认未损坏`);
    }
    return {
      name,
      kind: 'pdf',
      mimeType: 'application/pdf',
      data: parsed.base64,
      dataUrl: `data:application/pdf;base64,${parsed.base64}`,
      bytes: buf.length,
      binaryBytes: buf.length,
    };
  }

  // 3. Word (.docx)
  if (
    effectiveMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === '.docx'
  ) {
    const extracted = extractDocxContent(buf, name);
    const imageBytes = extracted.images.reduce((sum, im) => sum + im.bytes, 0);
    return {
      name,
      kind: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      text: extracted.text,
      images: extracted.images,
      bytes: buf.length,
      binaryBytes: imageBytes,
    };
  }

  // 4. Plain text / Markdown / CSV / JSON / HTML / LaTeX
  if (
    effectiveMime.startsWith('text/') ||
    effectiveMime === 'application/json' ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    let text = buf
      .toString('utf8')
      .replace(/^\uFEFF/, '')
      .trim();
    if (!text) throw badRequest(`参考文本文件“${name}”内容为空`);
    if (text.length > MAX_SINGLE_TEXT_CHARS) {
      text = text.slice(0, MAX_SINGLE_TEXT_CHARS) + '\n[注：参考文本过长，已自动截断]';
    }
    return {
      name,
      kind: 'text',
      mimeType: 'text/plain',
      text,
      images: [],
      bytes: buf.length,
      binaryBytes: 0,
    };
  }

  throw badRequest(
    `暂不支持参考文件“${name}”的格式，请上传图片（PNG/JPG/WebP）、PDF、Word（.docx）或文本文件`,
  );
}

/**
 * Validate and normalize an array of reference files with aggregate size & text budgets.
 */
export function normalizeReferenceFiles(rawList = []) {
  if (!rawList) return [];
  if (!Array.isArray(rawList)) {
    throw badRequest('参考文件列表格式无效');
  }
  if (rawList.length > MAX_REFERENCE_FILES) {
    throw badRequest(`最多同时上传 ${MAX_REFERENCE_FILES} 份参考文件`);
  }

  const normalized = [];
  let totalBinary = 0;
  let totalText = 0;

  for (const item of rawList) {
    const parsed = parseReferenceFile(item);
    totalBinary += parsed.binaryBytes || 0;
    if (totalBinary > MAX_TOTAL_BINARY_BYTES) {
      throw badRequest(
        `已上传的参考文件总大小超过 ${Math.round(MAX_TOTAL_BINARY_BYTES / (1024 * 1024))} MB 上限，请减少文件数量或压缩图片/PDF`,
      );
    }
    if (parsed.text) {
      const remaining = MAX_TOTAL_TEXT_CHARS - totalText;
      if (remaining <= 0) {
        parsed.text = '[注：所有参考文件文本总量已达上限，此文件正文已省略]';
      } else if (parsed.text.length > remaining) {
        parsed.text = parsed.text.slice(0, remaining) + '\n[注：已达总文本上限，后续内容截断]';
      }
      totalText += parsed.text.length;
    }
    normalized.push(parsed);
  }

  return normalized;
}
