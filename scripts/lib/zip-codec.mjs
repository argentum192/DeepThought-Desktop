// Minimal deterministic ZIP32 reader/writer using only node:zlib (method 0 stored and 8 deflate).
// Uses UTF-8 flag (0x0800) and forward-slash entry names; validates CRC32 and blocks path traversal.

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function normalizeRelEntry(name) {
  let s = String(name || '').replaceAll('\\', '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s;
}

function assertSafeEntry(rel, { allowDirectory = true } = {}) {
  const s = normalizeRelEntry(rel);
  if (
    !s ||
    s.startsWith('/') ||
    /^[A-Za-z]:/.test(s) ||
    s.split('/').some((seg) => seg === '..' || seg === '' || seg === '.')
  ) {
    if (!(allowDirectory && s.endsWith('/') && !s.slice(0, -1).split('/').includes('..'))) {
      throw new Error(`Unsafe or invalid ZIP entry path: ${rel}`);
    }
  }
  return s;
}

export function createZipBuffer(entries) {
  // entries: [{ name, data: Buffer }] - directory entries omitted; deterministic DOS timestamp (2026-12-23 00:00)
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 23;
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const rel = assertSafeEntry(entry.name, { allowDirectory: false });
    const nameBuf = Buffer.from(rel, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32(data);
    const comp = deflateRawSync(data, { level: 6 });
    const useStore = comp.length >= data.length;
    const method = useStore ? 0 : 8;
    const compData = useStore ? data : comp;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compData.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compData);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compData.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const localBuf = Buffer.concat(localParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, cdBuf, eocd]);
}

export function readZipEntriesBuffer(zipBuf) {
  if (zipBuf.length < 22) throw new Error('ZIP file too small');
  let eocdOff = -1;
  const minSearch = Math.max(0, zipBuf.length - 22 - 65535);
  for (let i = zipBuf.length - 22; i >= minSearch; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff < 0) throw new Error('ZIP EOCD record not found');
  const count = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
  if (cdOffset + cdSize > zipBuf.length) throw new Error('ZIP central directory out of bounds');

  const out = [];
  let p = cdOffset;
  for (let idx = 0; idx < count; idx++) {
    if (p + 46 > zipBuf.length || zipBuf.readUInt32LE(p) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header');
    }
    const flags = zipBuf.readUInt16LE(p + 8);
    const method = zipBuf.readUInt16LE(p + 10);
    const crc = zipBuf.readUInt32LE(p + 16);
    const compSize = zipBuf.readUInt32LE(p + 20);
    const uncompSize = zipBuf.readUInt32LE(p + 24);
    const fnLen = zipBuf.readUInt16LE(p + 28);
    const exLen = zipBuf.readUInt16LE(p + 30);
    const cmLen = zipBuf.readUInt16LE(p + 32);
    const localOff = zipBuf.readUInt32LE(p + 42);
    const nameBuf = zipBuf.subarray(p + 46, p + 46 + fnLen);
    const name = flags & 0x0800 ? nameBuf.toString('utf8') : nameBuf.toString('utf8');
    p += 46 + fnLen + exLen + cmLen;

    if (flags & 1) throw new Error(`Encrypted ZIP entries not supported: ${name}`);
    if (zipBuf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`Bad local header for ${name}`);
    const lFnLen = zipBuf.readUInt16LE(localOff + 26);
    const lExLen = zipBuf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lFnLen + lExLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const data =
      method === 0 ? Buffer.from(compData) : method === 8 ? inflateRawSync(compData) : null;
    if (!data) throw new Error(`Unsupported compression method ${method} for ${name}`);
    if (data.length !== uncompSize || crc32(data) !== crc) {
      throw new Error(`CRC or size mismatch for ZIP entry ${name}`);
    }
    out.push({ name: normalizeRelEntry(name), data });
  }
  return out;
}

export function createZipFromFiles(stagingDir, relFiles, outZipPath) {
  const entries = [];
  for (const rel of [...relFiles].sort()) {
    const safe = assertSafeEntry(rel, { allowDirectory: false });
    const full = path.join(stagingDir, ...safe.split('/'));
    if (!fs.statSync(full).isFile()) throw new Error(`Missing file for ZIP packaging: ${safe}`);
    entries.push({ name: safe, data: fs.readFileSync(full) });
  }
  const buf = createZipBuffer(entries);
  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });
  fs.writeFileSync(outZipPath, buf);
  return { entryCount: entries.length, zipBytes: buf.length };
}

export function extractZipToDirectory(zipPath, destDir) {
  const entries = readZipEntriesBuffer(fs.readFileSync(zipPath));
  const destRoot = path.resolve(destDir);
  fs.mkdirSync(destRoot, { recursive: true });
  const written = [];
  for (const entry of entries) {
    if (entry.name.endsWith('/')) continue;
    const safe = assertSafeEntry(entry.name, { allowDirectory: false });
    const target = path.resolve(destRoot, ...safe.split('/'));
    if (target !== destRoot && !target.startsWith(destRoot + path.sep)) {
      throw new Error(`ZIP entry escapes destination directory: ${entry.name}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.data);
    written.push(safe);
  }
  return { fileCount: written.length, files: written.sort() };
}
