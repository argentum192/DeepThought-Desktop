import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DECISION_PREFS,
  DEFAULT_DECISION_THRESHOLD,
  LAYOUT_QUESTION_KEY,
  isValidDecisionThreshold,
  validateDecisionThreshold,
  normalizeDecisionPrefs,
  parseDecisionRules,
  createDecisionQuestionPlan,
} from '../public/daily/decision-rules.js';
import {
  parseDailyImageDataUrl,
  buildDailyDecisionsRequest,
  validateDailyDecisionsResponse,
} from '../lib/daily-decisions.mjs';
import {
  routeDecisionBlanks,
  mergeReviewDecision,
} from '../lib/daily-decision-grade.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'docs', 'daily-decisions-cases.json'),
    'utf8',
  ),
);

const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const JPEG_DATA_URL = 'data:image/jpeg;base64,' + Buffer.from('synthetic-jpeg-bytes').toString('base64');

test('D-STEP1 sample rules preserve id/max/answer/extra pipes, parse explicit and implicit scales', () => {
  const rulesText =
    '1(1) | 2 | 酸性\n' +
    '二-① | 3 | 【分档=0,1.5,3】数值 25、单位 mL 各 1.5 分\n' +
    '3 | 2 | 关键词A | 关键词B（含 | 竖线）';
  const rules = parseDecisionRules(rulesText);
  assert.equal(rules.length, 3);
  assert.deepEqual(
    rules.map((r) => [r.id, r.max, r.answer]),
    [
      ['1(1)', 2, '酸性'],
      ['二-①', 3, '【分档=0,1.5,3】数值 25、单位 mL 各 1.5 分'],
      ['3', 2, '关键词A | 关键词B（含 | 竖线）'],
    ],
  );
  assert.equal(rules[0].scale, null);
  assert.deepEqual(rules[1].scale, [0, 1.5, 3]);
  assert.equal(rules[1].criteriaText, '数值 25、单位 mL 各 1.5 分');
  assert.equal(rules[1].line, '二-① | 3 | 【分档=0,1.5,3】数值 25、单位 mL 各 1.5 分');
  assert.equal(rules[2].line, '3 | 2 | 关键词A | 关键词B（含 | 竖线）');
});

test('D-STEP1 explicit grid syntax rejects bad formats, bounds, scientific notation and missing body per row', () => {
  const badLines = [
    '1 | 3 | 【分档=0,1.5】差末项 3',
    '1 | 3 | 【分档=0,0,3】重复',
    '1 | 3 | 【分档=0,2,1.5】乱序',
    '1 | 3 | 【分档=0,,3】空项',
    '1 | 3 | 【分档=0,3,】尾空项',
    '1 | 3 | 【分档=1,3】首项非0',
    '1 | 3 | 【分档=0,1e0,3】科学计数',
    '1 | 3 | 【分档=0,Infinity,3】非有限',
    '1 | 3 | 【分档=0,-1,3】负数',
    '1 | 3 | 【分档=0，1.5，3】中文逗号',
    '1 | 3 | 【分档=0,3】',
    '1 | 3 | 【分档=0,3】   ',
    '1 | 3 | 【分档0,3】缺等号',
    '1 | 3 | 【分档=0,3缺右括号',
    '1 | 3 | 【分档】缺等号正文',
    '1 | 3 | 【分档=' + ['0', ...Array.from({ length: 20 }, (_, i) => String(Number(((i + 1) * 3) / 20).toFixed(6)))].join(',') + '】超过20档（共21项）',
  ];
  for (const line of badLines) {
    assert.throws(
      () => parseDecisionRules('9 | 1 | ok\n' + line),
      /第 2 行/,
      'should reject row 2 with row number: ' + line,
    );
  }
  // Boundary 2 and 20 choices accepted; 1 choice rejected
  assert.deepEqual(parseDecisionRules('a | 1 | 【分档=0,1】甲')[0].scale, [0, 1]);
  assert.throws(() => parseDecisionRules('a | 1 | 【分档=0】仅一项'), /第 1 行/);
  const exact20 = Array.from({ length: 20 }, (_, i) =>
    i === 0 ? '0' : i === 19 ? '3' : (i * 0.15).toFixed(2),
  );
  const t20 = parseDecisionRules('b | 3 | 【分档=' + exact20.join(',') + '】正文')[0].scale;
  assert.equal(t20.length, 20);
});

test('D-STEP1 threshold and prefs validation', () => {
  assert.equal(DEFAULT_DECISION_THRESHOLD, 0.98);
  assert.deepEqual(DEFAULT_DECISION_PREFS, { mode: 'detail', threshold: 0.98 });
  for (const ok of [0.5, 0.5 + 0.01, 0.98, 0.99]) assert.equal(isValidDecisionThreshold(ok), true);
  for (const bad of [0.49, 0.991, 1, 0, -0.5, NaN, Infinity, '0.98', null, undefined]) {
    assert.equal(isValidDecisionThreshold(bad), false, String(bad));
  }
  assert.throws(() => validateDecisionThreshold(0.4), /0\.50/);
  assert.deepEqual(normalizeDecisionPrefs({ mode: 'smart', threshold: 0.95 }), { mode: 'smart', threshold: 0.95 });
  assert.deepEqual(normalizeDecisionPrefs({ mode: 'turbo', threshold: 0.2 }), { mode: 'detail', threshold: 0.98 });
  assert.deepEqual(normalizeDecisionPrefs(null), { mode: 'detail', threshold: 0.98 });
});

test('D-STEP1 question plan boundaries 1/150/151, ASCII keys, __proto__ id safety and one shared image', () => {
  const one = createDecisionQuestionPlan('__proto__ | 2 | 含特殊字符 (中文) __proto__');
  assert.equal(one.questionMap.size, 1);
  const keys = [...one.questionMap.keys()];
  assert.deepEqual(keys, ['b001']);
  const onlyEntry = one.questionMap.get('b001');
  assert.equal(onlyEntry.id, '__proto__');
  assert.equal(onlyEntry.index, 0);

  const many150 = Array.from({ length: 150 }, (_, i) => `${i + 1}(1) | 2 | 答案${i + 1}`).join('\n');
  const p150 = createDecisionQuestionPlan(many150);
  assert.equal(p150.questionMap.size, 150);
  assert.equal([...p150.questionMap.keys()].at(-1), 'b150');
  assert.throws(() => createDecisionQuestionPlan(''), /1 至 150/);
  const many151 = many150 + '\n151 | 1 | x';
  assert.throws(() => createDecisionQuestionPlan(many151), /1 至 150/);

  // Duplicate IDs rejected via parseRules
  assert.throws(() => parseDecisionRules('a | 1 | x\na | 2 | y'), /第 2 行/);

  for (const mimeUrl of [JPEG_DATA_URL, PNG_DATA_URL]) {
    const built = buildDailyDecisionsRequest({
      image: mimeUrl,
      side: 'back',
      rulesText: many150,
      model: 'gemini-decision-2',
    });
    assert.equal(built.body.model, 'gemini-decision-2');
    const images = built.body.input.filter((part) => part.type === 'image');
    assert.equal(images.length, 1, 'exactly one shared image block');
    assert.equal(images[0].resolution, 'high');
    assert.equal(images[0].mime_type, mimeUrl.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png');
    assert.ok(!images[0].data.startsWith('data:'));
    assert.equal(images[0].data, mimeUrl.split(',')[1]);
    const qKeys = Object.keys(built.body.questions);
    assert.equal(qKeys.length, 151);
    assert.equal(qKeys[0], LAYOUT_QUESTION_KEY);
    for (const k of qKeys) assert.match(k, /^[A-Za-z0-9_-]{1,64}$/);
    for (const [key, entry] of built.questionMap) {
      assert.equal(built.body.questions[key].type, 'choice');
      assert.match(built.body.questions[key].instructions, new RegExp(entry.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.equal(typeof entry.instructions, 'string');
      assert.ok(!entry.instructions.includes('preset'));
    }
    assert.ok(built.body.input[0].text.includes('背面'));
  }
});

test('D-STEP1 special ids __proto__ and constructor survive positions and question map', () => {
  const text = '__proto__ | 1 | 甲\nconstructor | 1.5 | 乙';
  const built = buildDailyDecisionsRequest({
    image: JPEG_DATA_URL,
    side: 'front',
    rulesText: text,
    model: 'gemini-decision-1',
  });
  const entries = [...built.questionMap.values()];
  assert.deepEqual(entries.map((e) => e.id), ['__proto__', 'constructor']);
  const answers = { ...fixture.decisionResponse.answers };
  // Build minimal valid response for 2 explicit-less questions
  const mk = (choice, keys) => ({
    type: 'choice',
    choice,
    confidence: keys[choice],
    probabilities: keys,
  });
  const resp = {
    answers: {
      b001: mk('s1', { s0: 0.005, s1: 0.98, partial: 0.005, unknown: 0.01 }),
      b002: mk('s0', { s0: 0.98, s1: 0.005, partial: 0.005, unknown: 0.01 }),
      layout: fixture.decisionResponse.answers.layout,
    },
  };
  void answers;
  const validated = validateDailyDecisionsResponse(resp, built.questionMap);
  assert.equal(validated.get('b001').choice, 's1');
});

test('D-STEP1 image data URL parser accepts png/jpeg/webp and rejects others', () => {
  assert.deepEqual(parseDailyImageDataUrl(PNG_DATA_URL), {
    mimeType: 'image/png',
    base64: PNG_DATA_URL.split(',')[1],
  });
  assert.equal(parseDailyImageDataUrl('data:image/webp;base64,AAAA').mimeType, 'image/webp');
  for (const bad of [
    '',
    'https://evil.test/a.png',
    'data:image/gif;base64,AAAA',
    'data:image/svg+xml;base64,AAAA',
    'data:image/jpeg;base64,',
    'data:image/jpeg,plain',
  ]) {
    assert.throws(() => parseDailyImageDataUrl(bad), /图片/);
  }
});

test('D-STEP1 response validator enforces exact own key set, choice membership, probability tolerances', () => {
  const { body, questionMap } = buildDailyDecisionsRequest({
    image: JPEG_DATA_URL,
    side: 'front',
    rulesText: fixture.request.rulesText,
    model: 'gemini-decision-1',
  });
  void body;
  const ok = structuredClone(fixture.decisionResponse);
  const validated = validateDailyDecisionsResponse(ok, questionMap);
  assert.equal(validated.size, 8);
  assert.equal(validated.get('b003').choice, 's1');
  assert.equal(validated.get(LAYOUT_QUESTION_KEY).choice, 'match');

  const mutate = (fn) => {
    const copy = structuredClone(fixture.decisionResponse);
    fn(copy);
    return copy;
  };
  const badResponses = [
    null,
    {},
    mutate((d) => { d.answers.extra = structuredClone(d.answers.b001); }),
    mutate((d) => { delete d.answers.b003; }),
    mutate((d) => { d.answers.b001.type = 'score'; }),
    mutate((d) => { d.answers.b001.choice = 's9'; }),
    mutate((d) => { d.answers.b003.choice = 'partial'; }), // not in explicit grid choices
    mutate((d) => { d.answers.b001.confidence = '0.98'; }), // string number forbidden
    mutate((d) => { d.answers.b001.confidence = 1.1; }),
    mutate((d) => { d.answers.b001.probabilities.extra = 0; }),
    mutate((d) => { delete d.answers.b001.probabilities.partial; }),
    mutate((d) => { d.answers.b001.probabilities = { s0: 0.1, s1: 0.1, partial: 0.1, unknown: 0.1 }; }), // sum != 1
    mutate((d) => {
      // chosen not top-1: b002 choice s0 has prob 0.991 -> make s1 higher beyond 0.001 while sum still 1
      d.answers.b002.probabilities = { s0: 0.2, s1: 0.6, partial: 0.1, unknown: 0.1 };
      d.answers.b002.confidence = 0.2;
    }),
    mutate((d) => {
      // confidence deviates from chosen probability by > 0.02
      d.answers.b001.confidence = 0.8;
    }),
    mutate((d) => {
      d.answers.layout = {
        type: 'choice',
        choice: 'mismatch',
        confidence: 0.99,
        probabilities: { match: 0.01, mismatch: 0.99, unknown: 0 },
      };
    }), // protocol-valid layout mismatch -> validator passes; layout gate (422) is separate
  ];
  for (let i = 0; i < badResponses.length - 1; i++) {
    assert.throws(
      () => validateDailyDecisionsResponse(badResponses[i], questionMap),
      (err) => err.statusCode === 502,
      'bad response index ' + i + ' must throw statusCode 502',
    );
  }
  // mismatch layout is protocol-valid (choice in options) and must NOT throw in validator; layout gate is separate
  assert.doesNotThrow(() => validateDailyDecisionsResponse(badResponses.at(-1), questionMap));

  // Own property only check: prototype-inherited answer must not satisfy expected key
  const inherited = structuredClone(fixture.decisionResponse);
  const protoAnswers = { ...inherited.answers };
  const onlyProto = Object.create({ b001: protoAnswers.b001 });
  for (const k of Object.keys(protoAnswers)) if (k !== 'b001') onlyProto[k] = protoAnswers[k];
  assert.throws(
    () => validateDailyDecisionsResponse({ answers: onlyProto }, questionMap),
    (err) => err.statusCode === 502,
  );
});

test('D-STEP1 fixture-driven pure routing & review merge match expected fast and smart outcomes', () => {
  const { questionMap } = buildDailyDecisionsRequest({
    image: JPEG_DATA_URL,
    side: fixture.request.side,
    rulesText: fixture.request.rulesText,
    model: 'gemini-decision-1',
  });
  const validated = validateDailyDecisionsResponse(fixture.decisionResponse, questionMap);

  // Build normalized review blanks by id from fixture reviewPayload (score -1 -> null like normalizeDailyResult)
  const reviewById = new Map(
    fixture.reviewPayload.blanks.map((b) => [b.id, { ...b, score: b.score === -1 ? null : b.score }]),
  );

  for (const mode of ['fast', 'smart']) {
    const routed = routeDecisionBlanks(questionMap, validated, {
      mode,
      threshold: fixture.request.threshold,
    });
    const reviewItems = routed.filter((r) => r.disposition === 'review');
    const reviewIds = reviewItems.map((r) => r.entry.id);
    const expected = fixture.expected[mode];
    assert.deepEqual(reviewIds, expected.reviewIds, mode + ' reviewIds');

    const reviewSubsetRulesText = reviewItems.map((r) => r.entry.line).join('\n');
    const subsetLines = reviewSubsetRulesText ? reviewSubsetRulesText.split('\n') : [];
    assert.equal(subsetLines.length, reviewIds.length);
    // Review subset text must not contain passed rows (1(1), 1(2), 二-①) or fast results
    for (const banned of ['1(1) |', '1(2) |', '二-① |']) {
      assert.ok(!subsetLines.some((l) => l.startsWith(banned)), 'review subset excludes passed row ' + banned);
    }

    const reviewMap = new Map(
      reviewItems.map((r) => {
        const rb = reviewById.get(r.entry.id);
        assert.ok(rb, 'fixture review covers ' + r.entry.id);
        return [r.entry.id, rb];
      }),
    );

    const merged = routed.map((r) => {
      if (r.disposition === 'review') {
        return mergeReviewDecision(r, reviewMap.get(r.entry.id), 'human');
      }
      return { score: r.score, route: r.disposition, reasonCode: r.reasonCode };
    });

    assert.deepEqual(routed.map((r) => r.entry.id), fixture.expected.ids, mode + ' teacher order ids');
    assert.deepEqual(merged.map((m) => m.score), expected.scores, mode + ' scores');
    assert.deepEqual(merged.map((m) => m.route), expected.routes, mode + ' routes');
    assert.deepEqual(merged.map((m) => m.reasonCode), expected.reasons, mode + ' reasons');
  }

  // Extra conflict with candidate 0 vs review 0 must NOT conflict (0 is a real candidate)
  const zeroConflict = mergeReviewDecision({ candidateScore: 0, entry: { max: 1, scale: null } }, { score: 0, transcription: '', reason: '' });
  assert.deepEqual(zeroConflict, { score: 0, route: 'review', reasonCode: 'reviewed' });
  // Explicit off-grid review score rejected even when candidate was low confidence
  const offGrid = mergeReviewDecision(
    { candidateScore: 1.5, entry: { max: 3, scale: [0, 1.5, 3] } },
    { score: 2, transcription: 'x', reason: 'r' },
  );
  assert.deepEqual(offGrid, { score: null, route: 'human', reasonCode: 'off_grid' });
});

test('D-STEP5 verify-daily-browser stage parser rejects unknown args/stage without falling back to D01', async () => {
  const { parseVerifyStage } = await import('../../scripts/verify-daily-browser.mjs');
  assert.equal(parseVerifyStage(['--stage=d01']), 'd01');
  assert.equal(parseVerifyStage(['--stage=d02']), 'd02');
  assert.equal(parseVerifyStage(['--stage=decisions']), 'decisions');
  assert.equal(parseVerifyStage([]), 'd01');
  for (const argv of [['--stage=bogus'], ['--stage=d03'], ['--foo'], ['--stage']]) {
    assert.throws(() => parseVerifyStage(argv), /Unknown|Duplicate/);
  }
  const { spawnSync } = await import('node:child_process');
  const script = path.join(__dirname, '..', '..', 'scripts', 'verify-daily-browser.mjs');
  const r = spawnSync(process.execPath, [script, '--stage=bogus'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.notEqual(r.status, 0, 'CLI with unknown stage exits non-zero');
  assert.match(String(r.stderr) + String(r.stdout), /VERIFY_DAILY_BROWSER_FAILED[\s\S]*Unknown verify stage/);
});
