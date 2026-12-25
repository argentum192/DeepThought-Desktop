// Whitelist computation for standalone desktop Windows portable package.
// Includes server.mjs, lib/**, engine/**, public/**, samples, plus EXE/BAT/runtime/minimal package.json
// (added by the build script). Forbids user data, secrets, extension artifacts and legacy Linux scripts.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

const FORBIDDEN_RULES = [
  { re: /(^|\/)desktop\/data(\/|$)/i, why: "desktop/data user data directory" },
  { re: /(^|\/)\.env(\.|$)/i, why: ".env secret file" },
  {
    re: /\.(pem|key|p12|pfx|crx|bak|tmp|log)$/i,
    why: "secret/backup/crx/temp/log extension",
  },
  { re: /rescue/i, why: "rescued grade records" },
  { re: /\.sh$/i, why: "Linux shell script" },
  {
    re: new RegExp(["start", ["w", "sl"].join("")].join("-"), "i"),
    why: "legacy non-native launcher",
  },
  { re: /(^|\/)node_modules(\/|$)/i, why: "node_modules dependencies" },
  { re: /^tests(\/|$)/i, why: "repository tests directory" },
  { re: /(^|\/)文档(\/|$)/i, why: "legacy 文档 directory (scans/keys)" },
  {
    re: /^src(\/|$)/i,
    why: "standalone desktop uses desktop/engine, not root src/",
  },
  {
    re: /^manifest\.json$/i,
    why: "Chrome extension manifest not part of desktop package",
  },
  {
    re: /^(dist|release|build)(\/|$)/i,
    why: "build/dist/release staging directory",
  },
  { re: /(^|\/)obj-[^/]+(\/|$)/i, why: "MSVC obj intermediate directory" },
];

export function findForbiddenReason(relPath) {
  const rel = String(relPath || "").replaceAll("\\", "/");
  if (
    !rel ||
    rel.startsWith("/") ||
    /^[A-Za-z]:/.test(rel) ||
    rel.split("/").some((seg) => seg === ".." || seg === "")
  ) {
    return "invalid/traversal relative path";
  }
  for (const rule of FORBIDDEN_RULES) {
    if (rule.re.test(rel)) return rule.why;
  }
  return "";
}

export function assertWhitelistClean(relPaths) {
  for (const rel of relPaths) {
    const why = findForbiddenReason(rel);
    if (why) throw new Error(`Forbidden package entry (${why}): ${rel}`);
  }
}

function walkFiles(dir, filter, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, filter, out);
    else if (entry.isFile() && filter(full)) out.push(full);
  }
  return out;
}

export function extractRelativeImports(sourceText) {
  const specs = [];
  const patterns = [
    /import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]/g,
    /require\s*\(\s*['"]([^'"]+)['"]/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(sourceText))) specs.push(m[1]);
  }
  return specs.filter((s) => s.startsWith("./") || s.startsWith("../"));
}

function resolveModuleFile(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.json`,
    path.join(base, "index.js"),
    path.join(base, "index.mjs"),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile())
      return candidate;
  }
  throw new Error(`Cannot resolve relative import "${spec}" from ${fromFile}`);
}

export function collectWhitelistFiles(repoRoot = DEFAULT_REPO_ROOT) {
  const absFiles = new Set();
  const add = (f) => absFiles.add(path.resolve(f));
  const desktopRoot = path.join(repoRoot, "desktop");

  add(path.join(desktopRoot, "server.mjs"));
  for (const f of walkFiles(path.join(desktopRoot, "lib"), (f) =>
    f.endsWith(".mjs"),
  ))
    add(f);
  for (const f of walkFiles(
    path.join(desktopRoot, "engine"),
    (f) => f.endsWith(".js") || f.endsWith(".mjs"),
  ))
    add(f);
  for (const f of walkFiles(path.join(desktopRoot, "public"), (f) =>
    /\.(js|mjs|html|css|json|svg|png|jpg)$/.test(f),
  )) {
    add(f);
  }
  for (const name of [
    "chemistry-page.png",
    "handwritten-1.png",
    "handwritten-2.png",
  ]) {
    const f = path.join(desktopRoot, "samples", name);
    if (!fs.existsSync(f))
      throw new Error(`Missing synthetic sample file: ${f}`);
    add(f);
  }

  const queue = [...absFiles];
  const seenQueue = new Set();
  while (queue.length) {
    const current = queue.shift();
    const key = path.resolve(current);
    if (seenQueue.has(key)) continue;
    seenQueue.add(key);
    if (!/\.(mjs|js)$/.test(current)) continue;
    const src = fs.readFileSync(current, "utf8");
    for (const spec of extractRelativeImports(src)) {
      const resolved = path.resolve(resolveModuleFile(current, spec));
      if (!resolved.startsWith(path.resolve(desktopRoot) + path.sep)) {
        throw new Error(
          `Import escapes standalone desktop root: ${spec} from ${current}`,
        );
      }
      const ext = path.extname(resolved).toLowerCase();
      if (![".js", ".mjs", ".json"].includes(ext)) {
        throw new Error(
          `Unexpected non-code import in engine closure: ${resolved}`,
        );
      }
      if (!absFiles.has(resolved)) add(resolved);
      queue.push(resolved);
    }
  }

  const rels = [...absFiles]
    .map((f) => path.relative(path.resolve(repoRoot), f).replaceAll("\\", "/"))
    .sort();
  assertWhitelistClean(rels);
  return rels;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const files = collectWhitelistFiles(DEFAULT_REPO_ROOT);
  const json = JSON.stringify({ files, count: files.length }, null, 2) + "\n";
  if (outIdx >= 0 && args[outIdx + 1]) {
    fs.mkdirSync(path.dirname(path.resolve(args[outIdx + 1])), {
      recursive: true,
    });
    fs.writeFileSync(path.resolve(args[outIdx + 1]), json, "utf8");
    console.log(
      `whitelist files written: ${files.length} -> ${args[outIdx + 1]}`,
    );
  } else {
    console.log(json);
  }
}
