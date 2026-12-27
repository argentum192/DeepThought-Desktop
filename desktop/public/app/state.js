export function createInitialState() {
  return {
    config: null,
    templates: [],
    taskPacks: [],
    view: "grade", // grade | daily | templates | settings
    settingsTab: "provider",
    dailyBusy: false,
    scanListing: null,
    stageMode: "preview", // 'preview' | 'graded' | 'inline-edit'
    paperIndex: 1,

    // Scanner folder & queue state
    folder: {
      configured: false,
      missing: false,
      error: "",
      folderPath: "",
      displayPath: "",
      folderName: "",
      sortOrder: "name-asc",
      unsupportedCount: 0,
      files: [], // [{ name, size, mtimeMs, mimeType, url }]
    },
    localQueue: [], // [{ id, name, file, size, mtimeMs }] when user imports multiple files locally
    queueFilter: "all", // 'all' | 'ungraded' | 'graded' | 'pending' | 'finalized'
    queueViewMode: "grouped", // 'grouped' | 'flat'
    queueCollapsed: false,
    queuePaneUserSet: false,
    activeSourceKind: "none", // 'none' | 'folder' | 'local' | 'sample'
    activeFileKey: "",
    activeFileName: "",
    activeFileSize: 0,
    activeFileMtime: 0,
    gradedCache: new Map(), // cacheKey -> { name, mtimeMs, templateId, templateName, questions, items, resultsById, manualScoresById, totals, totalMs }
    gradeRecords: {}, // fileName -> gradeRecord (persisted in grade-records.json)
    activeScanMeta: null, // current page side and template
    activeResolvedTemplateId: "",
    // Active paper image & grading session
    rawBitmap: null,
    paperRotation: 0,
    paperCanvas: null,
    gradeAbort: null,
    gradingBusy: false,
    autoNextSuppressedForRun: false,
    detailPaneCollapsed: false,

    // Template editor state
    editingTemplate: null,
    tplPaperCanvas: null,
    rubricGenByTemplate: new Map(), // templateId -> { requirements: '', referenceFiles: [] }
  };
}
