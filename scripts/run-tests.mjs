// Cross-shell test runner for npm scripts (works in PowerShell, cmd.exe and Git Bash).
// unit: default test suite — uses random loopback ports and never requires a prebuilt ZIP
//       or an idle fixed port 4318, so you can test while the desktop app is running.
// e2e:  tests tagged [e2e-local] (fixed 4318 port lifecycle, launcher EXE, unpacked final ZIP).
// all:  run every test without filtering.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] || 'unit';

if (!['unit', 'e2e', 'all'].includes(mode)) {
  console.error(`Unknown test mode "${mode}" (expected unit, e2e or all)`);
  process.exit(2);
}

const args = ['--test'];
// Match plain substring, not a bracket regex character class like [e2e-local]!
if (mode === 'unit') args.push('--test-skip-pattern', 'e2e-local');
if (mode === 'e2e') args.push('--test-name-pattern', 'e2e-local');
// The native lifecycle suites share port 4318. Avoid timing out on each
// other's port locks while still taking the lock against other test runs.
if (mode !== 'unit') args.push('--test-concurrency=1');
if (mode === 'e2e') {
  const dir = path.join(repoRoot, 'desktop', 'tests');
  const suites = fs.readdirSync(dir).filter((name) => name.endsWith('.test.mjs') &&
    fs.readFileSync(path.join(dir, name), 'utf8').includes('e2e-local'));
  if (!suites.length) throw new Error('No e2e-local tests found');
  args.push(...suites.map((name) => path.join(dir, name)));
} else {
  args.push('desktop/tests/*.test.mjs');
}

const env = { ...process.env };
if (mode !== 'unit' && !env.PAPER_GRADER_TEST_EXE) {
  // Reuse an already built launcher EXE so mtime changes on version.mjs do not
  // force an MSVC compile on machines that build with -PrebuiltLauncherExe.
  for (const candidate of [
    path.join(repoRoot, 'release', 'desktop-win-x64', 'PaperGrader.exe'),
    path.join(repoRoot, 'build', 'launcher', 'PaperGrader.exe'),
  ]) {
    if (fs.existsSync(candidate)) {
      env.PAPER_GRADER_TEST_EXE = candidate;
      break;
    }
  }
}

const child = spawn(process.execPath, args, {
  cwd: repoRoot,
  env,
  stdio: 'inherit',
  windowsHide: true,
});
child.on('error', (err) => {
  console.error('Failed to start node --test:', err.message);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 1));
});
