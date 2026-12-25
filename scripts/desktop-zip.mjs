// Deterministic ZIP pack/audit/extract CLI for build-desktop-win.ps1 and tests.
// Runs under the verified extracted runtime\node.exe (no system Node required).

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createZipFromFiles, readZipEntriesBuffer, extractZipToDirectory } from './lib/zip-codec.mjs';
import { assertWhitelistClean } from './desktop-whitelist.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function argValue(args, flag) {
  const i = args.indexOf(flag);
  if (i < 0 || !args[i + 1]) throw new Error(`Missing required argument ${flag}`);
  return args[i + 1];
}

export function writeReleaseManifest(stagingDir, meta = {}) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(stagingDir, full).replaceAll('\\', '/');
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && rel !== 'release-manifest.json') files.push(rel);
    }
  }
  walk(stagingDir);
  files.sort();
  assertWhitelistClean(files);
  if (files.includes('desktop/server.mjs') === false || !files.includes('PaperGrader.exe') || !files.includes('runtime/node.exe')) {
    throw new Error('Staging directory missing core required files');
  }
  const hashes = {};
  for (const rel of files) {
    hashes[rel] = sha256(fs.readFileSync(path.join(stagingDir, ...rel.split('/'))));
  }
  const manifest = {
    version: meta.version || '',
    nodeVersion: meta.nodeVersion || '',
    nodeArchiveSha256: meta.nodeArchiveSha256 || '',
    files,
    hashes,
    fileCount: files.length,
  };
  fs.writeFileSync(path.join(stagingDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

export function packFromManifest(stagingDir, outZip) {
  const manifest = JSON.parse(fs.readFileSync(path.join(stagingDir, 'release-manifest.json'), 'utf8'));
  const entries = [...manifest.files, 'release-manifest.json'];
  assertWhitelistClean(entries);
  return createZipFromFiles(stagingDir, entries, outZip);
}

export function auditZipAgainstManifest(zipPath, expectedFileCount) {
  const buf = fs.readFileSync(zipPath);
  const entries = readZipEntriesBuffer(buf);
  const manifestEntry = entries.find((e) => e.name === 'release-manifest.json');
  if (!manifestEntry) throw new Error('ZIP is missing release-manifest.json');
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'));

  const actualNames = entries.map((e) => e.name).sort();
  const expectedNames = [...manifest.files, 'release-manifest.json'].sort();
  assertWhitelistClean(actualNames);
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
    throw new Error('ZIP entry list does not match release-manifest.json file list');
  }
  for (const e of entries) {
    if (e.name === 'release-manifest.json') continue;
    const actualSha = sha256(e.data);
    if (actualSha !== manifest.hashes[e.name]) {
      throw new Error(`SHA-256 mismatch in ZIP for ${e.name}`);
    }
  }
  if (typeof expectedFileCount === 'number' && expectedFileCount !== actualNames.length) {
    throw new Error(`ZIP file count ${actualNames.length} != expected ${expectedFileCount}`);
  }
  return { ok: true, entryCount: actualNames.length, zipBytes: buf.length, zipSha256: sha256(buf), manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (cmd === 'write-manifest') {
    const staging = path.resolve(argValue(args, '--staging'));
    const m = writeReleaseManifest(staging, {
      version: argValue(args, '--version'),
      nodeVersion: argValue(args, '--node-version'),
      nodeArchiveSha256: argValue(args, '--node-sha'),
    });
    console.log(JSON.stringify({ fileCount: m.fileCount, version: m.version }));
  } else if (cmd === 'pack') {
    const staging = path.resolve(argValue(args, '--staging'));
    const out = path.resolve(argValue(args, '--zip'));
    const r = packFromManifest(staging, out);
    console.log(JSON.stringify(r));
  } else if (cmd === 'audit') {
    const zip = path.resolve(argValue(args, '--zip'));
    const count = Number(argValue(args, '--count'));
    const r = auditZipAgainstManifest(zip, count);
    console.log(JSON.stringify({ ok: r.ok, entryCount: r.entryCount, zipBytes: r.zipBytes, zipSha256: r.zipSha256, version: r.manifest.version, nodeVersion: r.manifest.nodeVersion }));
  } else if (cmd === 'extract') {
    const zip = path.resolve(argValue(args, '--zip'));
    const dest = path.resolve(argValue(args, '--dest'));
    const r = extractZipToDirectory(zip, dest);
    console.log(JSON.stringify(r));
  } else {
    throw new Error(`Unknown desktop-zip command: ${cmd}`);
  }
}
