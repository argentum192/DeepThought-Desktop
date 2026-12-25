import { parseRules } from "../daily-rules.js";
import { cropQuestionPng, renderPaperToCanvas } from "../paper-image.js";
import { validBox } from "./cross-review.js";

export async function cropFromScan(url, page, { box, padding }) {
  if (!validBox(box)) throw new Error("裁切题框无效");
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok)
    throw new Error(page.name + " 原图已变更或不可用，请刷新扫描目录");
  const blob = await response.blob();
  if (page.size && blob.size !== page.size)
    throw new Error(page.name + " 文件大小已改变，请刷新扫描目录");
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = renderPaperToCanvas(bitmap);
    try {
      return cropQuestionPng(canvas, box, { padding, maxSide: 1280 });
    } finally {
      canvas.width = canvas.height = 0;
    }
  } finally {
    bitmap.close();
  }
}

export function mapQuestions(template, rules, overrides = {}) {
  const questions = template.questions;
  return rules.map(({ id }) => {
    const matches = questions.filter((q) =>
      Object.hasOwn(overrides, id) ? q.id === overrides[id] : q.question === id,
    );
    return { id, question: matches.length === 1 ? matches[0] : null };
  });
}

const sides = ["front", "back"];
const names = { front: "正面", back: "背面" };

export function createCropSettings({ $, save, preview, notice, refresh }) {
  let templates = [];
  let prefs = {};
  let padding = 0.012;
  let last = "";
  const selected = (side) =>
    templates.find(
      (t) =>
        t.id === prefs[side]?.templateId &&
        ((t.pageSide !== "front" && t.pageSide !== "back") ||
          t.pageSide === side),
    );
  const mapping = (side) =>
    mapQuestions(
      selected(side),
      parseRules($(side).value),
      prefs[side].overrides,
    );
  function update() {
    last = "";
    save();
    refresh();
  }
  function renderSide(side) {
    const host = $(side + "Mapping");
    host.replaceChildren();
    const select = $(side + "Template");
    const available = templates.filter(
      (t) => !["front", "back"].includes(t.pageSide) || t.pageSide === side,
    );
    select.replaceChildren(
      new Option("沿用整页复核", ""),
      ...available.map((t) => new Option(t.name, t.id)),
    );
    const chosen = prefs[side]?.templateId;
    if (!chosen) return;
    const template = selected(side);
    if (!template) select.add(new Option("原模板不可用，请重新选择", chosen));
    select.value = chosen;
    if (!template) return;
    let rows;
    try {
      rows = mapping(side);
    } catch (e) {
      host.textContent = e.message;
      return;
    }
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    const count = rows.filter((r) => r.question).length;
    summary.textContent =
      "题框匹配 " + count + " / " + rows.length + " · 核对及预览";
    details.open = count < rows.length;
    details.append(summary);
    host.append(details);
    for (const { id, question } of rows) {
      const row = document.createElement("div");
      row.className = "row crop-row";
      const label = document.createElement("span");
      label.textContent = id;
      const box = document.createElement("select");
      box.setAttribute("aria-label", names[side] + id + " 裁切题框");
      box.add(new Option("请选择题框", ""));
      template.questions.forEach((q, i) =>
        box.add(
          new Option(
            i + 1 + " · 第 " + q.question + " 题 " + (q.title || ""),
            q.id,
          ),
        ),
      );
      box.value = question?.id || "";
      box.onchange = () => {
        prefs[side].overrides = { ...prefs[side].overrides, [id]: box.value };
        update();
        $(side + "Mapping").querySelector("details").open = true;
      };
      const button = document.createElement("button");
      button.textContent = "预览";
      button.disabled = !question;
      button.onclick = () => preview(side, id, { box: question.box, padding });
      row.append(label, box, button);
      details.append(row);
    }
  }
  function render(visible) {
    $("cropPanel").hidden = !visible;
    if (!visible) return;
    const key = JSON.stringify([$("front").value, $("back").value, prefs]);
    if (key === last) return;
    last = key;
    for (const side of sides) renderSide(side);
  }
  for (const side of sides) {
    $(side + "Template").onchange = () => {
      const templateId = $(side + "Template").value;
      prefs[side] = { templateId, overrides: {} };
      update();
      notice(
        templateId
          ? "请预览题框，确认没有裁掉手写答案或跨行续写。"
          : names[side] + "新页将按整页复核。",
      );
    };
  }
  return {
    render,
    get prefs() {
      return prefs;
    },
    configure(list, value) {
      templates = list;
      if (Number.isFinite(value)) padding = value;
      last = "";
    },
    restore(saved) {
      prefs = saved ?? {};
      last = "";
    },
    summary(active = sides) {
      return active
        .filter((s) => prefs[s]?.templateId)
        .map((s) => names[s])
        .join("、");
    },
    plans(targets) {
      const plans = {};
      for (const side of new Set(targets.map((p) => p.side))) {
        if (!prefs[side]?.templateId) continue;
        if (!selected(side))
          throw new Error(names[side] + "模板不存在，请重新选择");
        const boxes = new Map(
          mapping(side).map((r) => [r.id, r.question?.box]),
        );
        plans[side] = { boxes, padding };
      }
      return plans;
    },
  };
}
