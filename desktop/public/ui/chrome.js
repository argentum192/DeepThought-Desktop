import { createBrandEasterEgg, createSeasonalEffects } from "./seasonal.js";

const seasonal = createSeasonalEffects({
  document,
  window,
  storage: {
    async get(key) {
      return { [key]: localStorage.getItem(key) };
    },
    async set(data) {
      for (const [key, value] of Object.entries(data))
        localStorage.setItem(key, value);
    },
  },
});
const brand = createBrandEasterEgg({ document });
seasonal.init();
window.addEventListener("pagehide", (event) => {
  if (!event.persisted) {
    seasonal.destroy();
    brand.destroy();
  }
});

document.addEventListener("click", ({ target }) => {
  for (const menu of document.querySelectorAll(".tool-menu[open]")) {
    if (!menu.contains(target) || target.closest("button")) menu.open = false;
  }
});
document.addEventListener(
  "keydown",
  (event) => {
    if (event.code === "Escape") {
      const open = document.querySelector(".tool-menu[open]");
      if (open) {
        open.open = false;
        open.querySelector("summary").focus();
        event.stopPropagation();
      }
    }
  },
  true,
);
