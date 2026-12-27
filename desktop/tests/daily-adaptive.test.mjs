import test from 'node:test';
import assert from 'node:assert/strict';
import { gradeDailyPage } from '../lib/daily-grade.mjs';
import { createProbePng } from '../lib/model-probe.mjs';
import {
  DEEPSEEK_PRESET,
  OPENROUTER_PRESET,
} from '../engine/adapters/models/chat-compatible.js';
import { buildExecutionPlan } from '../public/shared/execution-plan.js';
import { planPageSections } from '../public/daily/adaptive-layout.js';
import { ADAPTIVE, TRANSCRIBE_FIRST } from '../public/daily/vision-strategy.js';

function grid(pitch) {
  const width = 2100,
    height = 3000;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  function paint(left, top, w, h) {
    for (let y = top; y < top + h; y++) {
      for (let x = left; x < left + w; x++) {
        const offset = (y * width + x) * 4;
        data.fill(0, offset, offset + 3);
      }
    }
  }
  if (pitch) {
    for (let y = 48; y < height - 80; y += pitch)
      for (let x = 40; x < width - 80; x += pitch) {
        paint(x, y, 20, 2);
        paint(x, y + 24, 20, 2);
        paint(x, y, 2, 26);
        paint(x + 18, y, 2, 26);
      }
  }
  return { width, height, data };
}

test('D 分区只看扫描图，空白或稀疏页整图保留，密集页依次切成 2 至 4 段', () => {
  const whole = [{ left: 0, top: 0, right: 2100, bottom: 3000 }];
  assert.deepEqual(planPageSections(grid()), whole);
  assert.deepEqual(planPageSections(grid(128)), whole);
  for (const [pitch, count] of [
    [70, 2],
    [53, 3],
    [40, 4],
  ]) {
    const regions = planPageSections(grid(pitch));
    assert.equal(regions.length, count);
    assert.ok(regions[0].top <= 48 && regions.at(-1).bottom >= 2890);
    for (const [i, region] of regions.entries()) {
      assert.ok(region.left <= 40 && region.right >= 1970);
      assert.ok(
        region.left >= 0 &&
          region.right <= 2100 &&
          region.top >= 0 &&
          region.bottom <= 3000,
      );
      if (i) {
        const previous = regions[i - 1];
        assert.ok(region.top > previous.top && region.top <= previous.bottom);
        assert.ok(region.bottom > previous.bottom);
      }
    }
  }
  const small = {
    width: 500,
    height: 500,
    data: new Uint8Array(500 * 500 * 4),
  };
  assert.deepEqual(planPageSections(small), [
    { left: 0, top: 0, right: 500, bottom: 500 },
  ]);
  assert.throws(() => planPageSections({ ...small, width: 3201 }), /像素/);
});

function compatible(profile) {
  return {
    active: profile.base,
    customKeys: { [profile.base]: 'mock-key' },
    customProfiles: [profile],
  };
}

test('多分区并集覆盖整页，四边浅色答题线和铅笔补写不会因深色墨迹范围而截断', () => {
  const { width, height, data } = grid(53);
  const paint = (x, y, length, gray) => {
    for (let i = 0; i < length; i++) {
      const offset = (y * width + x + i) * 4;
      data.fill(gray, offset, offset + 3);
    }
  };
  data.fill(255, width * 2600 * 4);
  for (let i = 0; i < 90; i++) {
    paint(500 + i, 2670 + i, 4, 150);
    paint(590 - i, 2670 + i, 4, 150);
  }
  for (const y of [1, height - 2]) paint(0, y, width, 210);
  const regions = planPageSections({ width, height, data });
  assert.ok(regions.length >= 2);
  assert.equal(regions[0].top, 0);
  assert.equal(regions.at(-1).bottom, height);
  for (const [i, region] of regions.entries()) {
    assert.equal(region.left, 0);
    assert.equal(region.right, width);
    if (i) assert.ok(regions[i - 1].bottom >= region.top);
  }
});
const google = { active: 'google', googleApiKey: 'mock-key' };
const providerConfig = compatible(DEEPSEEK_PRESET);
const page = {
  width: 640,
  height: 500,
  sections: [50, 210].map((top, i) => ({
    left: 40,
    right: 600,
    top,
    bottom: top + 200,
    image: createProbePng(i ? 'BBB22' : 'AAA11').dataUrl,
  })),
};
const blank = { id: 'Q1', score: 2, transcription: 'B', reason: '可给分' };
const options = {
  image: page,
  providerConfig,
  rulesText: 'Q1 | 2 | B',
  fixedPositions: true,
};
function chatResponse(answer = blank, layout = 'match') {
  return Response.json({
    choices: [
      {
        finish_reason: 'stop',
        message: { content: JSON.stringify({ layout, blanks: [answer] }) },
      },
    ],
  });
}
function googleResponse() {
  return Response.json({
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          parts: [
            { text: JSON.stringify({ layout: 'match', blanks: [blank] }) },
          ],
        },
      },
    ],
  });
}

test('逐空方案从能力计划派生，保留原生智能、快判、精细和独立阅卷台', () => {
  for (const provider of [
    providerConfig,
    compatible(OPENROUTER_PRESET),
    {
      ...google,
      googleModels: {
        decision: 'gemini-4-hydrogen',
        review: 'gemini-4-carbon',
        carbon: 'gemini-3.8-flash',
      },
    },
  ]) {
    const plan = buildExecutionPlan(provider, { selectedDailyMode: 'smart' });
    assert.equal(plan.daily.visionStrategy, ADAPTIVE);
    assert.equal(plan.daily.effectiveMode, 'detail');
    assert.equal(plan.daily.perPageDetailCalls, 1);
    assert.equal(plan.daily.crossPaperReview, false);
    const lite = buildExecutionPlan(provider, {
      visionStrategy: TRANSCRIBE_FIRST,
    });
    assert.equal(lite.daily.visionStrategy, TRANSCRIBE_FIRST);
    assert.deepEqual(lite.paper, plan.paper);
    assert.equal(plan.configVersion, lite.configVersion);
    assert.equal(
      buildExecutionPlan(provider, { visionStrategy: 'stale' }).daily
        .visionStrategy,
      ADAPTIVE,
    );
  }
  for (const selectedDailyMode of ['fast', 'smart', 'detail']) {
    const normal = buildExecutionPlan(google, { selectedDailyMode });
    assert.equal(normal.daily.visionStrategy, undefined);
    assert.equal(normal.daily.effectiveMode, selectedDailyMode);
    assert.deepEqual(
      buildExecutionPlan(google, {
        selectedDailyMode,
        visionStrategy: TRANSCRIBE_FIRST,
      }),
      normal,
    );
  }
});

test('D 默认，D+ 精简只调整提示和字段顺序，两种方案都一次提交全部分区并用低档推理', async () => {
  const bodies = [];
  for (const visionStrategy of [undefined, TRANSCRIBE_FIRST, ADAPTIVE]) {
    const result = await gradeDailyPage({
      ...options,
      visionStrategy,
      fetcher: async (url, init) => {
        assert.equal(url, DEEPSEEK_PRESET.base + '/chat/completions');
        bodies.push(JSON.parse(init.body));
        return chatResponse();
      },
    });
    assert.equal(result[0].score, 2);
    assert.equal(result[0].x, null);
  }
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[0], bodies[2]);
  for (const [i, b] of bodies.entries()) {
    assert.deepEqual(b.thinking, { type: 'enabled' });
    assert.equal(b.reasoning_effort, 'low');
    assert.equal(b.model, 'deepseek-flash');
    const [system, user] = b.messages.map((m) => m.content);
    assert.match(system, /按空号去重/);
    assert.equal(system.includes('禁止用答案纠正或补全'), i === 1);
    const example = JSON.parse(system.slice(system.lastIndexOf('：{') + 1));
    assert.deepEqual(
      Object.keys(example.blanks[0]),
      i === 1
        ? ['id', 'transcription', 'score', 'reason']
        : ['id', 'score', 'transcription', 'reason'],
    );
    assert.deepEqual(JSON.parse(user[0].text), [
      { id: 'Q1', max: 2, answer: 'B' },
    ]);
    assert.equal(user.length, 5);
    page.sections.forEach(({ image }, k) => {
      assert.equal(
        user[1 + k * 2].text,
        '【同一页 · 从上往下第 ' + (k + 1) + '/2 段】',
      );
      assert.deepEqual(user[2 + k * 2].image_url, {
        url: image,
        detail: 'high',
      });
    });
  }
});

test('自动落笔按含重叠与白边的分区反算，缺位置保留判分，无效位置不会悄悄错印', async () => {
  const grade = (position) =>
    gradeDailyPage({
      ...options,
      fixedPositions: false,
      visionStrategy: TRANSCRIBE_FIRST,
      fetcher: async (_, init) => {
        const system = JSON.parse(init.body).messages[0].content;
        assert.match(system, /所选分区左上角/);
        assert.match(system, /"section":1/);
        return chatResponse({ ...blank, ...position });
      },
    });
  const [b] = await grade({ section: 2, x: 250, y: 500 });
  assert.equal(b.x, 180 / 640);
  assert.equal(b.y, 310 / 500);
  assert.equal(b.section, undefined);
  const [missing] = await grade({ section: -1, x: -1, y: -1 });
  assert.deepEqual([missing.score, missing.x, missing.y], [2, null, null]);
  for (const position of [
    { section: 0, x: 500, y: 500 },
    { section: 3, x: 0, y: 0 },
    { section: 2, x: 20, y: 1001 },
    { x: 100, y: 100 },
  ]) {
    await assert.rejects(grade(position), /分区序号或落笔坐标无效/);
  }
  await assert.rejects(
    gradeDailyPage({
      ...options,
      fetcher: async () => chatResponse(blank, 'mismatch'),
    }),
    { code: 'LAYOUT_MISMATCH' },
  );
});

test('分区请求拒绝无效边界、间断、越界、替换图、无效方案及原生 Decisions 的分区注入', async () => {
  let calls = 0;
  const reject = (extra) =>
    assert.rejects(
      gradeDailyPage({
        ...options,
        ...extra,
        fetcher: async () => {
          calls++;
          return chatResponse();
        },
      }),
      { statusCode: 400 },
    );
  const [a, b] = page.sections;
  for (const sections of [
    [a],
    [b, a],
    [a, b, a, b, a],
    [a, { ...b, top: 251, bottom: 451 }],
    [a, { ...b, right: 601 }],
    [a, { ...b, bottom: 409 }],
    [a, { ...b, image: 'https://example.invalid/a.jpg' }],
  ]) {
    await reject({ image: { ...page, sections } });
  }
  await reject({ image: { ...page, height: 409 } });
  await reject({ visionStrategy: 'invalid' });
  await reject({ providerConfig: google, visionStrategy: TRANSCRIBE_FIRST });
  assert.equal(calls, 0);
});

test('不支持推理参数或 JSON 模式的兼容接口只收到一次尝试，不能隐式重发、增加费用', async () => {
  for (const profile of [DEEPSEEK_PRESET, OPENROUTER_PRESET]) {
    let calls = 0;
    await assert.rejects(
      gradeDailyPage({
        ...options,
        providerConfig: compatible(profile),
        image: page.sections[0].image,
        fetcher: async (_, init) => {
          calls++;
          const body = JSON.parse(init.body);
          assert.equal(body.reasoning_effort, 'low');
          assert.equal(body.messages[1].content.length, 2);
          assert.doesNotMatch(body.messages[0].content, /按空号去重/);
          return Response.json(
            {
              error: {
                message: 'unsupported reasoning_effort or response_format',
              },
            },
            { status: 400 },
          );
        },
      }),
      /400/,
    );
    assert.equal(calls, 1);
  }
});

test('纯生成式 Google 按模型低档推理并合并分区，原生 Decisions 的整页复核保留原提示与字段', async () => {
  for (const [id, thinkingConfig] of [
    ['gemini-4-hydrogen', { thinkingLevel: 'LOW' }],
    ['gemini-2.5-flash', { thinkingBudget: 512 }],
  ]) {
    const requests = [];
    await gradeDailyPage({
      ...options,
      providerConfig: {
        ...google,
        googleModels: { decision: id, review: id, carbon: id },
      },
      visionStrategy: TRANSCRIBE_FIRST,
      fetcher: async (url, init) => {
        assert.ok(url.endsWith('/' + id + ':generateContent'));
        requests.push(JSON.parse(init.body));
        return googleResponse();
      },
    });
    assert.equal(requests.length, 1);
    const [body] = requests;
    assert.deepEqual(body.generationConfig.thinkingConfig, thinkingConfig);
    assert.equal(body.contents[0].parts.length, 5);
    assert.equal(
      body.contents[0].parts[4].inlineData.data,
      page.sections[1].image.split(',')[1],
    );
    assert.match(body.systemInstruction.parts[0].text, /禁止用答案纠正或补全/);
    assert.deepEqual(
      body.generationConfig.responseSchema.properties.blanks.items.required,
      ['id', 'transcription', 'score', 'reason'],
    );
  }
  const native = [];
  for (const visionStrategy of [undefined, TRANSCRIBE_FIRST]) {
    await gradeDailyPage({
      ...options,
      visionStrategy,
      image: page.sections[0].image,
      providerConfig: google,
      reviewHint: '仅复核指定空号',
      fetcher: async (_, init) => {
        native.push(JSON.parse(init.body));
        return googleResponse();
      },
    });
  }
  assert.deepEqual(native[0], native[1]);
  assert.equal(native[0].contents[0].parts.length, 2);
  assert.match(native[0].systemInstruction.parts[0].text, /仅复核指定空号$/);
  assert.deepEqual(
    native[0].generationConfig.responseSchema.properties.blanks.items.required,
    ['id', 'score', 'transcription', 'reason'],
  );
});
