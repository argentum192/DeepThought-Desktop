import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopServer } from '../server.mjs';
import { DECISIONS_URL } from '../engine/adapters/models/gemini/config.js';
import { createDefaultConfig } from '../lib/store/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'daily-decisions-cases.json'), 'utf8'),
);

const TEST_KEY = 'SYNTHETIC_TEST_KEY_987654321_AIzaSecretDoNotLeak';
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${PNG_BASE64}`;
const JPEG_DATA_URL = `data:image/jpeg;base64,${PNG_BASE64}`;

function geminiText(payload, finishReason = 'STOP') {
  return Response.json({
    candidates: [
      {
        finishReason,
        content: { parts: [{ text: typeof payload === 'string' ? payload : JSON.stringify(payload) }] },
      },
    ],
  });
}

async function startServer(t, { providerPatch = {}, fetcher } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-daily-decide-test-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const def = createDefaultConfig();
  const config = {
    ...def,
    provider: {
      ...def.provider,
      active: 'google',
      googleApiKey: TEST_KEY,
      ...providerPatch,
    },
  };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config), 'utf8');
  const app = createDesktopServer({ dataDir, fetcher });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await app.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { base, dataDir, app };
}

async function postJson(base, pathname, body, method = 'POST') {
  const res = await fetch(base + pathname, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, text: JSON.stringify(json) };
}

function fixtureFetcher({ reviewPayload = fixture.reviewPayload, decisionResponse = fixture.decisionResponse, onCall } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    const u = String(url);
    const body = init?.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, init, body });
    if (onCall) {
      const custom = await onCall(u, init, body, calls);
      if (custom !== undefined) return custom;
    }
    assert.equal(u, DECISIONS_URL, 'fixture only expects native decisions URL unless overridden');
    return Response.json(structuredClone(decisionResponse));
  };
  return { calls, fetcher, reviewPayload };
}

test('D-STEP2 fixture fast & smart modes hit /api/daily/decide with exact call budgets, mapping and summary', async (t) => {
  for (const mode of ['fast', 'smart']) {
    let reviewCalls = 0;
    const decisionCalls = [];
    const fetcher = async (url, init) => {
      try {
      const u = String(url);
      const body = JSON.parse(init.body);
      assert.ok(!u.includes('evil'), 'no client-supplied URL ever used');
      if (u === DECISIONS_URL) {
        decisionCalls.push({ url: u, init, body });
        assert.equal(init.method, 'POST');
        assert.equal(init.headers['x-goog-api-key'], TEST_KEY);
        assert.ok(init.signal instanceof AbortSignal);
        assert.equal(body.model, 'gemini-decision-1');
        const imgs = body.input.filter((p) => p.type === 'image');
        assert.equal(imgs.length, 1);
        assert.equal(imgs[0].mime_type, 'image/png');
        assert.equal(imgs[0].data, PNG_BASE64);
        assert.equal(imgs[0].resolution, 'high');
        assert.deepEqual(Object.keys(body.questions).sort(), [
          'b001', 'b002', 'b003', 'b004', 'b005', 'b006', 'b007', 'layout',
        ]);
        return Response.json(structuredClone(fixture.decisionResponse));
      }
      if (u.includes(':generateContent')) {
        reviewCalls++;
        assert.match(u, /gemini-4-hydrogen:generateContent$/);
        assert.equal(init.headers['x-goog-api-key'], TEST_KEY);
        // Score-only schema for fixedPositions: true
        const itemProps = body.generationConfig.responseSchema.properties.blanks.items.properties;
        assert.equal('x' in itemProps, false);
        assert.equal('y' in itemProps, false);
        const sentRules = JSON.parse(body.contents[0].parts[0].text);
        assert.deepEqual(sentRules.map((r) => r.id), ['2(2)', '3', '4', '5']);
        // Original line with grid marker preserved in answer for rules, subset only sent to review
        assert.equal(sentRules.length, 4);
        assert.ok(!sentRules.some((r) => ['1(1)', '1(2)', '二-①'].includes(r.id)));
        // No fast decision conclusions or probabilities in review prompt text
        const promptText = body.contents[0].parts[0].text + '\n' + body.systemInstruction.parts[0].text;
        assert.ok(!promptText.includes('0.9799'));
        assert.ok(!promptText.includes('0.61'));
        assert.match(body.systemInstruction.parts[0].text, /原始题号|逐空独立/);
        assert.match(body.systemInstruction.parts[0].text, /分档/);
        assert.match(body.systemInstruction.parts[0].text, /-1/);
        // Same whole page image sent once in review
        const reviewImgs = body.contents[0].parts.filter((p) => p.inlineData);
        assert.equal(reviewImgs.length, 1);
        assert.equal(reviewImgs[0].inlineData.data, PNG_BASE64);
        return geminiText(structuredClone(fixture.reviewPayload));
      }
      throw new Error('Unexpected external URL: ' + u);
      } catch (e) {
        console.error('FAKE FETCHER ASSERTION FAILED:', e.message, 'actual=', e.actual, 'expected=', e.expected);
        throw e;
      }
    };

    const { base, dataDir } = await startServer(t, { fetcher });
    const res = await postJson(base, '/api/daily/decide', {
      image: JPEG_DATA_URL.replace('data:image/jpeg', 'data:image/png'), // send PNG image to match mime assertion
      side: fixture.request.side,
      rulesText: fixture.request.rulesText,
      mode,
      threshold: 0.98,
      conflictPolicy: 'human',
      // Client attempts to override model/key/url must be ignored:
      model: 'gemini-2.5-pro',
      apiKey: 'attacker-key',
      url: 'http://evil.invalid/v1/decisions',
    });
    assert.equal(res.status, 200, `${mode} failed: ${res.text}`);
    const exp = fixture.expected[mode];
    const ids = fixture.expected.ids;
    assert.deepEqual(res.json.blanks.map((b) => b.id), ids);
    assert.deepEqual(res.json.blanks.map((b) => b.score), exp.scores);
    assert.deepEqual(res.json.blanks.map((b) => b.audit.route), exp.routes);
    assert.deepEqual(res.json.blanks.map((b) => b.audit.reasonCode), exp.reasons);
    assert.deepEqual(res.json.blanks.map((b) => b.audit.reviewModel !== null), ids.map((id) => exp.reviewIds.includes(id)));

    assert.equal(decisionCalls.length, 1, mode + ' exactly 1 decision call');
    assert.equal(reviewCalls, mode === 'smart' ? 1 : 0, mode + ' review call count');
    assert.equal(res.json.summary.decisionCalls, 1);
    assert.equal(res.json.summary.reviewCalls, mode === 'smart' ? 1 : 0);
    assert.equal(res.json.summary.reviewRequested, exp.reviewIds.length);
    assert.equal(res.json.summary.layoutConfidence, 0.996);
    const s = res.json.summary;
    assert.equal(s.decisionAccepted + s.reviewAccepted + s.human, 7);
    assert.equal(s.decisionAccepted, 3);
    assert.equal(s.reviewAccepted, mode === 'smart' ? 2 : 0);
    assert.equal(s.human, mode === 'smart' ? 2 : 4);

    // Audit fields: candidateScore 0 preserved on 4, confidence exact, original answer preserved
    const b4 = res.json.blanks.find((b) => b.id === '4');
    assert.equal(b4.audit.candidateScore, 0);
    assert.equal(b4.audit.confidence, 0.61);
    assert.equal(b4.audit.reviewScore, mode === 'smart' ? 1 : null);
    const b5 = res.json.blanks.find((b) => b.id === '5');
    assert.equal(b5.audit.candidateScore, null);
    assert.equal(b5.audit.reviewScore, null);
    if (mode === 'smart') {
      assert.equal(b5.reason, '涂改无法辨认', 'review unknown keeps review reason');
      assert.equal(b4.transcription, 'C', 'conflict keeps review transcription');
    }
    const gridRow = res.json.blanks.find((b) => b.id === '二-①');
    assert.equal(gridRow.answer, '【分档=0,1.5,3】数值 25、单位 mL 各 1.5 分');
    assert.equal(gridRow.score, 1.5);
    assert.equal(gridRow.audit.choice, 's1');
    assert.ok(res.json.blanks.every((b) => b.x === null && b.y === null), 'positions are frontend-only');
    assert.ok(!res.text.includes(TEST_KEY));
    assert.ok(!res.text.includes('attacker-key'));

    // Backend stateless: only config.json in dataDir, no history / records / templates written
    assert.deepEqual(fs.readdirSync(dataDir), ['config.json']);
    const hist = await postJson(base, '/api/history', undefined, 'GET');
    assert.deepEqual(hist.json.history, []);
  }
});

test('D-STEP2 branching: all-pass smart makes 1 call; all-pending makes 1 merged review; layout gates 422; model IDs normalized', async (t) => {
  // 1) Model IDs both gemini-decision-1 and models/gemini-decision-2 normalized
  for (const [cfgModel, expectedModel] of [
    ['gemini-decision-2', 'gemini-decision-2'],
    ['models/gemini-decision-2', 'gemini-decision-2'],
  ]) {
    let decisionModelSeen = null;
    const fetcher = async (url, init) => {
      assert.equal(String(url), DECISIONS_URL);
      decisionModelSeen = JSON.parse(init.body).model;
      // Simple 1-blank all-pass response
      return Response.json({
        answers: {
          layout: { type: 'choice', choice: 'match', confidence: 0.995, probabilities: { match: 0.995, mismatch: 0.002, unknown: 0.003 } },
          b001: { type: 'choice', choice: 's1', confidence: 0.99, probabilities: { s0: 0.005, s1: 0.99, partial: 0.003, unknown: 0.002 } },
        },
      });
    };
    const { base } = await startServer(t, {
      fetcher,
      providerPatch: { googleModels: { decision: cfgModel, review: 'gemini-4-hydrogen', carbon: 'gemini-4-carbon' } },
    });
    const r = await postJson(base, '/api/daily/decide', {
      image: JPEG_DATA_URL, side: 'front', rulesText: 'Q1 | 2 | A', mode: 'smart', threshold: 0.98,
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(decisionModelSeen, expectedModel);
    assert.equal(r.json.summary.decisionCalls, 1);
    assert.equal(r.json.summary.reviewCalls, 0);
    assert.equal(r.json.summary.reviewRequested, 0);
    assert.equal(r.json.summary.reviewAccepted, 0);
    assert.equal(r.json.summary.decisionAccepted, 1);
    assert.equal(r.json.blanks[0].audit.reviewModel, null);
    assert.equal(r.json.blanks[0].audit.reviewScore, null);
    assert.match(r.json.blanks[0].reason, /未转录/);
  }

  // 2) Layout gate cases: mismatch, unknown, low-confidence match -> 422 and 1 decision call, 0 review calls
  for (const layoutAns of [
    { type: 'choice', choice: 'mismatch', confidence: 0.99, probabilities: { match: 0.005, mismatch: 0.99, unknown: 0.005 } },
    { type: 'choice', choice: 'unknown', confidence: 0.98, probabilities: { match: 0.01, mismatch: 0.01, unknown: 0.98 } },
    { type: 'choice', choice: 'match', confidence: 0.9799, probabilities: { match: 0.9799, mismatch: 0.01, unknown: 0.0101 } },
  ]) {
    let external = 0;
    const fetcher = async (url) => {
      external++;
      assert.equal(String(url), DECISIONS_URL, 'layout failure must stop before review');
      return Response.json({
        answers: {
          layout: layoutAns,
          b001: { type: 'choice', choice: 's0', confidence: 0.99, probabilities: { s0: 0.99, s1: 0.005, partial: 0.002, unknown: 0.003 } },
        },
      });
    };
    const { base, dataDir } = await startServer(t, { fetcher });
    const r = await postJson(base, '/api/daily/decide', {
      image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'smart', threshold: 0.98,
    });
    assert.equal(r.status, 422, r.text);
    assert.match(r.json.error, /核对.*(扫描|面次|顺序)|版面/);
    assert.match(r.json.error, /精细/);
    assert.ok(r.json.error.includes('0.9799') || layoutAns.confidence !== 0.9799, 'critical confidence keeps decimals');
    assert.equal(external, 1);
    assert.deepEqual(fs.readdirSync(dataDir), ['config.json']);
  }

  // 3) Exact threshold 0.98 layout match passes with >= raw compare
  {
    let external = 0;
    const fetcher = async (url) => {
      external++;
      return Response.json({
        answers: {
          layout: { type: 'choice', choice: 'match', confidence: 0.98, probabilities: { match: 0.98, mismatch: 0.01, unknown: 0.01 } },
          b001: { type: 'choice', choice: 's1', confidence: 0.98, probabilities: { s0: 0.01, s1: 0.98, partial: 0.005, unknown: 0.005 } },
        },
      });
    };
    const { base } = await startServer(t, { fetcher });
    const r = await postJson(base, '/api/daily/decide', {
      image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: 0.98,
    });
    assert.equal(r.status, 200);
    assert.equal(external, 1);
  }

  // 4) All-unknown smart page: merged into ONE review request, implicit decimals allowed, candidate 0 vs review 0 agrees
  {
    const calls = [];
    const rulesText = 'A | 3 | 【分档=0,1.5,3】分档题\nB | 2 | 无分档部分题';
    const fetcher = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      if (String(url) === DECISIONS_URL) {
        return Response.json({
          answers: {
            layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } },
            b001: { type: 'choice', choice: 'unknown', confidence: 0.96, probabilities: { s0: 0.01, s1: 0.01, s2: 0.01, unknown: 0.97 } },
            b002: { type: 'choice', choice: 'partial', confidence: 0.88, probabilities: { s0: 0.05, s1: 0.05, partial: 0.88, unknown: 0.02 } },
          },
        });
      }
      return geminiText({
        blanks: [
          { id: 'B', score: 1.25, transcription: '半', reason: '部分分小数允许' },
          { id: 'A', score: 1.5, transcription: '25', reason: '符合中间档' },
        ],
      });
    };
    const { base } = await startServer(t, { fetcher });
    const r = await postJson(base, '/api/daily/decide', {
      image: PNG_DATA_URL, side: 'back', rulesText, mode: 'smart', threshold: 0.98,
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(calls.length, 2, '1 decision + 1 review even for all-pending 2 blanks');
    const sentRules = JSON.parse(calls[1].body.contents[0].parts[0].text);
    assert.deepEqual(sentRules.map((x) => x.id), ['A', 'B'], 'review order is teacher order');
    assert.deepEqual(r.json.blanks.map((b) => b.score), [1.5, 1.25]);
    assert.deepEqual(r.json.blanks.map((b) => b.audit.reasonCode), ['reviewed', 'reviewed']);

    // Off-grid review score (2 on grid [0,1.5,3]) -> human/off_grid, reviewScore 2 retained
    const fetcher2 = async (url) => String(url) === DECISIONS_URL
      ? Response.json({
          answers: {
            layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } },
            b001: { type: 'choice', choice: 'unknown', confidence: 0.9, probabilities: { s0: 0.03, s1: 0.03, s2: 0.03, unknown: 0.91 } },
          },
        })
      : geminiText({ blanks: [{ id: 'A', score: 2, transcription: '略', reason: '给了档外分' }] });
    const s2 = await startServer(t, { fetcher: fetcher2 });
    const r2 = await postJson(s2.base, '/api/daily/decide', {
      image: PNG_DATA_URL, side: 'front', rulesText: 'A | 3 | 【分档=0,1.5,3】分档题', mode: 'smart', threshold: 0.98,
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.blanks[0].score, null);
    assert.equal(r2.json.blanks[0].audit.route, 'human');
    assert.equal(r2.json.blanks[0].audit.reasonCode, 'off_grid');
    assert.equal(r2.json.blanks[0].audit.reviewScore, 2);

    // Candidate 0 and review 0 -> reviewed 0; candidate 1 and review 0 -> conflict
    const fetcher3 = async (url) => String(url) === DECISIONS_URL
      ? Response.json({
          answers: {
            layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } },
            b001: { type: 'choice', choice: 's0', confidence: 0.7, probabilities: { s0: 0.7, s1: 0.1, partial: 0.1, unknown: 0.1 } },
            b002: { type: 'choice', choice: 's1', confidence: 0.7, probabilities: { s0: 0.1, s1: 0.7, partial: 0.1, unknown: 0.1 } },
          },
        })
      : geminiText({
          blanks: [
            { id: 'X', score: 0, transcription: '', reason: '空' },
            { id: 'Y', score: 0, transcription: '错', reason: '写成别的' },
          ],
        });
    const s3 = await startServer(t, { fetcher: fetcher3 });
    const r3 = await postJson(s3.base, '/api/daily/decide', {
      image: PNG_DATA_URL, side: 'front', rulesText: 'X | 1 | A\nY | 1 | B', mode: 'smart', threshold: 0.98,
    });
    assert.equal(r3.status, 200);
    assert.deepEqual(r3.json.blanks.map((b) => [b.score, b.audit.reasonCode, b.audit.candidateScore, b.audit.reviewScore]), [
      [0, 'reviewed', 0, 0],
      [0, 'review_override', 1, 0],
    ]);
  }
});

test('D-STEP2 parameter 400 and config 409 gates never touch upstream; fast ignores Decisions review slot', async (t) => {
  let calls = 0;
  const countingFetcher = async () => {
    calls++;
    throw new Error('must not be called');
  };
  const { base } = await startServer(t, { fetcher: countingFetcher });

  const badBodies = [
    null,
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'detail', threshold: 0.98 },
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'turbo', threshold: 0.98 },
    { image: PNG_DATA_URL, side: 'side', rulesText: '1 | 2 | A', mode: 'fast', threshold: 0.98 },
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: 0.49 },
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: 0.991 },
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: '0.98' },
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: null },
    { image: 'data:image/gif;base64,AAAA', side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: 0.98 },
    { image: 'not-an-image', side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: 0.98 },
    { image: PNG_DATA_URL, side: 'front', rulesText: '', mode: 'fast', threshold: 0.98 },
    {
      image: PNG_DATA_URL,
      side: 'front',
      rulesText: Array.from({ length: 151 }, (_, i) => `${i + 1} | 1 | A`).join('\n'),
      mode: 'fast',
      threshold: 0.98,
    },
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 3 | 【分档=0,1】坏分档', mode: 'smart', threshold: 0.98 },
    { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A\n1 | 2 | B', mode: 'fast', threshold: 0.98 },
  ];
  for (const b of badBodies) {
    const r = await postJson(base, '/api/daily/decide', b);
    assert.equal(r.status, 400, `expected 400 for ${JSON.stringify(b)?.slice(0, 80)} got ${r.status}: ${r.text}`);
  }
  assert.equal(calls, 0, '400 requests never invoke upstream');

  const validBody = { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'smart', threshold: 0.98 };
  const conflictConfigs = [
    { active: 'https://my-openai.test/v1', customProfiles: [{ base: 'https://my-openai.test/v1', name: 'c', models: { decision: 'd', review: 'r', carbon: 'k' } }], customKeys: { 'https://my-openai.test/v1': 'ck' } },
    { active: 'google', googleApiKey: '   ' },
    { active: 'google', googleApiKey: TEST_KEY, googleModels: { decision: 'gemini-4-hydrogen', review: 'gemini-4-hydrogen', carbon: 'gemini-4-carbon' } },
    { active: 'google', googleApiKey: TEST_KEY, googleModels: { decision: 'gemini-decision-1', review: 'gemini-decision-2', carbon: 'gemini-4-carbon' } },
  ];
  for (const pc of conflictConfigs) {
    const s = await startServer(t, { fetcher: countingFetcher, providerPatch: pc });
    const before = calls;
    const r = await postJson(s.base, '/api/daily/decide', validBody);
    assert.equal(r.status, 409, `expected 409 got ${r.status}: ${r.text}`);
    assert.equal(calls, before, '409 config gate makes zero upstream calls');
  }

  // fast mode with review slot = Decisions model still works without review eligibility
  let fastExternal = 0;
  const fastOk = await startServer(t, {
    providerPatch: { googleModels: { decision: 'gemini-decision-1', review: 'gemini-decision-2', carbon: 'gemini-4-carbon' } },
    fetcher: async (url) => {
      fastExternal++;
      assert.equal(String(url), DECISIONS_URL);
      return Response.json({
        answers: {
          layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } },
          b001: { type: 'choice', choice: 's1', confidence: 0.99, probabilities: { s0: 0.005, s1: 0.99, partial: 0.003, unknown: 0.002 } },
        },
      });
    },
  });
  const rf = await postJson(fastOk.base, '/api/daily/decide', { ...validBody, mode: 'fast' });
  assert.equal(rf.status, 200, rf.text);
  assert.equal(fastExternal, 1);

  // Custom provider still works on legacy /api/daily/grade (untouched fine-grained behavior)
  const customBase = 'https://custom-legacy.test/v1';
  const customCalls = [];
  const customServer = await startServer(t, {
    providerPatch: {
      active: customBase,
      googleApiKey: '',
      customProfiles: [{ base: customBase, name: '自定义', models: { decision: 'd', review: 'vis-r', carbon: 'k' } }],
      customKeys: { [customBase]: 'custom-key-123' },
    },
    fetcher: async (url, init) => {
      customCalls.push(String(url));
      assert.equal(String(url), customBase + '/chat/completions');
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ blanks: [{ id: '1', score: 2, transcription: 'A', reason: '对' }] }) } }],
      });
    },
  });
  const legacyCustom = await postJson(customServer.base, '/api/daily/grade', {
    image: PNG_DATA_URL, rulesText: '1 | 2 | A', fixedPositions: true,
  });
  assert.equal(legacyCustom.status, 200, legacyCustom.text);
  assert.equal(customCalls.length, 1);
  const newOnCustom = await postJson(customServer.base, '/api/daily/decide', { ...validBody, mode: 'fast' });
  assert.equal(newOnCustom.status, 409);
  assert.equal(customCalls.length, 1, 'new endpoint never calls custom provider');
});

test('D-STEP2 upstream/protocol errors map to 502/504, never retry, never leak key or upstream text', async (t) => {
  const goodOneDecision = (choice = 's1', conf = 0.99, probs = { s0: 0.005, s1: 0.99, partial: 0.003, unknown: 0.002 }) =>
    Response.json({
      answers: {
        layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } },
        b001: { type: 'choice', choice, confidence: conf, probabilities: probs },
      },
    });

  // Decision HTTP 429 with upstream body containing key and student text
  {
    let n = 0;
    const { base, dataDir } = await startServer(t, {
      fetcher: async () => {
        n++;
        return Response.json({ error: { message: `quota for key ${TEST_KEY}; student answer secret-xyz` } }, { status: 429 });
      },
    });
    const r = await postJson(base, '/api/daily/decide', { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'smart', threshold: 0.98 });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /快判/);
    assert.match(r.json.error, /429/);
    assert.match(r.json.error, /本页未保存/);
    assert.ok(!r.text.includes(TEST_KEY));
    assert.ok(!r.text.includes('secret-xyz'));
    assert.ok(!r.text.includes('quota for key'));
    assert.equal(n, 1, 'no hidden retry on 429');
    assert.deepEqual(fs.readdirSync(dataDir), ['config.json']);
  }

  // Timeout -> 504
  {
    let n = 0;
    const { base } = await startServer(t, {
      fetcher: async () => {
        n++;
        throw Object.assign(new Error(`deadline exceeded ${TEST_KEY}`), { name: 'TimeoutError' });
      },
    });
    const r = await postJson(base, '/api/daily/decide', { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'fast', threshold: 0.98 });
    assert.equal(r.status, 504, r.text);
    assert.match(r.json.error, /快判.*超时/);
    assert.ok(!r.text.includes(TEST_KEY));
    assert.equal(n, 1);
  }

  // Decision protocol errors: non-JSON body, bad probability, missing key -> 502 single call
  for (const factory of [
    () => new Response('<html>bad gateway key=' + TEST_KEY + '</html>', { status: 200 }),
    () => Response.json({ answers: { layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } } } }),
    () => Response.json({ answers: { layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } }, b001: { type: 'choice', choice: 's1', confidence: 0.5, probabilities: { s0: 0.005, s1: 0.99, partial: 0.003, unknown: 0.002 } } } }),
  ]) {
    let n = 0;
    const { base } = await startServer(t, { fetcher: async () => { n++; return factory(); } });
    const r = await postJson(base, '/api/daily/decide', { image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'smart', threshold: 0.98 });
    assert.equal(r.status, 502, r.text);
    assert.ok(!r.text.includes(TEST_KEY));
    assert.equal(n, 1);
  }

  // Review protocol failures: duplicate id, -2, over max, string score, bad transcription, non-JSON, non-STOP -> all 502, exactly 2 external calls
  const baseReviewCases = [
    { payload: { blanks: [{ id: 'a', score: 1, transcription: '', reason: '' }, { id: 'a', score: 1, transcription: '', reason: '' }] } },
    { payload: { blanks: [{ id: 'a', score: 1, transcription: '', reason: '' }, { id: 'b', score: -2, transcription: '', reason: '' }] } },
    { payload: { blanks: [{ id: 'a', score: 5, transcription: '', reason: '' }, { id: 'b', score: 1, transcription: '', reason: '' }] } },
    { payload: { blanks: [{ id: 'a', score: '1', transcription: '', reason: '' }, { id: 'b', score: 1, transcription: '', reason: '' }] } },
    { payload: { blanks: [{ id: 'a', score: 1, transcription: null, reason: '' }, { id: 'b', score: 1, transcription: '', reason: '' }] } },
    { payload: { blanks: [{ id: 'a', score: 1, transcription: '', reason: '' }] } },
    { payload: { blanks: [{ id: 'a', score: 1, transcription: '', reason: '' }, { id: 'b', score: 1, transcription: '', reason: '' }, { id: 'z', score: 1, transcription: '', reason: '' }] } },
    { raw: '```json\nnot json' },
    { finish: 'MAX_TOKENS', payload: { blanks: [{ id: 'a', score: 1, transcription: '', reason: '' }, { id: 'b', score: 1, transcription: '', reason: '' }] } },
    { httpStatus: 429 },
  ];
  for (const c of baseReviewCases) {
    const calls = [];
    const { base, dataDir } = await startServer(t, {
      fetcher: async (url) => {
        calls.push(String(url));
        if (String(url) === DECISIONS_URL) {
          return Response.json({
            answers: {
              layout: { type: 'choice', choice: 'match', confidence: 0.99, probabilities: { match: 0.99, mismatch: 0.005, unknown: 0.005 } },
              b001: { type: 'choice', choice: 'unknown', confidence: 0.99, probabilities: { s0: 0.003, s1: 0.003, partial: 0.004, unknown: 0.99 } },
              b002: { type: 'choice', choice: 'unknown', confidence: 0.99, probabilities: { s0: 0.003, s1: 0.003, partial: 0.004, unknown: 0.99 } },
            },
          });
        }
        if (c.httpStatus) {
          return Response.json({ error: { message: 'rate limit key=' + TEST_KEY + ' student=机密' } }, { status: c.httpStatus });
        }
        return geminiText(c.raw !== undefined ? c.raw : c.payload, c.finish || 'STOP');
      },
    });
    const r = await postJson(base, '/api/daily/decide', {
      image: PNG_DATA_URL, side: 'front', rulesText: 'a | 2 | A\nb | 2 | B', mode: 'smart', threshold: 0.98,
    });
    assert.equal(r.status, 502, `case ${JSON.stringify(c)} expected 502 got ${r.status}: ${r.text}`);
    assert.ok(!r.text.includes(TEST_KEY), 'no key leak');
    assert.ok(!r.text.includes('student=机密'), 'no raw upstream message leak');
    assert.equal(calls.length, 2, '1 decision + 1 failed review, no retry/escalation');
    assert.deepEqual(fs.readdirSync(dataDir), ['config.json']);
  }
});

test('D-STEP2 client disconnect aborts in-flight upstream signal and skips review', async (t) => {
  let sawSignal = null;
  let fetcherStarted = false;
  let reviewTouched = 0;
  const fetcher = (url, init) => {
    if (String(url) === DECISIONS_URL) {
      sawSignal = init.signal;
      return new Promise((resolve, reject) => {
        fetcherStarted = true;
        const onAbort = () => reject(init.signal.reason || new DOMException('aborted', 'AbortError'));
        if (init.signal.aborted) onAbort();
        else init.signal.addEventListener('abort', onAbort, { once: true });
      });
    }
    reviewTouched++;
    return goodFastFallback();
  };
  function goodFastFallback() {
    return Response.json({});
  }

  const { base } = await startServer(t, { fetcher });
  const url = new URL(base);
  await new Promise((resolve) => {
    const req = http.request(
      { hostname: url.hostname, port: Number(url.port), path: '/api/daily/decide', method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        res.on('data', () => {});
        res.on('error', () => {});
      },
    );
    req.on('error', () => resolve());
    req.write(JSON.stringify({ image: PNG_DATA_URL, side: 'front', rulesText: '1 | 2 | A', mode: 'smart', threshold: 0.98 }));
    req.end();
    (async () => {
      for (let i = 0; i < 100 && !fetcherStarted; i++) await new Promise((r) => setTimeout(r, 20));
      req.destroy();
      setTimeout(resolve, 200);
    })();
  });
  assert.ok(sawSignal, 'upstream received an AbortSignal');
  assert.equal(sawSignal.aborted, true, 'upstream signal aborted on client disconnect');
  assert.equal(reviewTouched, 0, 'no review started after disconnect');
});

test('D-STEP2 legacy /api/daily/prepare and /api/daily/grade contracts & old error codes unchanged', async (t) => {
  const calls = [];
  const { base } = await startServer(t, {
    fetcher: async (url, init) => {
      calls.push(String(url));
      const body = JSON.parse(init.body);
      const props = body.generationConfig.responseSchema.properties;
      if (props.front) {
        return geminiText({ front: '1 | 2 | A', back: '2 | 2 | B' });
      }
      const rules = JSON.parse(body.contents[0].parts[0].text);
      return geminiText({
        blanks: rules.map((r) => ({ id: r.id, score: r.max, transcription: r.answer, reason: '一致', x: 300, y: 400 })),
      });
    },
  });
  const g = await postJson(base, '/api/daily/grade', { image: PNG_DATA_URL, rulesText: '1 | 2 | A' });
  assert.equal(g.status, 200);
  assert.deepEqual(Object.keys(g.json), ['blanks']);
  assert.equal('audit' in g.json.blanks[0], false);
  assert.equal(g.json.blanks[0].x, 0.3);
  assert.equal(calls.length, 1);

  const bad = await postJson(base, '/api/daily/grade', { image: PNG_DATA_URL, rulesText: '坏行' });
  assert.equal(bad.status, 500, 'old grade keeps legacy 500 error status');
  assert.equal(calls.length, 1, 'bad legacy rules fail before model call');

  const p = await postJson(base, '/api/daily/prepare', {
    front: PNG_DATA_URL,
    back: PNG_DATA_URL,
    reference: { name: 'k.pdf', dataUrl: 'data:application/pdf;base64,JVBERi0=' },
  });
  assert.equal(p.status, 200);
  assert.equal(calls.length, 2);
});

test('精细判分发现坏分档先报行号，旧协议兼容时仍严格检查其他空', async (t) => {
  let calls = 0;
  const { base } = await startServer(t, {
    fetcher: async () => {
      calls++;
      return geminiText({
        layout: 'match',
        blanks: ['Q1', 'Q2', 'Q3'].map((id) => ({ id, score: 1, reason: 'test', transcription: 'A', x: 0, y: 0 })),
      });
    },
  });
  const payload = {
    image: PNG_DATA_URL,
    rulesText: 'Q1 | 2 | 【分档=0,2】A\nQ2 | 2 | 【分档=0，2】B\nQ3 | 2 | 【分档=0,2】C',
  };
  const rejected = await postJson(base, '/api/daily/grade', { ...payload, selectedMode: 'detail' });
  assert.equal(rejected.status, 400);
  assert.match(rejected.json.error, /第 2 行分档格式有误/);
  assert.equal(calls, 0);
  const stale = await postJson(base, '/api/daily/prepare', { expectedConfigVersion: 'previous' });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.code, 'CONFIG_CHANGED');
  assert.equal(calls, 0);
  const legacy = await postJson(base, '/api/daily/grade', payload);
  assert.equal(legacy.status, 200);
  assert.equal(calls, 1);
  assert.deepEqual(legacy.json.blanks.map((b) => b.score), [null, 1, null]);
  assert.equal(legacy.json.blanks[0].offGrid, true);
});

test('D-STEP2 request body over 45 MiB returns 413 on decide', async (t) => {
  const { base } = await startServer(t, { fetcher: async () => { throw new Error('no upstream'); } });
  const u = new URL(base);
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: u.hostname, port: Number(u.port), path: '/api/daily/decide', method: 'POST', headers: { 'Content-Type': 'application/json' } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    const chunk = Buffer.alloc(1024 * 1024, 65);
    const total = 45 * 1024 * 1024 + 4096;
    let sent = 0;
    function pump() {
      while (sent < total) {
        const n = Math.min(chunk.length, total - sent);
        const part = n === chunk.length ? chunk : chunk.subarray(0, n);
        sent += n;
        if (!req.write(part)) {
          req.once('drain', pump);
          return;
        }
      }
      req.end();
    }
    pump();
  });
  assert.equal(status, 413);
});
