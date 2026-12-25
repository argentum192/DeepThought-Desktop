import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { deflateRawSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { generateQuestionRubric, parseGeneratedRubric } from '../lib/rubric-generator.mjs';
import {
  extractDocxContent,
  extractWordXmlText,
  normalizeReferenceFiles,
  parseReferenceFile,
} from '../lib/reference-files.mjs';
import { createDesktopServer } from '../server.mjs';

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const samplePdfDataUrl = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF').toString('base64')}`;

/** Build a real valid minimal ZIP archive (method 8 deflate) in memory for testing .docx extraction. */
function buildTestZip(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const compBuf = deflateRawSync(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

function buildSampleDocxDataUrl() {
  const docXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    '<w:body>',
    '<w:p><w:r><w:t>18(4) 官方参考答案：</w:t></w:r>',
    '<w:r><w:t>SO</w:t></w:r>',
    '<w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>4</w:t></w:r>',
    '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2-</w:t></w:r>',
    '<w:r><w:t> 与 Ba</w:t></w:r>',
    '<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>2+</w:t></w:r>',
    '<w:r><w:t> 反应生成沉淀 &amp; 配平得分</w:t></w:r></w:p>',
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>得分点</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>分值</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    '</w:body></w:document>',
  ].join('');
  // Pad embedded PNG past the 512-byte icon filter
  const embeddedImg = Buffer.concat([
    Buffer.from(png.split(',')[1], 'base64'),
    Buffer.alloc(600, 0),
  ]);
  const zipBuf = buildTestZip([
    { name: 'word/document.xml', data: docXml },
    { name: 'word/media/image1.png', data: embeddedImg },
  ]);
  return `data:application/vnd.openxmlformats-officedocument.wordprocessingml.document;base64,${zipBuf.toString('base64')}`;
}

test('parseGeneratedRubric cleans JSON fences, normalizes points and fallback maxScore', () => {
  const raw =
    '```json\n' +
    JSON.stringify({
      title: '氯气与氢氧化钠反应',
      inferredMaxScore: 3,
      standardAnswer: 'Cl2 + 2NaOH = NaCl + NaClO + H2O',
      rubric: '满分3分。方程式化学式正确1分，配平1分，双线桥1分。白卷0分。',
      scoringPoints: [
        { label: '化学式', instruction: '反应物与生成物化学式是否正确？' },
        { label: '配平', instruction: '配平系数是否正确？' },
        { label: '双线桥', instruction: '双线桥箭头与得失电子是否正确？' },
      ],
    }) +
    '\n```';

  const parsed = parseGeneratedRubric(raw, 2);
  assert.equal(parsed.title, '氯气与氢氧化钠反应');
  assert.equal(parsed.inferredMaxScore, 3);
  assert.equal(parsed.scoringPoints.length, 3);
  assert.equal(parsed.scoringPoints[2].label, '双线桥');
  assert.ok(parsed.rubric.includes('满分3分'));
});

test('generateQuestionRubric explicitly calls the Stage-2 review model and sends full-paper context + crop', async () => {
  const calls = [];
  const res = await generateQuestionRubric({
    question: '18(4)',
    maxScore: 3,
    scoreStep: 1,
    cropImage: png,
    fullPaperImage: png,
    providerConfig: {
      active: 'google',
      googleApiKey: 'mock-key',
      googleModels: {
        decision: 'gemini-decision-1',
        review: 'gemini-4-hydrogen',
        carbon: 'gemini-4-neon',
      },
    },
    fetcher: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: '双线桥方程式',
                      inferredMaxScore: 3,
                      standardAnswer: 'Cl2 + 2NaOH = NaCl + NaClO + H2O',
                      rubric: '标准答案：Cl2 + 2NaOH = NaCl + NaClO + H2O，方程式2分，双线桥1分。',
                      scoringPoints: [{ label: '方程式', instruction: '化学式与配平是否正确？' }],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  });

  assert.equal(calls.length, 1);
  // Must hit Stage-2 review model (gemini-4-hydrogen), NOT decision or carbon (gemini-4-neon)
  assert.ok(calls[0].url.includes('/models/gemini-4-hydrogen:generateContent'));
  const imageParts = calls[0].body.contents[0].parts.filter((p) => p.inlineData);
  assert.equal(imageParts.length, 2);
  assert.equal(res.modelId, 'gemini-4-hydrogen');
  assert.equal(res.title, '双线桥方程式');
  assert.equal(res.scoringPoints[0].label, '方程式');
});

test('POST /api/rubric/generate works end-to-end with custom provider Stage-2 review model', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rubric-api-test-'));
  let seenModel = '';
  const mockFetcher = async (url, opts) => {
    const body = JSON.parse(opts.body);
    seenModel = body.model;
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: '牛顿第二定律计算',
                inferredMaxScore: 4,
                standardAnswer: 'a = F / m = 2 m/s^2',
                rubric: '写出 F=ma 得 2 分，代入数据求出 2 m/s^2 得 2 分。',
                scoringPoints: [
                  { label: '公式', instruction: '是否写出 F=ma？' },
                  { label: '结果', instruction: '数值与单位是否为 2 m/s^2？' },
                ],
              }),
            },
          },
        ],
      }),
    };
  };

  const app = createDesktopServer({
    dataDir,
    fetcher: mockFetcher,
    cameraBridge: { shutdown: async () => {} },
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: {
          upsertCustomProfile: {
            name: 'Custom',
            base: 'https://api.example.test/v1',
            models: { decision: 'fast-m', review: 'stage2-review-m', carbon: 'final-m' },
          },
          customApiKey: 'k-123',
          activateCustom: true,
        },
      }),
    });

    const res = await fetch(`${base}/api/rubric/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: '21',
        maxScore: 4,
        scoreStep: 1,
        cropImage: png,
      }),
    });
    const data = await res.json();
    assert.equal(res.status, 200);
    assert.equal(data.ok, true);
    assert.equal(seenModel, 'stage2-review-m');
    assert.equal(data.modelId, 'stage2-review-m');
    assert.equal(data.scoringPoints.length, 2);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('reference-files extracts docx text, chemical sub/superscripts, tables, and embedded images', () => {
  const xmlText = extractWordXmlText(
    '<w:p><w:r><w:t>Cl</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="subscript"/></w:rPr><w:t>2</w:t></w:r><w:r><w:t> + 2OH</w:t></w:r><w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>-</w:t></w:r></w:p>',
  );
  assert.equal(xmlText, 'Cl_{2} + 2OH^{-}');

  const docxDataUrl = buildSampleDocxDataUrl();
  const parsed = parseReferenceFile({
    name: '期中参考答案.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    dataUrl: docxDataUrl,
  });
  assert.equal(parsed.kind, 'docx');
  assert.ok(parsed.text.includes('SO_{4}^{2-}'));
  assert.ok(parsed.text.includes('Ba^{2+}'));
  assert.ok(parsed.text.includes('& 配平得分'));
  assert.ok(parsed.text.includes('得分点\t分值'));
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.images[0].mimeType, 'image/png');

  assert.throws(
    () =>
      parseReferenceFile({ name: 'legacy.doc', dataUrl: 'data:application/msword;base64,AA==' }),
    /旧版 \.doc/,
  );
  assert.throws(
    () => parseReferenceFile({ name: 'bad.pdf', dataUrl: 'data:application/pdf;base64,bm90cGRm' }),
    /文件头无效/,
  );
  assert.throws(() => extractDocxContent(Buffer.from('not-a-zip'), 'broken.docx'), /格式无效/);
  assert.equal(normalizeReferenceFiles([]).length, 0);
});

test('generateQuestionRubric forwards requirements and multimodal referenceFiles to Google Stage-2 review model', async () => {
  const calls = [];
  const res = await generateQuestionRubric({
    question: '18(4)',
    maxScore: 3,
    scoreStep: 1,
    cropImage: png,
    fullPaperImage: png,
    requirements: '严格按参考文件标准答案，方程式未配平扣1分，沉淀符号不作要求。',
    referenceFiles: [
      { name: '官方答案图.png', mimeType: 'image/png', dataUrl: png },
      { name: '答案详解.pdf', mimeType: 'application/pdf', dataUrl: samplePdfDataUrl },
      { name: '评分补充.md', mimeType: 'text/markdown', text: '18(4) 等号与箭头均给分。' },
      {
        name: '期中参考答案.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        dataUrl: buildSampleDocxDataUrl(),
      },
    ],
    providerConfig: {
      active: 'google',
      googleApiKey: 'mock-key',
      googleModels: {
        decision: 'gemini-decision-1',
        review: 'gemini-4-hydrogen',
        carbon: 'gemini-4-neon',
      },
    },
    fetcher: async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: '硫酸钡离子反应',
                      inferredMaxScore: 3,
                      standardAnswer: 'Ba2+ + SO4^2- = BaSO4↓',
                      rubric: '按参考文件给分，未配平扣1分，沉淀符号不作要求。',
                      scoringPoints: [
                        { label: '离子方程式', instruction: '离子符号与配平是否正确？' },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(res.referenceFileCount, 4);
  const parts = calls[0].body.contents[0].parts;
  const allText = parts
    .filter((p) => typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n');
  assert.ok(allText.includes('严格按参考文件标准答案，方程式未配平扣1分'));
  assert.ok(allText.includes('18(4) 等号与箭头均给分'));
  assert.ok(allText.includes('SO_{4}^{2-}'));

  const inlineParts = parts.filter((p) => p.inlineData);
  // fullPaperImage + cropImage + 官方答案图.png + 答案详解.pdf + docx embedded image1.png = 5
  assert.equal(inlineParts.length, 5);
  assert.ok(inlineParts.some((p) => p.inlineData.mimeType === 'application/pdf'));
});

test('HTTP endpoints parse .docx reference, forward requirements & files to custom provider, and serve empty-default UI', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'rubric-ref-api-test-'));
  let seenUserContent = null;
  const mockFetcher = async (url, opts) => {
    const body = JSON.parse(opts.body);
    seenUserContent = body.messages[1].content;
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: '离子反应细则',
                inferredMaxScore: 3,
                standardAnswer: 'Ba2+ + SO4^2- = BaSO4↓',
                rubric: '严格按参考文档给分。',
                scoringPoints: [{ label: '方程式', instruction: '是否正确写出离子方程式？' }],
              }),
            },
          },
        ],
      }),
    };
  };

  const app = createDesktopServer({
    dataDir,
    fetcher: mockFetcher,
    cameraBridge: { shutdown: async () => {} },
  });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. UI serves requirements textarea empty by default + file upload controls
    const html = await (await fetch(`${base}/`)).text();
    assert.ok(html.includes('id="rubricReqInput"'));
    assert.ok(/<textarea[^>]*id="rubricReqInput"[^>]*><\/textarea>/.test(html));
    assert.ok(html.includes('id="rubricRefFileInput"'));
    assert.ok(html.includes('id="btnUploadRefFiles"'));

    // 2. Parse .docx endpoint returns extracted text + embedded image
    const parseRes = await fetch(`${base}/api/rubric/parse-reference`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '参考答案.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        dataUrl: buildSampleDocxDataUrl(),
      }),
    });
    assert.equal(parseRes.status, 200);
    const parsedData = await parseRes.json();
    assert.equal(parsedData.ok, true);
    assert.equal(parsedData.file.kind, 'docx');
    assert.ok(parsedData.file.text.includes('SO_{4}^{2-}'));
    assert.equal(parsedData.file.imageCount, 1);

    // 3. Invalid reference file returns HTTP 400
    const badRes = await fetch(`${base}/api/rubric/parse-reference`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'old.doc', dataUrl: 'data:application/msword;base64,AA==' }),
    });
    assert.equal(badRes.status, 400);

    // 4. Configure custom provider and generate with requirements + parsed docx + PDF
    await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: {
          upsertCustomProfile: {
            name: 'Custom',
            base: 'https://api.example.test/v1',
            models: { decision: 'fast-m', review: 'stage2-review-m', carbon: 'final-m' },
          },
          customApiKey: 'k-123',
          activateCustom: true,
        },
      }),
    });

    const genRes = await fetch(`${base}/api/rubric/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        question: '18(4)',
        maxScore: 3,
        scoreStep: 1,
        cropImage: png,
        requirements: '必须写出电子转移总数',
        referenceFiles: [
          {
            name: parsedData.file.name,
            kind: 'docx',
            mimeType: parsedData.file.mimeType,
            text: parsedData.file.text,
            images: parsedData.file.images,
          },
          { name: '官方详解.pdf', mimeType: 'application/pdf', dataUrl: samplePdfDataUrl },
        ],
      }),
    });
    assert.equal(genRes.status, 200);
    const genData = await genRes.json();
    assert.equal(genData.ok, true);
    assert.equal(genData.referenceFileCount, 2);

    const textJoined = seenUserContent
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    assert.ok(textJoined.includes('必须写出电子转移总数'));
    assert.ok(textJoined.includes('SO_{4}^{2-}'));
    assert.ok(
      seenUserContent.some((c) => c.type === 'file' && c.file?.filename === '官方详解.pdf'),
    );
    // cropImage + docx embedded image
    assert.equal(seenUserContent.filter((c) => c.type === 'image_url').length, 2);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
