import { TASK as CHEMISTRY_18_4_TASK } from '../../engine/task-packs/chemistry-18-4/index.js';
import { sanitizeTemplate } from './normalize.mjs';

export function createDefaultTemplates() {
  return [
    {
      id: 'tpl-chemistry-18-sample',
      name: '化学第 18 题三小问（演示模板）',
      description: '对应目录文档中的化学 18(3)~(5) 示例，其中 18(4) 直接复用项目现有专用阅卷包。',
      aspectRatio: 0.707,
      updatedAt: new Date().toISOString(),
      questions: [
        {
          id: 'q-18-3',
          question: '18(3)',
          title: '高锰酸钾制备方程式',
          maxScore: 2,
          scoreStep: 1,
          taskPackId: '',
          box: { x: 0.06, y: 0.12, w: 0.88, h: 0.24 },
          rubric:
            '18（3）满分 2 分。标准方程式：Cl₂ + 2K₂MnO₄ = 2KMnO₄ + 2KCl。反应物和生成物化学式及方向正确得 1 分，配平正确再得 1 分。等号或箭头均接受，气体/沉淀符号不作要求。化学式错误直接得 0 分。',
          scoringPoints: [
            {
              id: 'equation',
              label: '化学式',
              instruction: '反应物与生成物化学式及方向是否正确？',
            },
            {
              id: 'balance',
              label: '配平',
              requires: 'equation',
              instruction: '化学方程式系数配平是否正确？',
            },
          ],
        },
        {
          id: 'q-18-4',
          question: '18(4)',
          title: '氯气与氢氧化钠（方程式与双线桥）',
          maxScore: 3,
          scoreStep: 1,
          taskPackId: 'chemistry-18-4',
          box: { x: 0.06, y: 0.39, w: 0.88, h: 0.3 },
          rubric: CHEMISTRY_18_4_TASK.rubric,
          scoringPoints: CHEMISTRY_18_4_TASK.scoringPoints.map((p) => ({ ...p })),
        },
        {
          id: 'q-18-5',
          question: '18(5)',
          title: '除杂装置改进',
          maxScore: 2,
          scoreStep: 1,
          taskPackId: '',
          box: { x: 0.06, y: 0.72, w: 0.88, h: 0.22 },
          rubric:
            '18（5）满分 2 分。标准答案：在装置 A、B 之间加装一个盛有饱和食盐水的洗气瓶。答出在 A、B 间加装洗气/除杂装置得 1 分，明确写出“饱和食盐水”（或饱和 NaCl 溶液）得 1 分。',
          scoringPoints: [
            {
              id: 'device',
              label: '加装装置',
              instruction: '是否答出在 A、B 之间加装洗气/除杂装置？',
            },
            {
              id: 'reagent',
              label: '饱和食盐水',
              instruction: '是否明确写出试剂为饱和食盐水或饱和 NaCl 溶液？',
            },
          ],
        },
      ],
    },
    {
      id: 'tpl-chemistry-18-4-single',
      name: '化学 18（4）单题扫描模板',
      description: '单题整页扫描件场景，直接调用现有 chemistry-18-4 题目包（0–3 分）。',
      aspectRatio: 0.707,
      updatedAt: new Date().toISOString(),
      questions: [
        {
          id: 'q-18-4-only',
          question: '18(4)',
          title: '氯气与氢氧化钠（双线桥）',
          maxScore: 3,
          scoreStep: 1,
          taskPackId: 'chemistry-18-4',
          box: { x: 0.05, y: 0.1, w: 0.9, h: 0.8 },
          rubric: CHEMISTRY_18_4_TASK.rubric,
          scoringPoints: CHEMISTRY_18_4_TASK.scoringPoints.map((p) => ({ ...p })),
        },
      ],
    },
  ];
}

export function createTemplatesStore({ templatesFile, readJson, writeJson, withFileLock }) {
  // Only call while holding withFileLock(templatesFile, ...): may persist default templates.
  async function loadTemplatesUnlocked() {
    const saved = await readJson(templatesFile, null);
    if (Array.isArray(saved) && saved.length > 0) return saved;
    const defaults = createDefaultTemplates();
    await writeJson(templatesFile, defaults);
    return defaults;
  }

  return {
    async loadTemplates() {
      return withFileLock(templatesFile, () => loadTemplatesUnlocked());
    },

    async upsertTemplate(raw) {
      const tpl = sanitizeTemplate(raw);
      return withFileLock(templatesFile, async () => {
        const list = await loadTemplatesUnlocked();
        const idx = list.findIndex((t) => t.id === tpl.id);
        if (idx >= 0) list[idx] = tpl;
        else list.unshift(tpl);
        await writeJson(templatesFile, list);
        return tpl;
      });
    },

    async deleteTemplate(id) {
      return withFileLock(templatesFile, async () => {
        const list = await loadTemplatesUnlocked();
        const next = list.filter((t) => t.id !== id);
        if (next.length === list.length) return false;
        await writeJson(templatesFile, next);
        return true;
      });
    },
  };
}
