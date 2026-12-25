import {
  installDailyDomEnvironment,
  FakeElement,
} from "./helpers/fake-daily-dom.mjs";
import { createDefaultConfig } from "../lib/store/config.mjs";
import fs from "node:fs";
import { resolveRoute } from "../public/app/navigation.js";
import assert from "node:assert/strict";
import test from "node:test";
test("逐空旧地址与统一设置深链接", () => {
  for (const tab of ["mode", "scan", "print", "rules"]) {
    assert.deepEqual(
      resolveRoute({ pathname: "/daily.html", hash: "#" + tab }),
      { view: "settings", tab },
    );
    assert.deepEqual(
      resolveRoute({ pathname: "/", hash: "#settings/" + tab }),
      { view: "settings", tab },
    );
  }
  assert.deepEqual(resolveRoute({ pathname: "/daily.html", hash: "#grade" }), {
    view: "grade",
  });
  assert.deepEqual(resolveRoute({ pathname: "/", hash: "#settings/invalid" }), {
    view: "settings",
    tab: "provider",
  });
});
test("真实 app.js 在同一窗口切换四视图和设置分类，前进后退不重载配置", async (t) => {
  const htmlText = fs.readFileSync(
    new URL("../public/index.html", import.meta.url),
    "utf8",
  );
  const beforeWindow = globalThis.window;
  const env = installDailyDomEnvironment({
    htmlText,
    baseUrl: "",
    idbBacking: new Map(),
    localStorageMap: new Map(),
    downloads: { items: [] },
  });
  const $ = (id) => env.elements.get(id);
  globalThis.window = new FakeElement();
  window.location = { pathname: "/daily.html", hash: "" };
  window.history = {
    pushState(a, b, h) {
      window.location.hash = h;
    },
  };
  for (const el of env.elements.values())
    Object.assign(el, {
      querySelectorAll() {
        return [];
      },
      toggleAttribute() {},
      removeAttribute() {},
      scrollTo() {},
      closest() {
        return null;
      },
    });
  for (const e of env.elements.values())
    if (e.tagName === "SELECT") e.options = e.children;
  const groups = [
    ...htmlText.matchAll(
      /<button\s+(?:id="(.*?)"\s+)?data-settings="([^"]+)"/g,
    ),
  ].map(([, id, key]) => {
    let el = id ? $(id) : new FakeElement("button");
    el.dataset.settings = key;
    return el;
  });
  Object.assign(document, {
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: (q) => (q === "[data-settings]" ? groups : []),
    querySelector() {
      return null;
    },
  });
  let calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    return Response.json(
      {
        "/api/config": createDefaultConfig(),
        "/api/templates": { templates: [] },
        "/api/task-packs": { taskPacks: [] },
        "/api/folder/files?sort=name-asc": { displayPath: "", files: [] },
      }[url] || {},
    );
  };
  let app;
  t.after(() => {
    app?.dispose();
    env.restore();
    if (beforeWindow === undefined) delete globalThis.window;
    else globalThis.window = beforeWindow;
  });
  app = await import("../public/app.js?unified-smoke");
  await app.init();
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await tick();
  const check = (name) => {
    const active = ["Grade", "Daily", "Templates", "Settings"].filter(
      (k) => !$("view" + k).hidden,
    );
    assert.deepEqual(active, [name], $("statusMessage").textContent);
    assert.equal($("nav" + name).getAttribute("aria-current"), "page");
  };
  check("Daily");
  for (const [id, name] of [
    ["navGrade", "Grade"],
    ["navTemplates", "Templates"],
    ["navDaily", "Daily"],
    ["showMode", "Settings"],
    ["tabPrint", "Settings"],
    ["finishSettings", "Daily"],
    ["navSettings", "Settings"],
    ["modelSettings", "Settings"],
  ]) {
    $(id).dispatch("click");
    await tick();
    check(name);
    if (id === "tabPrint") assert.equal($("printing").hidden, false);
  }
  assert.equal($("settings-provider").hidden, false);
  assert.equal($("settings-scanner").hidden, true);
  assert.equal($("batchSettings").hidden, true);
  for (const tab of groups) {
    tab.dispatch("click");
    assert.equal(tab.getAttribute("aria-pressed"), "true");
    assert.equal(
      groups.filter((b) => b.getAttribute("aria-pressed") === "true").length,
      1,
    );
  }
  for (const [hash, view] of [
    ["#daily", "Daily"],
    ["#settings/scan", "Settings"],
    ["#templates", "Templates"],
  ]) {
    window.location.hash = hash;
    window.dispatch("hashchange");
    check(view);
  }
  assert.deepEqual(calls.sort(), [
    "/api/config",
    "/api/folder/files?sort=name-asc",
    "/api/task-packs",
    "/api/templates",
  ]);
});
