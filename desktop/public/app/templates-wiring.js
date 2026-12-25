import {
  cropQuestionPng,
  exportFullPaperJpeg,
  renderPaperToCanvas,
} from "../paper-image.js";
import { createRubricOptionsStore } from "../templates/references.js";
import { createTemplatesView } from "../templates/view.js";
import { createTemplatesController } from "../templates/controller.js";

export function createTemplatesWiring(deps) {
  const {
    apiJson,
    formatSideTag,
    getActiveTemplate,
    inlineEditor,
    renderPaperMetaStrip,
    setStatus,
    state,
    tplEditor,
  } = deps;
  const $ = deps.getElement;

  let templatesController = null;

  function renderTemplateSelectors() {
    templatesView.renderSelectors({
      templates: state.templates,
      configActiveTemplateId: state.config?.activeTemplateId || "",
      editingTemplateId: state.editingTemplate?.id || "",
    });
    renderPaperMetaStrip();
  }

  const refOptionsStore = createRubricOptionsStore({
    map: state.rubricGenByTemplate,
  });
  const templatesView = createTemplatesView({
    getElement: $,
    formatSideTag: (s) => formatSideTag(s),
    doc: document,
    callbacks: {
      onSelectTemplate: (id) => selectTemplateForEditing(id),
      onRemoveReference: (refId) => {
        templatesController.removeReference(refId);
      },
    },
  });

  function selectTemplateForEditing(id) {
    return templatesController.select(id);
  }

  function renderQuestionInspector(q) {
    templatesView.renderInspector(q);
  }

  templatesController = createTemplatesController({
    model: state,
    refStore: refOptionsStore,
    view: templatesView,
    tplEditor,
    inlineEditor,
    getElement: $,
    postJson: (url, body) =>
      apiJson(url, { method: "POST", body: JSON.stringify(body) }),
    getJson: (url) => apiJson(url),
    deleteJson: (url) => apiJson(url, { method: "DELETE" }),
    cropImage: (canvas, box, opts) => cropQuestionPng(canvas, box, opts),
    exportFullPaperJpeg: (canvas, opts) => exportFullPaperJpeg(canvas, opts),
    renderPaperToCanvas: (source, target, opts) =>
      renderPaperToCanvas(source, target, opts),
    hooks: {
      setStatus,
      alert: (m) => alert(m),
      confirm: (m) => confirm(m),
      prompt: (m, d) => prompt(m, d),
      renderPaperMetaStrip: () => renderPaperMetaStrip(),
      getCurrentPaperCanvas: () => state.paperCanvas,
      getActiveTemplate: () => getActiveTemplate(),
    },
  });

  return {
    templatesView,
    templatesController,
    renderTemplateSelectors,
    selectTemplateForEditing,
    renderQuestionInspector,
  };
}
