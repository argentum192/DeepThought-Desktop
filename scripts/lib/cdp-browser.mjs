// Minimal Chrome DevTools Protocol driver using Node built-ins + global WebSocket (Node 22+).
// Used only by local verification scripts (never packed, never imported by product code).

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export function findChrome() {
  const candidates = [
    process.env.PG_CHROME_EXE,
    path.join(
      process.env.ProgramFiles || "C:\\Program Files",
      "Google",
      "Chrome",
      "Application",
      "chrome.exe",
    ),
    path.join(
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      "Google",
      "Chrome",
      "Application",
      "chrome.exe",
    ),
    path.join(
      process.env.LOCALAPPDATA || "",
      "Google",
      "Chrome",
      "Application",
      "chrome.exe",
    ),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    "Chrome executable not found (set PG_CHROME_EXE for real-browser verification)",
  );
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) =>
        reject(new Error("WebSocket error: " + (e.message || "unknown"))),
      );
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(
        typeof ev.data === "string" ? ev.data : String(ev.data),
      );
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error)
          reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.ws.close();
  }
}

export async function launchChrome(profileDir) {
  const exe = findChrome();
  const proc = spawn(
    exe,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--no-proxy-server",
      "--user-data-dir=" + profileDir,
      "--remote-debugging-port=0",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(
      () => reject(new Error("Chrome DevTools endpoint timeout: " + stderr)),
      20000,
    );
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });

  const client = new CdpClient(wsUrl);
  await client.ready;
  const { targetInfos } = await client.send("Target.getTargets");
  const pageTarget = targetInfos.find((t) => t.type === "page");
  const { sessionId } = await client.send("Target.attachToTarget", {
    targetId: pageTarget.targetId,
    flatten: true,
  });
  await client.send("Runtime.enable", {}, sessionId);
  await client.send("Page.enable", {}, sessionId);

  async function evalJs(expression) {
    const res = await client.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (res.exceptionDetails) {
      throw new Error(
        "Browser eval exception: " +
          JSON.stringify(res.exceptionDetails).slice(0, 1500),
      );
    }
    return res.result?.value;
  }

  async function navigate(url) {
    await client.send("Page.navigate", { url }, sessionId);
    for (let i = 0; i < 100; i++) {
      const ready = await evalJs('document.readyState === "complete"').catch(
        () => false,
      );
      if (ready) return;
      await sleep(50);
    }
    throw new Error("Page load timeout: " + url);
  }

  async function reload() {
    await client.send("Page.reload", {}, sessionId);
    await sleep(100);
    for (let i = 0; i < 100; i++) {
      const ready = await evalJs('document.readyState === "complete"').catch(
        () => false,
      );
      if (ready) return;
      await sleep(50);
    }
    throw new Error("Page reload timeout");
  }

  async function close() {
    client.close();
    if (proc.exitCode === null) proc.kill();
    for (let i = 0; i < 30 && proc.exitCode === null; i++) await sleep(100);
  }

  return { evalJs, navigate, reload, close, client, sessionId };
}
