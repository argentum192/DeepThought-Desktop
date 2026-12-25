import { resolveInitialView, createBindingCollector } from "../shell.js";

const dailyTabs = {
  scan: "Scan",
  rules: "Rules",
  mode: "Mode",
  print: "Print",
};
const generalTabs = ["provider", "policy", "scanner"];

export function resolveRoute({ pathname, hash }) {
  const legacy = pathname?.endsWith("/daily.html");
  const tab = hash?.replace(/^#(?:settings\/)?/, "");
  if (
    Object.hasOwn(dailyTabs, tab) &&
    (legacy || hash.startsWith("#settings/"))
  ) {
    return { view: "settings", tab };
  }
  const view = resolveInitialView(hash, legacy ? "daily" : "grade");
  return view === "settings"
    ? { view, tab: generalTabs.includes(tab) ? tab : "provider" }
    : { view };
}

// All tabs stay mounted. The URL describes the current view, never the paper
// path, score or key. Back/forward restores navigation without booting again.
export function createNavigation({
  getElement: $,
  state,
  switchView,
  daily,
  syncDaily,
  refreshGrade,
}) {
  let win;
  let categories = [];
  let ready = false;

  function show(view, tab) {
    switchView(view);
    if (view === "grade" && state.config) refreshGrade();
    if (
      view === "daily" ||
      (view === "settings" && Object.hasOwn(dailyTabs, tab))
    ) {
      syncDaily();
    }
    if (view !== "settings") return;
    state.settingsTab = tab;
    for (const button of categories)
      button.setAttribute(
        "aria-pressed",
        String(button.dataset.settings === tab),
      );
    for (const name of generalTabs) $("settings-" + name).hidden = name !== tab;
    $("batchSettings").hidden = !Object.hasOwn(dailyTabs, tab);
    if (!$("batchSettings").hidden) daily.showSettings(dailyTabs[tab]);
    $("viewSettings").scrollTop = 0;
  }

  function restore() {
    if (!ready) return;
    const { view, tab } = resolveRoute(win.location);
    show(view, tab);
  }
  function navigate(view, tab = state.settingsTab) {
    const hash =
      view === "settings" && tab !== "provider"
        ? "#settings/" + tab
        : "#" + view;
    if (win.location.hash !== hash) win.history.pushState(null, "", hash);
    if (ready) show(view, tab);
  }
  function bind(window, doc) {
    win = window;
    const c = createBindingCollector();
    categories = doc.querySelectorAll("[data-settings]");
    for (const button of categories)
      c.on(button, "click", () =>
        navigate("settings", button.dataset.settings),
      );
    for (const view of ["Grade", "Daily", "Templates", "Settings"])
      c.on($("nav" + view), "click", () => navigate(view.toLowerCase()));
    c.on($("modelSettings"), "click", () => navigate("settings", "provider"));
    c.on($("btnManageTemplates"), "click", () => navigate("templates"));
    c.on(win, "hashchange", restore);
    return () => {
      ready = false;
      c.dispose();
    };
  }
  return {
    bind,
    navigate,
    start() {
      ready = true;
      restore();
    },
  };
}
