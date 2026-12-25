import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPointBreakdown,
  gradePaperQuestions,
  gradeSingleQuestion,
  parseDecisionsEnv,
  summarizeDeduction,
} from '../lib/grading-service.mjs';
import { classifyPaperSideWithModel } from '../lib/side-classifier.mjs';
import { TASK as CHEMISTRY_18_4_TASK } from '../engine/task-packs/chemistry-18-4/index.js';

const png =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const baseConfig = {
  provider: {
    active: 'google',
    googleApiKey: 'test-decisions-key',
    googleModels: {
      decision: 'gemini-decision-1',
      review: 'gemini-4-hydrogen',
      carbon: 'gemini-4-carbon',
    },
    customProfiles: [],
    customKeys: {},
  },
  grading: {
    mode: 'AUTO',
    threshold: 0.8,
    reviewThreshold: 0.8,
    pointComparisonEnabled: true,
    compareAll: false,
    concurrency: 2,
  },
};

const wrapReview = (obj) => ({
  ok: true,
  json: async () => ({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(obj) }] } }],
  }),
});

test('parseDecisionsEnv accepts standard single-field .env and extracts from multi-key .env', () => {
  const single = parseDecisionsEnv('DECISIONS_API_KEY=abc_123');
  assert.equal(single.DECISIONS_API_KEY, 'abc_123');
  assert.equal(single.multiKeyFallback, false);

  const multi = parseDecisionsEnv('HYDROGEN_API_KEY=h1\nDECISIONS_API_KEY="abc_456"\n');
  assert.equal(multi.DECISIONS_API_KEY, 'abc_456');
  assert.equal(multi.multiKeyFallback, true);
});

test('gradePaperQuestions runs fast-pass, review-agreement, and carbon-final routing concurrently via src/', async () => {
  const calls = [];
  const fetcher = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(url);
    if (url.endsWith('/decisions')) {
      const txt = body.input[0].text;
      if (txt.includes('18(3)')) {
        // High confidence full score -> skip Hydrogen & Carbon
        return {
          ok: true,
          json: async () => ({
            answers: {
              grade: {
                type: 'choice',
                choice: 'score_2',
                confidence: 0.94,
                probabilities: { score_0: 0.01, score_1: 0.03, score_2: 0.94, review: 0.02 },
              },
            },
          }),
        };
      }
      // 18(4): Low confidence 2 vs Hydrogen 2 -> agreement on 2, missed bridge!
      return {
        ok: true,
        json: async () => ({
          answers: {
            grade: {
              type: 'choice',
              choice: 'score_2',
              confidence: 0.65,
              probabilities: {
                score_0: 0.05,
                score_1: 0.1,
                score_2: 0.65,
                score_3: 0.15,
                review: 0.05,
              },
            },
            equation: { type: 'choice', choice: 'earned' },
            balance: { type: 'choice', choice: 'earned' },
            bridge: { type: 'choice', choice: 'missed' },
          },
        }),
      };
    }

    // Hydrogen independent review for 18(4)
    return wrapReview({
      grade: 'score_2',
      legible: true,
      answerAreaComplete: true,
      cropAffectsScore: false,
      cropReason: '',
      zeroBasis: 'none',
      confidence: 0.92,
      transcription: 'Cl2 + 2NaOH = NaCl + NaClO + H2O (双线桥箭头指向反了)',
      reason: '方程式配平正确得2分，双线桥得失电子标注颠倒不得分。',
      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
      pointNotes: {
        equation: '化学式正确',
        balance: '配平正确',
        bridge: '得失电子方向标反',
      },
    });
  };

  const progress = [];
  const results = await gradePaperQuestions({
    config: baseConfig,
    fetcher,
    onProgress: (ev) => progress.push(ev.type),
    items: [
      {
        questionDef: {
          id: 'q1',
          question: '18(3)',
          maxScore: 2,
          scoreStep: 1,
          rubric: 'Cl2 + 2K2MnO4 = 2KMnO4 + 2KCl',
          box: { x: 0.05, y: 0.1, w: 0.9, h: 0.3 },
        },
        image: png,
      },
      {
        questionDef: {
          id: 'q2',
          question: '18(4)',
          maxScore: 3,
          scoreStep: 1,
          taskPackId: 'chemistry-18-4',
          rubric: CHEMISTRY_18_4_TASK.rubric,
          box: { x: 0.05, y: 0.45, w: 0.9, h: 0.4 },
        },
        image: png,
      },
    ],
  });

  assert.equal(results.length, 2);
  assert.equal(results[0].score, 2);
  assert.equal(results[0].status, 'full');
  assert.equal(results[0].shortReason, '');
  assert.equal(results[0].route, 'decision');

  assert.equal(results[1].score, 2);
  assert.equal(results[1].status, 'partial');
  assert.equal(results[1].route, 'agreement');
  assert.equal(results[1].shortReason, '扣：双线桥');
  assert.ok(progress.includes('question_done'));
  assert.equal(calls.length, 3); // 2 decisions + 1 review (no carbon needed!)
});

test('gradeSingleQuestion escalates disagreement to Carbon in AUTO mode', async () => {
  const fetcher = async (url) => {
    if (url.endsWith('/decisions')) {
      return {
        ok: true,
        json: async () => ({
          answers: {
            grade: {
              type: 'choice',
              choice: 'score_1',
              confidence: 0.62,
              probabilities: { score_0: 0.1, score_1: 0.62, score_2: 0.23, review: 0.05 },
            },
          },
        }),
      };
    }
    if (url.includes('hydrogen')) {
      return wrapReview({
        grade: 'score_2',
        legible: true,
        answerAreaComplete: true,
        cropAffectsScore: false,
        cropReason: '',
        zeroBasis: 'none',
        confidence: 0.88,
        transcription: '洗气瓶 饱和食盐水',
        reason: '完整正确',
      });
    }
    return wrapReview({
      grade: 'score_2',
      legible: true,
      answerAreaComplete: true,
      cropAffectsScore: false,
      cropReason: '',
      zeroBasis: 'none',
      confidence: 0.95,
      transcription: '加饱和食盐水洗气瓶',
      reason: '装置与试剂均正确，给2分',
      problemType: 'none',
      problemConfidence: 0,
      problemEvidence: '',
    });
  };

  const res = await gradeSingleQuestion({
    config: baseConfig,
    fetcher,
    image: png,
    questionDef: {
      id: 'q5',
      question: '18(5)',
      maxScore: 2,
      scoreStep: 1,
      rubric: '饱和食盐水洗气瓶',
    },
  });
  assert.equal(res.score, 2);
  assert.equal(res.route, 'carbon');
  assert.equal(res.status, 'full');
});

test('summarizeDeduction formats clean concise reasons for minimal in-place badges', () => {
  assert.equal(
    summarizeDeduction({
      task: CHEMISTRY_18_4_TASK,
      maxScore: 3,
      outcome: { score: 3 },
    }),
    '',
  );
  assert.equal(
    summarizeDeduction({
      task: CHEMISTRY_18_4_TASK,
      maxScore: 3,
      decision: { score: 1 },
      review: { score: 2 },
      outcome: { score: null },
    }),
    '分歧 1 vs 2 分',
  );
  assert.equal(
    summarizeDeduction({
      task: CHEMISTRY_18_4_TASK,
      maxScore: 3,
      review: { zeroBasis: 'blank', reason: '白卷' },
      outcome: { score: 0 },
    }),
    '未作答/白卷',
  );
  // Must not leak fast-pass routing boilerplate as a deduction tag when pointMarks are absent
  assert.equal(
    summarizeDeduction({
      task: CHEMISTRY_18_4_TASK,
      maxScore: 3,
      decision: { score: 1, confidence: 0.88 },
      outcome: { score: 1, reason: '分档置信度 88.0% ≥ 80.0%，跳过 Hydrogen' },
    }),
    '扣 2 分',
  );
});

test('buildPointBreakdown handles fast-pass, dual-review dispute, and carbon final arbitration', () => {
  const fastOnly = buildPointBreakdown({
    scoringPoints: CHEMISTRY_18_4_TASK.scoringPoints,
    decision: { pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' } },
    route: 'decision',
  });
  assert.equal(fastOnly.length, 3);
  assert.equal(fastOnly[0].status, 'earned');
  assert.equal(fastOnly[2].status, 'missed');
  assert.equal(fastOnly[2].decisionMark, 'missed');
  assert.equal(fastOnly[2].reviewMark, null);

  const carbonResolved = buildPointBreakdown({
    scoringPoints: CHEMISTRY_18_4_TASK.scoringPoints,
    decision: { pointMarks: { equation: 'earned', balance: 'earned', bridge: 'earned' } },
    review: {
      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
      pointNotes: { bridge: '箭头方向反' },
    },
    carbon: {
      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
      pointNotes: { bridge: '电子转移标注错误' },
    },
    pointComparison: {
      rows: [
        { id: 'equation', label: '化学式', first: 'earned', second: 'earned', status: 'earned' },
        { id: 'balance', label: '配平', first: 'earned', second: 'earned', status: 'earned' },
        { id: 'bridge', label: '双线桥', first: 'earned', second: 'missed', status: 'disputed' },
      ],
      summary: '双方认可化学式、配平。分歧在双线桥',
    },
    route: 'carbon',
  });
  assert.equal(carbonResolved[2].status, 'missed');
  assert.equal(carbonResolved[2].decisionMark, 'earned');
  assert.equal(carbonResolved[2].reviewMark, 'missed');
  assert.equal(carbonResolved[2].carbonMark, 'missed');
  assert.equal(carbonResolved[2].reviewNote, '箭头方向反');
  assert.equal(carbonResolved[2].carbonNote, '电子转移标注错误');
  assert.equal(carbonResolved[2].note, '电子转移标注错误');
});

test('gradeSingleQuestion exposes detailed fields and honors forceReview on high-confidence fast-pass', async () => {
  const calls = [];
  const fetcher = async (url) => {
    calls.push(url);
    if (url.endsWith('/decisions')) {
      return {
        ok: true,
        json: async () => ({
          answers: {
            grade: {
              type: 'choice',
              choice: 'score_2',
              confidence: 0.95,
              probabilities: {
                score_0: 0.01,
                score_1: 0.02,
                score_2: 0.95,
                score_3: 0.01,
                review: 0.01,
              },
            },
            equation: { type: 'choice', choice: 'earned' },
            balance: { type: 'choice', choice: 'earned' },
            bridge: { type: 'choice', choice: 'missed' },
          },
        }),
      };
    }
    return wrapReview({
      grade: 'score_2',
      legible: true,
      answerAreaComplete: true,
      cropAffectsScore: false,
      cropReason: '',
      zeroBasis: 'none',
      confidence: 0.94,
      transcription: 'Cl2 + 2NaOH = NaCl + NaClO + H2O',
      reason: '方程式配平正确得2分，未画双线桥扣1分。',
      pointMarks: { equation: 'earned', balance: 'earned', bridge: 'missed' },
      pointNotes: {
        equation: '反应物与生成物正确',
        balance: '配平正确',
        bridge: '未见双线桥',
      },
    });
  };

  const res = await gradeSingleQuestion({
    config: baseConfig,
    fetcher,
    image: png,
    forceReview: true,
    questionDef: {
      id: 'q-detail',
      question: '18(4)',
      maxScore: 3,
      scoreStep: 1,
      taskPackId: 'chemistry-18-4',
      rubric: CHEMISTRY_18_4_TASK.rubric,
    },
  });

  assert.equal(calls.length, 2);
  assert.equal(res.route, 'agreement');
  assert.equal(res.compareForced, true);
  assert.equal(res.decision.probabilities.score_2, 0.95);
  assert.equal(res.modelLabels.decision, 'Decisions');
  assert.equal(res.scoringPoints.length, 3);
  assert.equal(res.pointBreakdown.length, 3);
  assert.equal(res.pointBreakdown[2].note, '未见双线桥');
  assert.equal(res.review.answerAreaComplete, true);
  assert.equal(res.review.cropAffectsScore, false);
  assert.ok(res.rubric.length > 0);
});

test('desktop adapters support gemini-decision-2 in both grading-service and side-classifier', async () => {
  const seenUrls = [];
  const seenBodies = [];
  const fetcher = async (url, opts) => {
    seenUrls.push(url);
    seenBodies.push(JSON.parse(opts.body));
    return {
      ok: true,
      json: async () => ({
        answers: {
          template: { type: 'choice', choice: 'tpl_0', confidence: 0.96 },
          grade: {
            type: 'choice',
            choice: 'score_3',
            confidence: 0.95,
            probabilities: {
              score_0: 0.01,
              score_1: 0.01,
              score_2: 0.02,
              score_3: 0.95,
              review: 0.01,
            },
          },
          equation: { type: 'choice', choice: 'earned' },
          balance: { type: 'choice', choice: 'earned' },
          bridge: { type: 'choice', choice: 'earned' },
        },
      }),
    };
  };

  const config = {
    ...baseConfig,
    provider: {
      ...baseConfig.provider,
      googleModels: {
        decision: 'models/gemini-decision-2',
        review: 'gemini-4-hydrogen',
        carbon: 'gemini-4-carbon',
      },
    },
  };

  const side = await classifyPaperSideWithModel({
    image: png,
    candidates: [
      { id: 'tpl_a', name: 'A卷正面', side: 'front' },
      { id: 'tpl_b', name: 'A卷背面', side: 'back' },
    ],
    providerConfig: config.provider,
    fetcher,
  });
  assert.equal(side.templateId, 'tpl_a');
  assert.equal(seenUrls[0], 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(seenBodies[0].model, 'gemini-decision-2');

  const gradeRes = await gradeSingleQuestion({
    config,
    fetcher,
    image: png,
    questionDef: {
      id: 'q-v2',
      question: '18(4)',
      maxScore: 3,
      scoreStep: 1,
      taskPackId: 'chemistry-18-4',
      rubric: CHEMISTRY_18_4_TASK.rubric,
    },
  });
  assert.equal(gradeRes.score, 3);
  assert.equal(seenUrls[1], 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(seenBodies[1].model, 'gemini-decision-2');
});
