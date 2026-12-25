import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDesktopServer } from '../../server.mjs';

export const ONE_PX_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
export const ONE_PX_PNG = Buffer.from(ONE_PX_PNG_BASE64, 'base64');

export const LEGACY_RECORDS_FIXTURE_PATH = new URL(
  '../fixtures/legacy-grade-records.json',
  import.meta.url,
);

export function readLegacyRecordsFixture() {
  return JSON.parse(readFileSync(LEGACY_RECORDS_FIXTURE_PATH, 'utf8'));
}

/**
 * Creates isolated temp folders with synthetic papers:
 * - dirA/卷1.jpg (q1), dirB/卷1.jpg (q1) — same filename, different directories
 * - dirA/卷2.jpg and dirA/卷10.jpg — natural sort pair checks
 */
export async function createScanFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-synth-scans-'));
  const dirA = path.join(root, 'A班');
  const dirB = path.join(root, 'B班');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });

  await writeFile(path.join(dirA, '卷1.jpg'), ONE_PX_PNG);
  await writeFile(path.join(dirA, '卷2.jpg'), ONE_PX_PNG);
  await writeFile(path.join(dirA, '卷10.jpg'), ONE_PX_PNG);
  await writeFile(path.join(dirB, '卷1.jpg'), ONE_PX_PNG);

  const baseTime = 1_700_000_000_000;
  const mtime = {};
  for (const [dir, name] of [
    [dirA, '卷1.jpg'],
    [dirA, '卷2.jpg'],
    [dirA, '卷10.jpg'],
    [dirB, '卷1.jpg'],
  ]) {
    mtime[`${dir}/${name}`] = Math.floor((await stat(path.join(dir, name))).mtimeMs);
  }
  void baseTime;

  if (t?.after) {
    t.after(async () => {
      await rm(root, { recursive: true, force: true });
    });
  }

  return { root, dirA, dirB, mtime };
}

export function makeSyntheticQuestion(id = 'q1', overrides = {}) {
  return {
    id,
    question: id.replace(/^q/, '') || '1',
    title: `第${id.replace(/^q/, '') || '1'}题`,
    maxScore: 3,
    scoreStep: 0.5,
    box: { x: 0.1, y: 0.1, w: 0.8, h: 0.12 },
    ...overrides,
  };
}

/**
 * Three records exercising manual 0, unresolved null, and stale mtime:
 * - q1 manual 0 (manualScore: 0, score: 2.5)
 * - q2 null score (status: 'review' / unresolved)
 * - stale record with mismatched mtimeMs
 */
export function makeSyntheticRecordSet(fileName = '卷1.jpg', currentMtimeMs = 1700000100000) {
  const q1 = makeSyntheticQuestion('q1');
  const q2 = makeSyntheticQuestion('q2', { question: '2', maxScore: 4 });
  return {
    manualZeroRecord: {
      fileName,
      mtimeMs: currentMtimeMs,
      templateId: 'tpl_synth',
      questions: [q1],
      results: [{ ...q1, score: 2.5, manualScore: 0, status: 'done', shortReason: '人工0分' }],
    },
    nullScoreRecord: {
      fileName,
      mtimeMs: currentMtimeMs,
      templateId: 'tpl_synth',
      questions: [q2],
      results: [{ ...q2, score: null, manualScore: null, status: 'review', shortReason: '待核' }],
    },
    staleRecord: {
      fileName,
      mtimeMs: currentMtimeMs - 60_000,
      templateId: 'tpl_synth',
      questions: [q1],
      results: [{ ...q1, score: 3, manualScore: null, status: 'done' }],
    },
  };
}

/**
 * A mock fetcher that NEVER touches the network: unknown URLs throw loudly.
 */
export function createMockFetcher(handler) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const urlStr = String(url);
    calls.push({ url: urlStr, init });
    if (handler) {
      const custom = await handler(urlStr, init);
      if (custom !== undefined) return custom;
    }
    if (urlStr.endsWith('/decisions')) {
      return {
        ok: true,
        json: async () => ({
          answers: {
            grade: {
              type: 'choice',
              choice: 'score_3',
              confidence: 0.95,
              probabilities: { score_0: 0.02, score_1: 0.01, score_2: 0.01, score_3: 0.95, review: 0.01 },
            },
          },
        }),
      };
    }
    if (urlStr.includes('generativelanguage') || urlStr.includes('hydrogen') || urlStr.includes('chat/completions')) {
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
                      grade: 'score_3',
                      legible: true,
                      answerAreaComplete: true,
                      cropAffectsScore: false,
                      cropReason: '',
                      zeroBasis: 'none',
                      confidence: 0.95,
                      transcription: 'F=ma',
                      reason: '模拟评分正确',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    }
    throw new Error(`Unexpected fetch in mockFetcher (no real network allowed): ${urlStr}`);
  };
  fetcher.calls = calls;
  return fetcher;
}

/**
 * Strict factory for isolated desktop server tests.
 * Never falls back to project DATA_DIR or real global fetch.
 */
export async function createIsolatedServer({
  dataDir,
  fetcher = createMockFetcher(),
  folderPicker = async () => ({ cancelled: true }),
} = {}) {
  if (!dataDir || typeof dataDir !== 'string') {
    throw new Error('createIsolatedServer requires an explicit temp dataDir');
  }
  if (!path.resolve(dataDir).startsWith(path.resolve(os.tmpdir()))) {
    throw new Error(`Refusing non-temp dataDir: ${dataDir}`);
  }
  await mkdir(dataDir, { recursive: true });
  const app = createDesktopServer({ dataDir, fetcher, folderPicker });
  const addr = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    app,
    base,
    dataDir,
    fetcher,
    async close() {
      await app.close();
    },
  };
}
