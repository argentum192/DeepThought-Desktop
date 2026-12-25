import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MIME } from '../lib/http/static.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BRAND_COLORS = ['#64748b', '#2563eb', '#0f172a'];

test('brand identity: tesseract logo, Deep Thought wordmark and favicon aligned with Deep Thought', () => {
  const iconsSvg = fs.readFileSync(path.join(ROOT, 'desktop/public/icons.svg'), 'utf8');
  const brandSymbol = iconsSvg.match(/<symbol id="brand"[\s\S]*?<\/symbol>/)?.[0] || '';
  assert.ok(brandSymbol.includes('viewBox="0 0 28 28"'), 'brand symbol uses canonical 28x28 tesseract viewBox');
  for (const color of BRAND_COLORS) {
    assert.ok(brandSymbol.includes(color), `brand symbol contains layer color ${color}`);
  }
  assert.ok(!brandSymbol.includes('#3365f5'), 'legacy blue checkmark square removed');

  const favicon = fs.readFileSync(path.join(ROOT, 'desktop/public/favicon.svg'), 'utf8');
  for (const color of BRAND_COLORS) {
    assert.ok(favicon.includes(color), `favicon contains layer color ${color}`);
  }
  assert.equal(MIME['.svg'], 'image/svg+xml');

  {
    const page = "index.html";
    const html = fs.readFileSync(path.join(ROOT, 'desktop/public', page), 'utf8');
    assert.match(html, /<title>Deep Thought · [^<]+<\/title>/, `${page} title carries Deep Thought brand`);
    assert.ok(html.includes('href="favicon.svg"'), `${page} links favicon`);
    assert.ok(html.includes('icons.svg#brand'), `${page} uses shared brand symbol`);
    assert.ok(html.includes('<h1>Deep Thought</h1>'), `${page} brand heading is Deep Thought`);
    assert.ok(html.includes('class="brand-edition">Desktop</span>'), `${page} shows Desktop edition badge`);
    assert.ok(!html.includes('<h1>阅卷助手</h1>'), `${page} legacy standalone 阅卷助手 heading removed`);
  }
});

test('brand identity: Windows launcher embeds Deep Thought icon and product metadata', () => {
  const ico = fs.readFileSync(path.join(ROOT, 'desktop/windows/deep-thought.ico'));
  assert.equal(ico.readUInt16LE(0), 0, 'ICO reserved header');
  assert.equal(ico.readUInt16LE(2), 1, 'ICO type icon');
  const count = ico.readUInt16LE(4);
  assert.ok(count >= 6, 'multi-resolution icon embedded');
  const widths = [];
  for (let i = 0; i < count; i++) widths.push(ico[6 + i * 16] || 256);
  for (const required of [16, 32, 48, 256]) {
    assert.ok(widths.includes(required), `ICO includes ${required}px frame`);
  }

  const ps = fs.readFileSync(path.join(ROOT, 'desktop/windows/build-launcher.ps1'), 'utf8');
  assert.ok(ps.includes('deep-thought.ico'), 'build-launcher.ps1 references brand ico');
  assert.ok(ps.includes('1 ICON "$iconPath"'), 'version.rc embeds ICON resource');
  assert.ok(ps.includes('VALUE "ProductName", "Deep Thought Desktop"'));
  assert.ok(ps.includes('VALUE "FileDescription", "Deep Thought Desktop"'));

  const cpp = fs.readFileSync(path.join(ROOT, 'desktop/windows/paper_grader_launcher.cpp'), 'utf8');
  assert.ok(cpp.includes('LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1))'), 'tray icon uses embedded brand icon');
  assert.ok(cpp.includes('wc.hIcon = LoadIconW(hInst, MAKEINTRESOURCEW(1));'), 'window icon uses embedded brand icon');
  assert.ok(cpp.includes('Deep Thought'), 'tray tooltip/dialogs carry Deep Thought brand');
});
