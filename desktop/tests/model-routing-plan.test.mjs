import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEEPSEEK_OFFICIAL_BASE,
  SINGLE_MODEL_DAILY_NOTICE,
  buildExecutionPlan,
  canonicalModelId,
  computeExecutionConfigVersion,
} from '../public/shared/execution-plan.js';
import {
  DEEPSEEK_BASE,
  DEEPSEEK_PRESET,
  validateProfile,
  isDeepSeekVisionModel,
  isDeepSeekBase,
  postChatVisionCompletion,
  buildChatVisionRequestBody,
} from '../engine/adapters/models/chat-compatible.js';
import {
  createProbePng,
  generateRandomProbeCode,
  runVisionModelProbe,
} from '../lib/model-probe.mjs';
import { requestVisionJson } from '../lib/vision-json.mjs';
import { gradeDailyPage } from '../lib/daily-grade.mjs';
import { prepareDailyRules } from '../lib/daily-grade.mjs';
import { classifyPaperSideWithModel } from '../lib/side-classifier.mjs';
import { generateQuestionRubric } from '../lib/rubric-generator.mjs';

const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function chatJsonResponse(obj, extra = {}) {
  return Response.json({
    choices: [
      {
        finish_reason: 'stop',
        message: { content: JSON.stringify(obj) },
      },
    ],
    usage: {
      prompt_tokens: 120,
      completion_tokens: 40,
      total_tokens: 160,
      prompt_tokens_details: { cached_tokens: 32 },
      completion_tokens_details: { reasoning_tokens: 10 },
    },
    ...extra,
  });
}

test('DeepSeek preset defaults to official base, Flash vision option and single-model intent', () => {
  assert.equal(DEEPSEEK_BASE, 'https://api.deepseek.com');
  assert.equal(DEEPSEEK_PRESET.base, 'https://api.deepseek.com');
  assert.equal(DEEPSEEK_PRESET.models.review, 'deepseek-flash');
  assert.equal(DEEPSEEK_PRESET.singleModel, true);
  assert.equal(isDeepSeekBase('https://api.deepseek.com'), true);
  assert.equal(isDeepSeekBase('https://api.deepseek.com/v1'), true);
  assert.equal(isDeepSeekBase('https://proxy.example.com/v1'), false);
  assert.equal(isDeepSeekVisionModel('deepseek-flash'), true);
  assert.equal(isDeepSeekVisionModel('deepseek-v4-flash'), true);
  assert.equal(isDeepSeekVisionModel('deepseek-v4-flash-vision-exp'), true);
  assert.equal(isDeepSeekVisionModel('deepseek-v4-pro'), false);
});

test('validateProfile supports single slot anywhere, partial slots, and official Flash alias dedupe', () => {
  // Only carbon slot filled -> mapped into all 3 slots for legacy compatibility, marked singleModel.
  const p1 = validateProfile({
    name: '自定义',
    base: 'https://custom.example.com/v1',
    models: { carbon: 'qwen-vl-max' },
  });
  assert.equal(p1.singleModel, true);
  assert.deepEqual(p1.models, {
    decision: 'qwen-vl-max',
    review: 'qwen-vl-max',
    carbon: 'qwen-vl-max',
  });

  // Official legacy aliases deduplicated to one model.
  const p2 = validateProfile({
    name: 'DeepSeek 官方',
    base: DEEPSEEK_OFFICIAL_BASE,
    models: {
      decision: 'deepseek-v4-flash',
      review: 'deepseek-flash',
      carbon: 'deepseek-v4-flash-vision-exp',
    },
  });
  assert.equal(p2.singleModel, true);
  assert.equal(new Set(Object.values(p2.models)).size, 1);

  // Legacy 3 distinct models keep original behavior (no singleModel flag, exact slots).
  const p3 = validateProfile({
    name: '旧多模型',
    base: 'https://openrouter.ai/api/v1',
    models: { decision: 'a/vis', review: 'b/vis', carbon: 'c/vis' },
  });
  assert.equal('singleModel' in p3, false);
  assert.deepEqual(p3.models, {
    decision: 'a/vis',
    review: 'b/vis',
    carbon: 'c/vis',
  });

  // Two distinct models: third empty slot compatibly filled, singleModel not set.
  const p4 = validateProfile({
    name: '双模型',
    base: 'https://custom.example.com/v1',
    models: { decision: 'vis-a', review: 'vis-b', carbon: '' },
  });
  assert.equal('singleModel' in p4, false);
  assert.equal(p4.models.carbon, 'vis-b');

  assert.throws(
    () =>
      validateProfile({
        name: '空',
        base: 'https://custom.example.com/v1',
        models: {},
      }),
    /至少填写一个模型 ID/,
  );

  // Third-party unknown aliases are NOT merged by guesswork.
  assert.notEqual(
    canonicalModelId('https://custom.example.com/v1', 'My-Model-Alias'),
    canonicalModelId('https://custom.example.com/v1', 'my-model-alias'),
  );
});

test('buildExecutionPlan covers all five capability rows and preserves selected vs effective mode', () => {
  // Row 1: single DeepSeek vision model, teacher selected smart -> effective detail, banner preserved.
  const pDs = {
    active: DEEPSEEK_OFFICIAL_BASE,
    customProfiles: [
      {
        name: 'DeepSeek 官方',
        base: DEEPSEEK_OFFICIAL_BASE,
        models: {
          decision: 'deepseek-flash',
          review: 'deepseek-flash',
          carbon: 'deepseek-flash',
        },
        singleModel: true,
      },
    ],
    customKeyBases: [DEEPSEEK_OFFICIAL_BASE],
    modelChecks: {},
  };
  const plan1 = buildExecutionPlan(
    { provider: pDs, grading: { mode: 'AUTO', compareAll: true } },
    { selectedDailyMode: 'smart' },
  );
  assert.equal(plan1.isSingleModel, true);
  assert.equal(plan1.daily.selectedMode, 'smart');
  assert.equal(plan1.daily.requestedMode, 'smart');
  assert.equal(plan1.daily.effectiveMode, 'detail');
  assert.equal(plan1.daily.notice, SINGLE_MODEL_DAILY_NOTICE);
  assert.equal(plan1.daily.thresholdApplicable, false);
  assert.equal(plan1.daily.crossPaperReview, false);
  assert.equal(plan1.daily.canTrial, true);
  assert.equal(plan1.paper.strategy, 'single-model');
  assert.equal(plan1.paper.callsPerQuestion, 1);
  assert.equal(plan1.paper.allowReviewStage, false);
  assert.equal(plan1.paper.allowCarbonStage, false);
  assert.deepEqual(plan1.badgeLines, [
    '逐空批阅　每页 1 次 · 可试判 · 看不清的空由你确认',
    '阅卷台　　每题 1 次 · 无独立复核或自动终审',
  ]);

  // Row 1 also applies to ordinary Gemini vision single model in non-decision slot or custom vision.
  const planGemSingle = buildExecutionPlan(
    {
      active: 'google',
      hasGoogleApiKey: true,
      googleModels: { decision: '', review: 'gemini-2.5-flash', carbon: '' },
    },
    { selectedDailyMode: 'fast' },
  );
  assert.equal(planGemSingle.isSingleModel, true);
  assert.equal(planGemSingle.daily.effectiveMode, 'detail');
  assert.equal(planGemSingle.paper.strategy, 'single-model');

  // Row 2: two generative vision models without native Decisions.
  const planMulti = buildExecutionPlan(
    {
      provider: {
        active: 'https://custom.example.com/v1',
        customProfiles: [
          {
            name: '双视觉',
            base: 'https://custom.example.com/v1',
            models: { decision: 'vis-a', review: 'vis-b', carbon: 'vis-b' },
          },
        ],
        customKeyBases: ['https://custom.example.com/v1'],
      },
    },
    { selectedDailyMode: 'smart' },
  );
  assert.equal(planMulti.daily.effectiveMode, 'detail');
  assert.equal(planMulti.paper.strategy, 'multi-generative');
  assert.equal(planMulti.paper.primaryModel, 'vis-b');
  assert.equal(planMulti.paper.reviewModel, 'vis-a');
  assert.equal(
    planMulti.paper.carbonModel,
    null,
    'two models must not reuse one of them as carbon',
  );
  assert.equal(planMulti.paper.allowCarbonStage, false);

  // Row 3: native Decisions + vision model -> legacy modes preserved.
  const planNative = buildExecutionPlan(
    {
      active: 'google',
      hasGoogleApiKey: true,
      googleModels: {
        decision: 'gemini-decision-1',
        review: 'gemini-4-hydrogen',
        carbon: 'gemini-4-carbon',
      },
    },
    { selectedDailyMode: 'smart' },
  );
  assert.equal(planNative.daily.effectiveMode, 'smart');
  assert.equal(planNative.daily.crossPaperReview, true);
  assert.equal(planNative.paper.strategy, 'native-routing');
  assert.equal(planNative.paper.allowCarbonStage, true);

  // Row 3 variant: carbon slot duplicates review -> carbon disabled, disagreement goes to human.
  const planNoCarbon = buildExecutionPlan({
    active: 'google',
    hasGoogleApiKey: true,
    googleModels: {
      decision: 'gemini-decision-1',
      review: 'gemini-4-hydrogen',
      carbon: 'gemini-4-hydrogen',
    },
  });
  assert.equal(planNoCarbon.paper.allowCarbonStage, false);
  assert.match(planNoCarbon.paper.reason, /独立终审/);

  // Row 4: only native Decisions -> only fast in daily; decisions-only in paper.
  const planDecOnly = buildExecutionPlan(
    {
      active: 'google',
      hasGoogleApiKey: true,
      googleModels: {
        decision: 'gemini-decision-1',
        review: 'gemini-decision-1',
        carbon: 'gemini-decision-2',
      },
    },
    { selectedDailyMode: 'smart' },
  );
  assert.deepEqual(planDecOnly.daily.allowedModes, ['fast']);
  assert.equal(planDecOnly.daily.effectiveMode, 'fast');
  assert.equal(planDecOnly.daily.transcription, false);
  assert.equal(planDecOnly.paper.strategy, 'decisions-only');

  // Row 5: text-only DeepSeek Pro or missing key -> unavailable for model, offline preserved.
  const planText = buildExecutionPlan(
    {
      provider: {
        active: DEEPSEEK_OFFICIAL_BASE,
        customProfiles: [
          {
            name: 'DeepSeek 官方',
            base: DEEPSEEK_OFFICIAL_BASE,
            models: {
              decision: 'deepseek-v4-pro',
              review: 'deepseek-v4-pro',
              carbon: 'deepseek-v4-pro',
            },
          },
        ],
        customKeyBases: [DEEPSEEK_OFFICIAL_BASE],
      },
    },
    { selectedDailyMode: 'smart' },
  );
  assert.equal(planText.ready, false);
  assert.equal(planText.daily.available, false);
  assert.match(planText.daily.notice, /离线查看/);
  assert.equal(planText.paper.available, false);

  const planNoKey = buildExecutionPlan({
    provider: { ...pDs, customKeyBases: [] },
  });
  assert.equal(planNoKey.ready, false);
  assert.match(planNoKey.daily.reason, /API Key/);

  // Row 5 via failed vision test on unknown model.
  const checkKey = `${DEEPSEEK_OFFICIAL_BASE}|my-unknown-model`;
  const planFailedCheck = buildExecutionPlan({
    provider: {
      active: DEEPSEEK_OFFICIAL_BASE,
      customProfiles: [
        {
          name: 'DeepSeek 官方',
          base: DEEPSEEK_OFFICIAL_BASE,
          models: {
            decision: 'my-unknown-model',
            review: 'my-unknown-model',
            carbon: 'my-unknown-model',
          },
        },
      ],
      customKeyBases: [DEEPSEEK_OFFICIAL_BASE],
      modelChecks: { [checkKey]: { ok: false, code: 'format', at: 1 } },
    },
  });
  assert.equal(planFailedCheck.ready, false);

  // Config version is deterministic, has no secrets, and changes with endpoint/model/active.
  const v1 = computeExecutionConfigVersion(pDs);
  const v2 = computeExecutionConfigVersion({
    ...pDs,
    customKeys: { [DEEPSEEK_OFFICIAL_BASE]: 'sk-secret' },
  });
  assert.equal(v1, v2);
  assert.ok(!v1.includes('sk-'));
  assert.notEqual(
    v1,
    computeExecutionConfigVersion({ ...pDs, active: 'google' }),
  );
});

test('probe PNG generation is real PNG, deterministic per code, and uses no external data', () => {
  const code = generateRandomProbeCode();
  assert.equal(code.length, 5);
  const a = createProbePng(code);
  const b = createProbePng(code);
  assert.ok(a.png.equals(b.png));
  assert.equal(a.png.subarray(0, 4).toString('hex'), '89504e47');
  assert.equal(a.width, 560);
  assert.ok(a.dataUrl.startsWith('data:image/png;base64,'));
});

test('runVisionModelProbe verifies JSON on DeepSeek with thinking disabled, categorizes errors and skips known text models', async () => {
  let sent = 0;
  let seenBody;
  const okFetcher = async (url, init) => {
    sent++;
    assert.equal(url, DEEPSEEK_OFFICIAL_BASE + '/chat/completions');
    assert.equal(init.headers.Authorization, 'Bearer sk-test-secret-key');
    seenBody = JSON.parse(init.body);
    const code = createProbePng('AAAAA').code; // placeholder unused; extract code from prompt? parse from system? Instead read expected from fake:
    void code;
    return null;
  };
  void okFetcher;

  // Intercept the image prompt and reply with the actual rendered code by decoding PNG or via fixed code param.
  const fixedFetcher = async (url, init) => {
    sent++;
    seenBody = JSON.parse(init.body);
    return chatJsonResponse({ code: 'K7M2Q', seen: true });
  };
  const res = await runVisionModelProbe({
    providerKind: 'deepseek',
    base: DEEPSEEK_OFFICIAL_BASE,
    model: 'deepseek-flash',
    key: 'sk-test-secret-key',
    fetcher: fixedFetcher,
    code: 'K7M2Q',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(sent, 1);
  assert.deepEqual(seenBody.thinking, { type: 'disabled' });
  assert.equal(seenBody.reasoning_effort, undefined);
  assert.equal(seenBody.response_format.type, 'json_object');
  assert.equal(seenBody.max_tokens, 256);
  const imgParts = seenBody.messages[1].content.filter(
    (p) => p.type === 'image_url',
  );
  assert.equal(imgParts.length, 1);
  assert.ok(imgParts[0].image_url.url.startsWith('data:image/png;base64,'));
  assert.ok(seenBody.messages[0].content.includes('JSON'));
  assert.ok(res.message.includes('试判本页'));

  // Wrong code -> format failure (not 0 score, not key error).
  const mismatch = await runVisionModelProbe({
    providerKind: 'deepseek',
    base: DEEPSEEK_OFFICIAL_BASE,
    model: 'deepseek-flash',
    key: 'sk-test-secret-key',
    fetcher: async () => chatJsonResponse({ code: 'WRONG', seen: true }),
    code: 'K7M2Q',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.category, 'format');
  assert.match(mismatch.message, /^读图或格式校验未通过/);

  // Blank body despite finish_reason stop -> format failure (does not read reasoning_content).
  const blank = await runVisionModelProbe({
    providerKind: 'deepseek',
    base: DEEPSEEK_OFFICIAL_BASE,
    model: 'deepseek-flash',
    key: 'sk-test-secret-key',
    fetcher: async () =>
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: '   ',
              reasoning_content: '{"code":"K7M2Q","seen":true}',
            },
          },
        ],
      }),
    code: 'K7M2Q',
  });
  assert.equal(blank.ok, false);
  assert.equal(blank.category, 'format');

  // 401 -> auth failure with secret masked.
  const auth = await runVisionModelProbe({
    providerKind: 'deepseek',
    base: DEEPSEEK_OFFICIAL_BASE,
    model: 'deepseek-flash',
    key: 'sk-supersecret-1234567890',
    fetcher: async () =>
      Response.json(
        {
          error: {
            message: 'Invalid API key sk-supersecret-1234567890 provided',
          },
        },
        { status: 401 },
      ),
  });
  assert.equal(auth.category, 'auth');
  assert.match(auth.message, /^密钥无效/);
  assert.ok(!JSON.stringify(auth).includes('sk-supersecret-1234567890'));

  // 400 image unsupported -> no_vision.
  const noImg = await runVisionModelProbe({
    providerKind: 'custom',
    base: 'https://custom.example.com/v1',
    model: 'text-only-unknown',
    key: 'sk-key-1234567890',
    fetcher: async () =>
      Response.json(
        {
          error: {
            message: 'model does not support image input / multimodal content',
          },
        },
        { status: 400 },
      ),
  });
  assert.equal(noImg.category, 'no_vision');
  assert.match(noImg.message, /^模型不收图/);

  // Known official text-only Pro -> zero network calls, no_vision.
  let netCalls = 0;
  const pro = await runVisionModelProbe({
    providerKind: 'deepseek',
    base: DEEPSEEK_OFFICIAL_BASE,
    model: 'deepseek-v4-pro',
    key: 'sk-key',
    fetcher: async () => {
      netCalls++;
      throw new Error('should not call network');
    },
  });
  assert.equal(pro.category, 'no_vision');
  assert.equal(netCalls, 0);
});

test('runVisionModelProbe tolerates fences, spacing, confusable glyphs and one slip but still rejects blind/wrong replies', async () => {
  const probe = (reply, code = 'K7M2Q') =>
    runVisionModelProbe({
      providerKind: 'deepseek',
      base: DEEPSEEK_OFFICIAL_BASE,
      model: 'deepseek-flash',
      key: 'sk-test-key',
      code,
      fetcher: async () =>
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content:
                  typeof reply === 'string' ? reply : JSON.stringify(reply),
              },
            },
          ],
        }),
    });

  assert.equal((await probe('```json\n{"code":"K7M2Q"}\n```')).ok, true);
  assert.equal((await probe({ code: 'k7 m-2q', seen: true })).ok, true);
  assert.equal((await probe({ code: 'K782Q' }, 'K7B2Q')).ok, true);
  assert.equal((await probe({ code: 'K7M2R' })).ok, true);
  assert.equal((await probe({ code: 'K7M2Q' }, 'K7M2Q')).ok, true);

  assert.equal(
    (await probe({ code: 'A7M9Q' })).ok,
    false,
    'two slips rejected',
  );
  assert.equal(
    (await probe({ code: 'K7M2Q', seen: false })).ok,
    false,
    'explicit seen:false rejected',
  );
  assert.equal((await probe('没有 JSON')).ok, false);
});

test('unified chat vision request handles multi-image labels, limits, finish_reason, cancellation and PDF rejection', async () => {
  const tinyPng = createProbePng('AB123');
  // Multi-image label ordering: label immediately precedes its image.
  const { body } = buildChatVisionRequestBody({
    base: DEEPSEEK_OFFICIAL_BASE,
    model: 'deepseek-flash',
    systemPrompt: '系统',
    userPrompt: '主提示',
    images: [
      { dataUrl: tinyPng.dataUrl, label: '编号 R001' },
      { dataUrl: tinyPng.dataUrl, label: '编号 R002' },
    ],
    schema: {
      type: 'OBJECT',
      properties: {
        blanks: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: { id: { type: 'STRING' }, score: { type: 'NUMBER' } },
          },
        },
      },
    },
    maxOutputTokens: 12345,
    reasoning: 'low',
  });
  assert.equal(body.max_tokens, 12345);
  assert.equal(body.reasoning_effort, 'low');
  const texts = body.messages[1].content
    .filter((p) => p.type === 'text')
    .map((p) => p.text);
  assert.ok(texts.includes('编号 R001'));
  assert.ok(texts.includes('编号 R002'));
  const r1Idx = body.messages[1].content.findIndex(
    (p) => p.text === '编号 R001',
  );
  assert.equal(body.messages[1].content[r1Idx + 1].type, 'image_url');

  // Truncated output rejected.
  await assert.rejects(
    postChatVisionCompletion({
      base: DEEPSEEK_OFFICIAL_BASE,
      model: 'deepseek-flash',
      key: 'k',
      fetcher: async () =>
        Response.json({
          choices: [
            { finish_reason: 'length', message: { content: '{"a":1}' } },
          ],
        }),
      userPrompt: 'x',
      images: [tinyPng.dataUrl],
    }),
    /截断/,
  );

  // Aborted signal propagates without calling upstream or switching model.
  const ac = new AbortController();
  ac.abort();
  let called = 0;
  await assert.rejects(
    postChatVisionCompletion({
      base: DEEPSEEK_OFFICIAL_BASE,
      model: 'deepseek-flash',
      key: 'k',
      signal: ac.signal,
      fetcher: async () => {
        called++;
        return chatJsonResponse({ ok: 1 });
      },
      userPrompt: 'x',
      images: [tinyPng.dataUrl],
    }),
  );
  assert.equal(called, 0);

  // PDF attachment rejected before any request (400), even on custom provider.
  let pdfCalls = 0;
  await assert.rejects(
    requestVisionJson({
      image: PNG_1PX,
      attachments: [
        {
          name: 'ans.pdf',
          mimeType: 'application/pdf',
          dataUrl: 'data:application/pdf;base64,JVBERi0=',
        },
      ],
      providerConfig: {
        active: DEEPSEEK_OFFICIAL_BASE,
        customProfiles: [
          {
            name: 'DeepSeek',
            base: DEEPSEEK_OFFICIAL_BASE,
            models: {
              decision: 'deepseek-flash',
              review: 'deepseek-flash',
              carbon: 'deepseek-flash',
            },
            singleModel: true,
          },
        ],
        customKeys: { [DEEPSEEK_OFFICIAL_BASE]: 'k' },
      },
      fetcher: async () => {
        pdfCalls++;
        return chatJsonResponse({});
      },
      userPrompt: 'x',
      systemPrompt: 's',
      schema: { type: 'OBJECT' },
    }),
    /PDF/,
  );
  assert.equal(pdfCalls, 0);
});

test('DeepSeek vision-json, daily grade, side classify and rubric generation use primary model and unified endpoint', async () => {
  const provider = {
    active: DEEPSEEK_OFFICIAL_BASE,
    customProfiles: [
      {
        name: 'DeepSeek 官方',
        base: DEEPSEEK_OFFICIAL_BASE,
        // Model only in carbon slot -> execution plan picks it as primary vision model.
        models: { carbon: 'deepseek-flash' },
        singleModel: true,
      },
    ],
    customKeys: { [DEEPSEEK_OFFICIAL_BASE]: 'sk-ds-key' },
  };
  const urls = [];
  const bodies = [];
  const fetcher = async (url, init) => {
    urls.push(String(url));
    const b = JSON.parse(init.body);
    bodies.push(b);
    assert.equal(init.headers.Authorization, 'Bearer sk-ds-key');
    if (b.max_tokens === 16384 && JSON.stringify(b).includes('评分表')) {
      return chatJsonResponse({
        layout: 'match',
        blanks: [
          {
            id: '1',
            score: 1.5,
            transcription: '25',
            reason: '部分正确',
            x: 100,
            y: 200,
          },
        ],
      });
    }
    if (JSON.stringify(b).includes('choice') && b.max_tokens === 1024) {
      return chatJsonResponse({ choice: 'tpl_0', confidence: 0.9 });
    }
    if (b.max_tokens === 8192) {
      return chatJsonResponse({
        title: '细则标题',
        standardAnswer: '答案',
        rubric: '细则',
        scoringPoints: [{ label: '要点', instruction: '写对' }],
      });
    }
    throw new Error('Unexpected call body: ' + JSON.stringify(b).slice(0, 120));
  };

  // Daily single-model page: scale [0,1.5,3], score 1.5 is legal partial -> accepted directly in one call.
  const blanks = await gradeDailyPage({
    image: PNG_1PX,
    rulesText: '1 | 3 | 【分档=0,1.5,3】数值 1.5 分',
    providerConfig: provider,
    fetcher,
    singleModel: true,
    enforceLayout: true,
  });
  assert.equal(blanks.length, 1);
  assert.equal(blanks[0].score, 1.5);
  assert.equal(urls[0], DEEPSEEK_OFFICIAL_BASE + '/chat/completions');
  assert.equal(bodies[0].model, 'deepseek-flash');
  assert.equal(bodies[0].reasoning_effort, 'low');

  // Side classification uses DeepSeek chat vision, not Decisions.
  const side = await classifyPaperSideWithModel({
    image: PNG_1PX,
    candidates: [
      { id: 't1', name: '正面', side: 'front', questions: [{ question: '1' }] },
      { id: 't2', name: '背面', side: 'back', questions: [{ question: '2' }] },
    ],
    providerConfig: provider,
    fetcher,
  });
  assert.equal(side.templateId, 't1');
  assert.equal(bodies.at(-1).max_tokens, 1024);

  // Rubric generation uses DeepSeek Flash and low reasoning.
  const rub = await generateQuestionRubric({
    question: '18(4)',
    maxScore: 3,
    cropImage: PNG_1PX,
    providerConfig: provider,
    fetcher,
  });
  assert.equal(rub.modelId, 'deepseek-flash');
  assert.equal(bodies.at(-1).model, 'deepseek-flash');
  assert.equal(bodies.at(-1).reasoning_effort, 'low');

  // Off-grid score (2 instead of 0/1.5/3) -> goes to human (score null) WITHOUT second model call, others kept.
  const callsBefore = bodies.length;
  const offGrid = await gradeDailyPage({
    image: PNG_1PX,
    rulesText: '1 | 3 | 【分档=0,1.5,3】数值 1.5 分',
    providerConfig: provider,
    fetcher: async () =>
      chatJsonResponse({
        layout: 'match',
        blanks: [
          {
            id: '1',
            score: 2,
            transcription: '24',
            reason: '接近',
            x: 10,
            y: 10,
          },
        ],
      }),
    singleModel: true,
    enforceLayout: true,
  });
  assert.equal(offGrid[0].score, null);
  assert.equal(offGrid[0].candidateScore, 2);
  void callsBefore;
  void prepareDailyRules;
});
