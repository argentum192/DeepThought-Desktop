import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPaperQuestions, parseLayoutResult } from '../lib/layout-detector.mjs';

test('parseLayoutResult converts 0..1000 Gemini box_2d to padded normalized boxes sorted in reading order', () => {
  const raw = JSON.stringify({
    paperTitle: '化学第18题',
    questions: [
      { question: '18(5)', title: '洗气瓶', maxScore: 2, box_2d: [700, 100, 900, 900] },
      { question: '18(3)', title: '方程式', maxScore: 2, box_2d: [100, 100, 300, 900] },
      { question: '18(4)', title: '双线桥', maxScore: 3, box_2d: [380, 100, 660, 900] },
    ],
  });

  const result = parseLayoutResult(raw, { pad: 0.01 });
  assert.equal(result.paperTitle, '化学第18题');
  assert.deepEqual(
    result.questions.map((q) => q.question),
    ['18(3)', '18(4)', '18(5)'],
  );
  assert.equal(result.questions[0].box.x, 0.09);
  assert.equal(result.questions[0].box.y, 0.09);
  assert.equal(result.questions[1].maxScore, 3);
});

test('detectPaperQuestions works with Google AI Studio provider mock', async () => {
  const png = 'data:image/png;base64,YQ==';
  const res = await detectPaperQuestions({
    image: png,
    providerConfig: {
      active: 'google',
      googleApiKey: 'mock-key',
      googleModels: {
        decision: 'gemini-decision-1',
        review: 'gemini-4-hydrogen',
        carbon: 'gemini-4-carbon',
      },
    },
    fetcher: async () => ({
      ok: true,
      json: async () => ({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    paperTitle: '测试卷',
                    questions: [{ question: '1', maxScore: 4, box_2d: [50, 50, 450, 950] }],
                  }),
                },
              ],
            },
          },
        ],
      }),
    }),
  });

  assert.equal(res.questions.length, 1);
  assert.equal(res.questions[0].question, '1');
  assert.equal(res.questions[0].maxScore, 4);
});
