import { FakeElement } from "./fake-daily-dom.mjs";

// Exercise the same navigation and mounted controller as the desktop shell,
// including when an acceptance test is running against an unpacked build.
export async function mountDaily(
  entry = new URL("../../public/daily.js", import.meta.url),
) {
  const { createDailyController } = await import(entry);
  const { createNavigation } = await import(
    new URL("app/navigation.js", entry)
  );
  const { createStageUi } = await import(new URL("app/stage-ui.js", entry));
  const { createDailyRequest } = await import(new URL("shared/http.js", entry));
  const { createConfigClient } = await import(
    new URL("settings/config-client.js", entry)
  );
  const request = createDailyRequest();
  const configClient = createConfigClient({
    getJson: request,
    postJson: request,
  });
  const [, listing, templates] = await Promise.all([
    configClient.load(),
    request("/api/folder/files?sort=name-asc"),
    request("/api/templates").catch(() => null),
  ]);
  const $ = (id) => document.getElementById(id);
  const state = {
    settingsTab: "provider",
    templates: templates?.templates || [],
    listing,
  };
  const { switchView } = createStageUi({
    state,
    getElement: $,
    cancelAutoNext() {},
    selectTemplateForEditing() {},
  });
  let nav;
  const daily = createDailyController({
    getElement: $,
    configClient,
    navigate: (...args) => nav.navigate(...args),
    async changeFolder(path) {
      const res =
        path === undefined
          ? await request("/api/folder/pick", {})
          : await request("/api/folder/select", {
              folderPath: path,
              sortOrder: "name-asc",
            });
      if (res.cancelled) return {};
      configClient.acceptPublicConfig(res, { nested: true });
      state.listing = res.folder;
      return { listing: state.listing };
    },
  });
  const win = new FakeElement("window");
  win.location = { pathname: "/index.html", hash: "#daily" };
  win.history = {
    pushState(_state, _title, hash) {
      win.location.hash = hash;
    },
  };
  const categories = ["Scan", "Rules", "Mode", "Print"].map((t) => {
    const b = $("tab" + t);
    b.dataset.settings = t.toLowerCase();
    return b;
  });
  const syncDaily = () => daily.sync(state.listing, state.templates);
  nav = createNavigation({
    state,
    getElement: $,
    switchView,
    daily,
    syncDaily,
    refreshGrade() {},
  });
  const unbind = nav.bind(win, { querySelectorAll: () => categories });
  nav.start();
  return {
    daily,
    state,
    win,
    nav,
    configClient,
    syncDaily,
    dispose() {
      unbind();
      daily.dispose();
    },
  };
}
