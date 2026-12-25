import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_REF_FILES,
  MAX_REF_SINGLE_BYTES,
  MAX_REF_TOTAL_BINARY_BYTES,
  MAX_REF_TEXT_CHARS,
  createRubricOptionsStore,
  estimateDataUrlBytes,
  serializeRubricGenPayload,
  describeRubricGenExtras,
  prepareImageReferenceFile,
  prepareReferenceFile,
  addRubricReferenceFiles,
} from '../public/templates/references.js';

function textFile(name, content = 'hello') {
  return new File([content], name, { type: 'text/plain' });
}

function pdfFile(name, sizeBytes) {
  const buf = new Uint8Array(sizeBytes);
  buf[0] = 0x25; buf[1] = 0x50; buf[2] = 0x44; buf[3] = 0x46; buf[4] = 0x2d; // %PDF-
  return new File([buf], name, { type: 'application/pdf' });
}

function fakeCanvasReturning(dataUrlValue) {
  const drawCalls = [];
  return {
    width: 0,
    height: 0,
    drawCalls,
    getContext: () => ({ fillRect() {}, drawImage(...a) { drawCalls.push(a); } }),
    toDataURL: () => dataUrlValue,
  };
}

test('B06.1 reference limits and pure helpers stay exact', () => {
  assert.equal(MAX_REF_FILES, 8);
  assert.equal(MAX_REF_SINGLE_BYTES, 15 * 1024 * 1024);
  assert.equal(MAX_REF_TOTAL_BINARY_BYTES, 18 * 1024 * 1024);
  assert.equal(MAX_REF_TEXT_CHARS, 40000);
  assert.equal(estimateDataUrlBytes('data:image/png;base64,AAAA'), 3);
});

test('B06.1 options store isolates references and requirements per template on shared Map', async () => {
  const sharedMap = new Map();
  const store = createRubricOptionsStore({ map: sharedMap });
  const a = store.getOptions('tplA');
  const b = store.getOptions('tplB');
  assert.notEqual(a, b);
  a.requirements = '只给 A';
  await addRubricReferenceFiles([textFile('a.txt', '参考A')], a);
  assert.equal(a.referenceFiles.length, 1);
  assert.equal(b.referenceFiles.length, 0);
  assert.equal(b.requirements, '');
  assert.equal(store.getOptions('tplA'), a, 'switching back restores exact same per-template options');
  assert.equal(store.getOptions(''), store.getOptions('__default__'));
  store.deleteTemplate('tplA');
  assert.equal(store.getOptions('tplA').referenceFiles.length, 0);
});

test('B06.1 max 8 files, duplicate skip and 40,000 char text truncation boundary', async () => {
  const opts = { requirements: '', referenceFiles: [] };
  const nine = Array.from({ length: 9 }, (_, i) => textFile(`t${i + 1}.txt`, `内容${i}`));
  const r1 = await addRubricReferenceFiles(nine, opts);
  assert.equal(r1.added, 8);
  assert.equal(opts.referenceFiles.length, 8);
  assert.ok(r1.errors.some((e) => e.includes('最多同时上传 8 份')));

  // Duplicate name + sourceSize skipped silently.
  const dup = await addRubricReferenceFiles([textFile('t1.txt', '内容0')], opts);
  assert.equal(dup.added, 0);
  assert.equal(opts.referenceFiles.length, 8);

  const opts2 = { requirements: '', referenceFiles: [] };
  await addRubricReferenceFiles([textFile('exact40000.txt', '甲'.repeat(40000))], opts2);
  assert.equal(opts2.referenceFiles[0].text.length, 40000);
  assert.ok(!opts2.referenceFiles[0].meta.includes('已截断'));

  await addRubricReferenceFiles([textFile('over40001.txt', '乙'.repeat(40001))], opts2);
  const f2 = opts2.referenceFiles[1];
  assert.equal(f2.text.startsWith('乙'.repeat(40000)), true);
  assert.ok(f2.text.length > 40000 && f2.text.includes('[注：参考文本过长，已自动截断]'));
  assert.equal(f2.binaryBytes, 0);
});

test('B06.1 single file 15 MiB and total binary 18 MiB boundaries enforced without mutating options on failure', async () => {
  const exact15 = textFile('exact15.txt', 'a'.repeat(15 * 1024 * 1024));
  assert.equal(exact15.size, MAX_REF_SINGLE_BYTES);
  const opts = { requirements: '', referenceFiles: [] };
  await addRubricReferenceFiles([exact15], opts);
  assert.equal(opts.referenceFiles.length, 1, 'exact 15 MiB allowed (text truncated later)');
  assert.equal(opts.referenceFiles[0].text.startsWith('a'.repeat(40000)), true);

  const over15 = textFile('over15.txt', 'b'.repeat(15 * 1024 * 1024 + 1));
  const rOver = await addRubricReferenceFiles([over15], opts);
  assert.equal(rOver.added, 0);
  assert.equal(opts.referenceFiles.length, 1);
  assert.ok(rOver.errors.some((e) => e.includes('15 MB')));

  const optsBin = { requirements: '', referenceFiles: [] };
  const sixMiB = 6 * 1024 * 1024;
  const rBin = await addRubricReferenceFiles([pdfFile('p1.pdf', sixMiB), pdfFile('p2.pdf', sixMiB), pdfFile('p3.pdf', sixMiB), pdfFile('p4.pdf', 1024)], optsBin);
  assert.equal(rBin.added, 3, 'three 6 MiB PDFs equal exactly 18 MiB and pass');
  assert.equal(optsBin.referenceFiles.length, 3);
  assert.ok(rBin.errors.some((e) => e.includes('18 MB')));

  // Invalid PDF header and .doc rejected by single-file prepare.
  await assert.rejects(prepareReferenceFile(new File(['not-pdf'], 'bad.pdf', { type: 'application/pdf' })), /格式无效或已损坏/);
  await assert.rejects(prepareReferenceFile(textFile('old.doc', 'x')), /暂不支持旧版 \.doc/);
});

test('B06.1 image resize to max 2048, closes bitmap, respects 15 MiB encoded image limit', async () => {
  const prevDoc = globalThis.document;
  const canvases = [];
  globalThis.document = {
    createElement: (tag) => {
      assert.equal(tag, 'canvas');
      const c = fakeCanvasReturning('data:image/jpeg;base64,AAAA');
      canvases.push(c);
      return c;
    },
  };
  try {
    const bmp = { width: 4000, height: 2000, closeCount: 0, close() { this.closeCount++; } };
    const f = new File(['raw'], 'shot.bmp', { type: 'image/bmp' });
    const prepared = await prepareImageReferenceFile(f, { createBitmap: async () => bmp });
    assert.ok(prepared.meta.includes('2048×1024'), `resized meta expected, got ${prepared.meta}`);
    assert.equal(prepared.mimeType, 'image/jpeg');
    assert.equal(bmp.closeCount, 1);
    assert.equal(prepared.binaryBytes, 3);
  } finally {
    globalThis.document = prevDoc;
  }

  // Huge encoded PNG (>15 MiB) from resize canvas must reject and close bitmap.
  const prevDoc2 = globalThis.document;
  globalThis.document = {
    createElement: () => fakeCanvasReturning('data:image/png;base64,' + 'A'.repeat(20_971_600)),
  };
  try {
    const bmp2 = { width: 3000, height: 3000, closeCount: 0, close() { this.closeCount++; } };
    await assert.rejects(
      prepareImageReferenceFile(new File(['x'], 'huge.png', { type: 'image/png' }), { createBitmap: async () => bmp2 }),
      /15 MB/,
    );
    assert.equal(bmp2.closeCount, 1, 'bitmap closed even when size check fails');
  } finally {
    globalThis.document = prevDoc2;
  }
});

test('B06.1 docx parse via injected postJson and template-capturable payload serialization', async () => {
  const calls = [];
  const fakePost = async (url, body) => {
    calls.push({ url, body });
    return {
      file: {
        name: '评分细则.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        text: '一、化学方程式',
        charCount: 9,
        images: [{ name: 'm1.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' }],
        imageCount: 1,
      },
    };
  };
  const f = new File(['fakezipbytes'], '评分细则.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const item = await prepareReferenceFile(f, { postJson: fakePost });
  assert.equal(item.kind, 'docx');
  assert.equal(calls[0].url, '/api/rubric/parse-reference');
  assert.equal(item.binaryBytes, 3);
  assert.ok(item.meta.includes('Word'));

  const opts = { requirements: '  按细则  ', referenceFiles: [item, { kind: 'pdf', name: '样卷.pdf', mimeType: 'application/pdf', dataUrl: 'data:application/pdf;base64,AAAA', previewUrl: 'x', binaryBytes: 3 }] };
  const payload = serializeRubricGenPayload(opts);
  assert.equal(payload.requirements, '按细则');
  assert.deepEqual(payload.referenceFiles[0], {
    name: '评分细则.docx',
    kind: 'docx',
    mimeType: item.mimeType,
    text: '一、化学方程式',
    images: [{ name: 'm1.png', mimeType: 'image/png', dataUrl: 'data:image/png;base64,AAAA' }],
  });
  assert.deepEqual(payload.referenceFiles[1], { name: '样卷.pdf', mimeType: 'application/pdf', dataUrl: 'data:application/pdf;base64,AAAA' });
  assert.equal(describeRubricGenExtras(opts), '结合生成要求与 2 份参考文件');
  assert.equal(describeRubricGenExtras({ requirements: '  ', referenceFiles: [] }), '');
});
