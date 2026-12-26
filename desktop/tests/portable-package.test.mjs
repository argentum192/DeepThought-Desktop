import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  collectWhitelistFiles,
  assertWhitelistClean,
  findForbiddenReason,
} from "../../scripts/desktop-whitelist.mjs";
import {
  createZipBuffer,
  readZipEntriesBuffer,
  extractZipToDirectory,
  createZipFromFiles,
} from "../../scripts/lib/zip-codec.mjs";
import { auditZipAgainstManifest } from "../../scripts/desktop-zip.mjs";
import { DESKTOP_VERSION } from "../lib/version.mjs";
import { acquirePort4318Lock } from "./helpers/port-lock.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_DIR, "..");
const RELEASE_DIR = path.join(REPO_ROOT, "release");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "build-desktop-win.ps1");
const RUNTIME_MANIFEST_PATH = path.join(
  DESKTOP_DIR,
  "windows",
  "runtime-manifest.json",
);
const SYSTEM32 = path.join(process.env.SystemRoot || "C:\\Windows", "System32");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function isPortFree(port = 4318) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: "127.0.0.1",
        port,
        path: "/api/health",
        timeout: 250,
        agent: false,
      },
      (res) => {
        res.resume();
        resolve(false);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", (e) => resolve(e?.code === "ECONNREFUSED"));
  });
}

test("W06 whitelist includes runtime code + exact src closure and rejects secrets/data/Linux scripts", () => {
  const files = collectWhitelistFiles();
  assert.ok(files.includes("desktop/server.mjs"));
  assert.ok(files.includes("desktop/public/app.js"));
  assert.ok(files.includes("desktop/public/grading/record-writer.js"));
  assert.ok(files.includes("desktop/public/queue/session.js"));
  assert.ok(files.includes("desktop/samples/chemistry-page.png"));
  assert.ok(files.includes("desktop/samples/handwritten-1.png"));
  assert.ok(files.includes("desktop/samples/handwritten-2.png"));
  assert.ok(
    files.includes("desktop/engine/task-packs/chemistry-18-4/index.js"),
  );
  assert.ok(
    files.includes("desktop/engine/adapters/models/chat-compatible.js"),
  );
  assert.ok(files.includes("desktop/engine/policy/routing.js"));
  assert.doesNotThrow(() => assertWhitelistClean(files));

  const bad = [
    "desktop/data/config.json",
    "desktop/data/history.json.bak",
    "tests/fixtures/handwritten-1.png",
    "文档/4c05adc8751706adeab1989fa086da5d.jpg",
    "文档/gemini-test-keys.env",
    "desktop/start-wsl.sh",
    "scripts/foo.sh",
    ".env",
    ".env.local",
    "gemini-grader.pem",
    "server.key",
    "DeepThought-V1.0.0.crx",
    "grade-records-rescue.json",
    "node_modules/prettier/index.js",
    "../outside.txt",
    "build/launcher/PaperGrader.exe",
  ];
  for (const b of bad) {
    assert.ok(findForbiddenReason(b), `must flag forbidden path: ${b}`);
    assert.throws(() => assertWhitelistClean([b]), `must throw on ${b}`);
  }
});

test("W06 zip-codec validates CRC32, roundtrips UTF-8 names and rejects traversal/tampering", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "pg-w06-zip-"));
  try {
    const srcDir = path.join(tmp, "staging");
    await fsp.mkdir(path.join(srcDir, "中文 目录"), { recursive: true });
    await fsp.writeFile(
      path.join(srcDir, "中文 目录", "文本.txt"),
      "合成内容 12345\r\n",
      "utf8",
    );
    await fsp.writeFile(path.join(srcDir, "bin.dat"), crypto.randomBytes(4096));
    const zipPath = path.join(tmp, "test.zip");
    const r = createZipFromFiles(
      srcDir,
      ["中文 目录/文本.txt", "bin.dat"],
      zipPath,
    );
    assert.equal(r.entryCount, 2);

    const entries = readZipEntriesBuffer(await fsp.readFile(zipPath));
    assert.equal(entries.length, 2);
    const found = entries.find((e) => e.name === "中文 目录/文本.txt");
    assert.equal(found.data.toString("utf8"), "合成内容 12345\r\n");

    // Tamper compressed bytes -> inflate or CRC check must throw
    const tampered = Buffer.from(await fsp.readFile(zipPath));
    const firstLocalFnLen = tampered.readUInt16LE(26);
    const dataByteOff = 30 + firstLocalFnLen + 5;
    tampered[dataByteOff] ^= 0xff;
    assert.throws(
      () => readZipEntriesBuffer(tampered),
      "CRC/inflate detects tampered byte",
    );

    assert.throws(() =>
      createZipBuffer([{ name: "../evil.txt", data: Buffer.from("x") }]),
    );
    assert.throws(() =>
      createZipBuffer([{ name: "C:/evil.txt", data: Buffer.from("x") }]),
    );

    // Extract clean entries restores byte-identical content
    const dst = path.join(tmp, "extracted");
    const ex = extractZipToDirectory(zipPath, dst);
    assert.deepEqual(ex.files, ["bin.dat", "中文 目录/文本.txt"]);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("W06 build scripts pure ASCII, runtime manifest pinned, desktop version and lockfile consistent", () => {
  for (const rel of [
    "scripts/build-desktop-win.ps1",
    "desktop/windows/build-launcher.ps1",
  ]) {
    const buf = fs.readFileSync(path.join(REPO_ROOT, rel));
    assert.equal(
      buf.filter((x) => x > 127).length,
      0,
      `${rel} must be pure ASCII for PS 5.1`,
    );
    assert.doesNotMatch(buf.toString("ascii"), /Remove-Item|\bAdd-Type\b/);
  }

  const buildText = fs.readFileSync(BUILD_SCRIPT, "ascii");
  assert.match(buildText, /latest.*forbidden/i);
  assert.match(buildText, /runtime-manifest\.json/);
  assert.match(buildText, /SHA-256 mismatch/);
  assert.match(buildText, /desktop-whitelist\.mjs/);
  assert.match(buildText, /verify-desktop-package\.mjs/);
  assert.doesNotMatch(buildText, /pack-crx|scripts[\\/]build\.mjs/);

  const rtManifest = JSON.parse(fs.readFileSync(RUNTIME_MANIFEST_PATH, "utf8"));
  assert.notEqual(String(rtManifest.defaultVersion).toLowerCase(), "latest");
  assert.match(rtManifest.defaultVersion, /^\d+\.\d+\.\d+$/);
  const rtEntry = rtManifest.versions[rtManifest.defaultVersion];
  assert.equal(rtEntry.arch, "win-x64");
  assert.match(rtEntry.sha256, /^[0-9a-f]{64}$/);
  assert.ok(rtEntry.downloadUrl.startsWith("https://nodejs.org/dist/"));

  const pkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  );
  assert.equal(
    pkg.version,
    DESKTOP_VERSION,
    "root package.json version matches DESKTOP_VERSION",
  );
  const lock = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"),
  );
  assert.equal(lock.version, DESKTOP_VERSION, "lockfile version matches");
  assert.equal(lock.packages[""].version, DESKTOP_VERSION, "lockfile root package version matches");
  const launcher = fs.readFileSync(
    path.join(DESKTOP_DIR, "windows", "paper_grader_launcher.cpp"), "utf8",
  );
  assert.equal(
    launcher.match(/^#define PG_DESKTOP_VERSION "([^"]+)"/m)?.[1],
    DESKTOP_VERSION,
    "launcher fallback version matches DESKTOP_VERSION",
  );
  assert.equal(pkg.scripts.desktop, "node desktop/server.mjs");
  assert.ok(
    pkg.scripts["desktop:build:win"].includes("scripts/build-desktop-win.ps1"),
  );
});

test("[e2e-local] W06 build script negative inputs fail immediately and preserve last verified ZIP", async (t) => {
  const finalZip = path.join(
    RELEASE_DIR,
    `PaperGrader-win-x64-${DESKTOP_VERSION}.zip`,
  );
  assert.equal(
    fs.existsSync(finalZip),
    true,
    `expected prebuilt portable ZIP at ${finalZip} (run npm run desktop:build:win)`,
  );
  const zipShaBefore = sha256(await fsp.readFile(finalZip));

  const cacheZip = path.join(
    REPO_ROOT,
    "build",
    "cache",
    "node-v22.24.0-win-x64.zip",
  );
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "pg-w06-neg-"));
  try {
    const fakeNamedZip = path.join(tmp, "node-v22.24.0-win-x64.zip");
    await fsp.writeFile(
      fakeNamedZip,
      Buffer.from("PK\x03\x04fake-corrupted-content"),
    );

    const cases = [
      {
        name: "latest forbidden",
        args: [
          "-NodeVersion",
          "latest",
          "-NodeArchive",
          fs.existsSync(cacheZip) ? cacheZip : finalZip,
        ],
        match: /latest.*forbidden/i,
      },
      {
        name: "ExpectedSha256 conflict",
        args: ["-ExpectedSha256", "0".repeat(64)],
        match: /conflicts/i,
      },
      {
        name: "missing archive",
        args: ["-NodeArchive", path.join(tmp, "does-not-exist.zip")],
        match: /does not exist/,
      },
      {
        name: "archive sha mismatch",
        args: ["-NodeArchive", fakeNamedZip],
        match: /SHA-256 mismatch/i,
      },
    ];
    for (const c of cases) {
      await t.test(`rejects ${c.name}`, () => {
        const r = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            BUILD_SCRIPT,
            "-OutDir",
            RELEASE_DIR,
            ...c.args,
          ],
          {
            encoding: "utf8",
            timeout: 30000,
            windowsHide: true,
            env: process.env,
          },
        );
        assert.notEqual(r.status, 0, `${c.name} must fail non-zero`);
        assert.match(`${r.stdout}\n${r.stderr}`, c.match);
      });
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }

  assert.equal(
    sha256(await fsp.readFile(finalZip)),
    zipShaBefore,
    "failed builds must preserve last verified ZIP byte-for-byte",
  );
});

test("[e2e-local] W06 final ZIP re-extracted to external Chinese/space path runs on own runtime & PaperGrader.exe with empty PATH", async () => {
  const releaseLock = await acquirePort4318Lock();
  const finalZip = path.join(
    RELEASE_DIR,
    `PaperGrader-win-x64-${DESKTOP_VERSION}.zip`,
  );
  const repoDataDir = path.join(DESKTOP_DIR, "data");
  const dataDirMtimeBefore = fs.existsSync(repoDataDir)
    ? fs.statSync(repoDataDir).mtimeMs
    : null;

  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "pg-w06-final-"));
  const extractParent = path.join(tmpBase, "外部 中文 & 空格 父目录");
  const extractDir = path.join(extractParent, "PaperGrader 解压");
  await fsp.mkdir(extractDir, { recursive: true });

  let supervisor = null;
  try {
    const audit = auditZipAgainstManifest(finalZip);
    assert.equal(audit.ok, true);
    assert.equal(audit.manifest.version, DESKTOP_VERSION);

    extractZipToDirectory(finalZip, extractDir);
    assert.equal(
      fs.existsSync(path.join(extractDir, "desktop", "data")),
      false,
      "fresh ZIP has no data dir",
    );

    const verifyResultFile = path.join(tmpBase, "verify-result.json");
    const verifyScript = path.join(
      REPO_ROOT,
      "scripts",
      "verify-desktop-package.mjs",
    );
    const runEnv = {
      SystemRoot: process.env.SystemRoot,
      windir: process.env.SystemRoot,
      PATH: SYSTEM32, // system Node hidden; only Windows system32
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      LOCALAPPDATA: path.join(tmpBase, "verify-localappdata"),
      NO_PROXY: "127.0.0.1,localhost",
    };

    const vr = spawnSync(
      path.join(extractDir, "runtime", "node.exe"),
      [
        verifyScript,
        "--pkg-root",
        extractDir,
        "--result",
        verifyResultFile,
        "--port",
        "4318",
      ],
      {
        cwd: os.tmpdir(),
        env: runEnv,
        encoding: "utf8",
        timeout: 45000,
        windowsHide: true,
      },
    );
    assert.equal(
      vr.status,
      0,
      `bundled runtime verification failed:\n${vr.stdout}\n${vr.stderr}`,
    );
    const vrJson = JSON.parse(await fsp.readFile(verifyResultFile, "utf8"));
    assert.equal(vrJson.ok, true);
    assert.equal(vrJson.nodeVersion, audit.manifest.nodeVersion);
    assert.equal(
      fs.existsSync(path.join(extractDir, "desktop", "data")),
      false,
      "verify script cleaned throwaway data",
    );

    // Now launch real PaperGrader.exe from extracted package with EMPTY PATH (no system Node, no PowerShell, no curl/ping)
    const emptyPathDir = path.join(tmpBase, "empty-path");
    await fsp.mkdir(emptyPathDir, { recursive: true });
    const exeEnv = {
      SystemRoot: process.env.SystemRoot,
      windir: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      PATH: emptyPathDir,
      LOCALAPPDATA: path.join(tmpBase, "exe-localappdata"),
      PAPER_GRADER_NO_BROWSER: "1",
      PAPER_GRADER_NO_DIALOG: "1",
    };
    const exePath = path.join(extractDir, "PaperGrader.exe");
    supervisor = spawn(exePath, ["--no-browser", "--no-dialog", "--yes"], {
      cwd: tmpBase,
      env: { ...exeEnv, PAPER_GRADER_AUTO_CONFIRM_EXIT: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let supErr = "";
    supervisor.stderr.on("data", (d) => (supErr += d));

    let ready = false;
    for (let i = 0; i < 120; i++) {
      try {
        const h = await fetch("http://127.0.0.1:4318/api/health").then((r) =>
          r.json(),
        );
        if (h.ok && h.platform === "win32" && h.version === DESKTOP_VERSION) {
          ready = true;
          break;
        }
      } catch {}
      if (supervisor.exitCode !== null) break;
      await sleep(150);
    }
    assert.equal(
      ready,
      true,
      `PaperGrader.exe from final ZIP failed to start with empty PATH: ${supErr}`,
    );

    const idxRes = await fetch("http://127.0.0.1:4318/");
    assert.equal(idxRes.status, 200);
    const dailyRes = await fetch("http://127.0.0.1:4318/daily.html");
    assert.equal(dailyRes.status, 200);
    const sampleRes = await fetch(
      "http://127.0.0.1:4318/api/samples/handwritten-1",
    );
    assert.equal(sampleRes.status, 200);
    assert.equal((await sampleRes.arrayBuffer()).byteLength > 2000, true);
    const packsRes = await fetch("http://127.0.0.1:4318/api/task-packs");
    assert.equal(packsRes.status, 200);

    // Exit through launcher local control channel
    const ex = spawnSync(exePath, ["--command", "exit", "--no-dialog", "--yes"], {
      cwd: tmpBase,
      env: { ...exeEnv, PAPER_GRADER_AUTO_CONFIRM_EXIT: "1" },
      encoding: "utf8",
      timeout: 25000,
      windowsHide: true,
    });
    assert.equal(ex.status, 0, `--command exit failed: ${ex.stderr}`);
    for (let i = 0; i < 40 && !(await isPortFree(4318)); i++) await sleep(150);
    assert.equal(
      await isPortFree(4318),
      true,
      "port 4318 released after exit from unpacked final ZIP",
    );

    // Staging release dir must also still contain no user data
    assert.equal(
      fs.existsSync(
        path.join(RELEASE_DIR, "desktop-win-x64", "desktop", "data"),
      ),
      false,
    );
    // Repo real desktop/data untouched (may be absent on a clean clone)
    assert.equal(
      fs.existsSync(repoDataDir) ? fs.statSync(repoDataDir).mtimeMs : null,
      dataDirMtimeBefore,
    );
  } finally {
    try {
      spawnSync(
        path.join(extractDir, "PaperGrader.exe"),
        ["--command", "exit", "--no-dialog", "--yes"],
        {
          env: {
            SystemRoot: process.env.SystemRoot,
            PATH: SYSTEM32,
            LOCALAPPDATA: path.join(tmpBase, "exe-localappdata"),
            PAPER_GRADER_AUTO_CONFIRM_EXIT: "1",
          },
          timeout: 10000,
          windowsHide: true,
        },
      );
    } catch {}
    // Hard cleanup fallback scoped strictly to THIS test's random extractDir so a
    // failed exit can never orphan a server on 4318 or hang the test worker.
    try {
      const instancesDir = path.join(
        tmpBase,
        "exe-localappdata",
        "GeminiPaperGraderDesktop",
        "instances",
      );
      if (fs.existsSync(instancesDir)) {
        for (const name of fs.readdirSync(instancesDir)) {
          try {
            const rec = JSON.parse(
              fs.readFileSync(path.join(instancesDir, name), "utf8"),
            );
            if (
              rec?.installRoot &&
              path.resolve(rec.installRoot) === path.resolve(extractDir) &&
              Number.isInteger(rec.pid) &&
              rec.pid > 0
            ) {
              process.kill(rec.pid);
            }
          } catch {}
        }
      }
    } catch {}
    if (
      supervisor &&
      supervisor.exitCode === null &&
      supervisor.signalCode === null
    )
      supervisor.kill();
    for (let i = 0; i < 40 && !(await isPortFree(4318)); i++) await sleep(100);
    await fsp
      .rm(tmpBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
      .catch(() => {});
    await releaseLock();
  }
});
