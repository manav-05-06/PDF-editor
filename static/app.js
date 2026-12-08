(() => {
  const SESSION_KEY = "pdf_editor_doc_id";

  const state = {
    docId: null,
    filename: "",
    pageCount: 0,
    pages: [],
    currentPage: 0,
    scale: 1.25,
    mode: "edit", // "edit" | "add"
    canUndo: false,
    spansByPage: {},
    draftEdits: {},
    addedTexts: {},
    selected: null, // { type: "span" | "added", pageIndex, id }
    editingInline: false,
    findOpen: false,
    findMatches: [], // [{ page_index, span_id, text, bbox }]
    imageBust: Date.now(),
  };

  const el = {
    fileInput: document.getElementById("file-input"),
    btnUpload: document.getElementById("btn-upload"),
    btnSample: document.getElementById("btn-sample"),
    btnFind: document.getElementById("btn-find"),
    btnUndo: document.getElementById("btn-undo"),
    btnDiscard: document.getElementById("btn-discard"),
    btnApply: document.getElementById("btn-apply"),
    btnDownload: document.getElementById("btn-download"),
    pendingCount: document.getElementById("pending-count"),
    docFilename: document.getElementById("doc-filename"),
    modeGroup: document.getElementById("mode-group"),
    modeEdit: document.getElementById("mode-edit"),
    modeAdd: document.getElementById("mode-add"),
    findBar: document.getElementById("find-bar"),
    findQuery: document.getElementById("find-query"),
    findReplace: document.getElementById("find-replace"),
    findCase: document.getElementById("find-case"),
    findStatus: document.getElementById("find-status"),
    btnReplaceAll: document.getElementById("btn-replace-all"),
    btnFindClose: document.getElementById("btn-find-close"),
    formatBar: document.getElementById("format-bar"),
    propText: document.getElementById("prop-text"),
    propFamily: document.getElementById("prop-family"),
    propSize: document.getElementById("prop-size"),
    propBold: document.getElementById("prop-bold"),
    propItalic: document.getElementById("prop-italic"),
    propColor: document.getElementById("prop-color"),
    propWrap: document.getElementById("prop-wrap"),
    bgGroup: document.getElementById("bg-group"),
    propBgEnabled: document.getElementById("prop-bg-enabled"),
    propBgColor: document.getElementById("prop-bg-color"),
    propDelete: document.getElementById("prop-delete"),
    emptyState: document.getElementById("empty-state"),
    dropZone: document.getElementById("drop-zone"),
    emptyUpload: document.getElementById("empty-upload"),
    emptySample: document.getElementById("empty-sample"),
    editorView: document.getElementById("editor-view"),
    pageList: document.getElementById("page-list"),
    pageStage: document.getElementById("page-stage"),
    pageImage: document.getElementById("page-image"),
    overlayLayer: document.getElementById("overlay-layer"),
    zoomControls: document.getElementById("zoom-controls"),
    zoomOut: document.getElementById("zoom-out"),
    zoomIn: document.getElementById("zoom-in"),
    zoomLabel: document.getElementById("zoom-label"),
    toast: document.getElementById("toast"),
  };

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add("hidden"), 2800);
  }

  function familyToCss(family) {
    if (family === "serif") return "Georgia, 'Times New Roman', serif";
    if (family === "mono") return "'Courier New', Menlo, monospace";
    return "Helvetica, Arial, sans-serif";
  }

  function getPendingEditsList() {
    const edits = [];
    for (const [pageStr, map] of Object.entries(state.draftEdits)) {
      const pageIndex = Number(pageStr);
      for (const item of Object.values(map)) {
        edits.push({
          action: item.deleted ? "delete" : "edit",
          page_index: pageIndex,
          text: item.text,
          orig_bbox: item.orig_bbox,
          origin: item.origin,
          dx: item.dx || 0,
          dy: item.dy || 0,
          size: item.size,
          color: item.color,
          family: item.family,
          bold: item.bold,
          italic: item.italic,
          original_font: item.original_font || null,
          rotate: item.rotate ?? null,
          format_modified: Boolean(item.formatModified),
          wrap: Boolean(item.wrap),
          box_width: item.boxWidth || null,
          bg_color: item.bgEnabled ? item.bgColor : null,
        });
      }
    }
    for (const [pageStr, list] of Object.entries(state.addedTexts)) {
      const pageIndex = Number(pageStr);
      for (const item of list) {
        if (!item.text.trim()) continue;
        edits.push({
          action: "add",
          page_index: pageIndex,
          text: item.text,
          x: item.x,
          y: item.y,
          size: item.size,
          color: item.color,
          family: item.family,
          bold: item.bold,
          italic: item.italic,
          wrap: Boolean(item.wrap),
          box_width: item.boxWidth || null,
        });
      }
    }
    return edits;
  }

  function pageHasDrafts(pageIndex) {
    const hasEdits = state.draftEdits[pageIndex] && Object.keys(state.draftEdits[pageIndex]).length > 0;
    const hasAdded = state.addedTexts[pageIndex] && state.addedTexts[pageIndex].length > 0;
    return Boolean(hasEdits || hasAdded);
  }

  function updateToolbarState() {
    const hasDoc = Boolean(state.docId);
    el.docFilename.classList.toggle("hidden", !hasDoc);
    el.modeGroup.classList.toggle("hidden", !hasDoc);
    el.btnFind.classList.toggle("hidden", !hasDoc);
    el.btnUndo.classList.toggle("hidden", !hasDoc);
    el.btnDiscard.classList.toggle("hidden", !hasDoc);
    el.btnApply.classList.toggle("hidden", !hasDoc);
    el.btnDownload.classList.toggle("hidden", !hasDoc);
    el.zoomControls.classList.toggle("hidden", !hasDoc);
    el.emptyState.classList.toggle("hidden", hasDoc);
    el.editorView.classList.toggle("hidden", !hasDoc);
    el.findBar.classList.toggle("hidden", !hasDoc || !state.findOpen);

    if (!hasDoc) return;

    el.docFilename.textContent = state.filename;
    const pending = getPendingEditsList().length;
    el.btnApply.disabled = pending === 0;
    el.btnDiscard.disabled = pending === 0;
    el.btnUndo.disabled = !state.canUndo;
    el.pendingCount.textContent = String(pending);
    el.pendingCount.classList.toggle("hidden", pending === 0);
    el.zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;

    el.modeEdit.classList.toggle("active", state.mode === "edit");
    el.modeAdd.classList.toggle("active", state.mode === "add");
    el.overlayLayer.classList.toggle("add-mode", state.mode === "add");
  }

  function renderSidebar() {
    el.pageList.innerHTML = "";
    for (let i = 0; i < state.pageCount; i++) {
      const btn = document.createElement("button");
      btn.className = `page-item${i === state.currentPage ? " active" : ""}`;

      const thumb = document.createElement("img");
      thumb.className = "page-thumb";
      thumb.alt = `Page ${i + 1}`;
      thumb.loading = "lazy";
      thumb.src = `/api/doc/${state.docId}/page/${i}/image?zoom=0.35&t=${state.imageBust}`;

      const footer = document.createElement("div");
      footer.className = "page-item-footer";
      footer.innerHTML = `<span>Page ${i + 1}</span>${pageHasDrafts(i) ? '<span class="page-dot" title="Unsaved edits"></span>' : ""}`;

      btn.appendChild(thumb);
      btn.appendChild(footer);
      btn.addEventListener("click", () => selectPage(i));
      el.pageList.appendChild(btn);
    }
  }

  function ensureDraftForSpan(pageIndex, spanId) {
    if (!state.draftEdits[pageIndex]) state.draftEdits[pageIndex] = {};
    if (!state.draftEdits[pageIndex][spanId]) {
      const span = (state.spansByPage[pageIndex] || []).find((s) => s.id === spanId);
      if (!span) return null;
      state.draftEdits[pageIndex][spanId] = {
        id: span.id,
        text: span.text,
        orig_bbox: span.bbox,
        origin: span.origin,
        dx: 0,
        dy: 0,
        size: span.size,
        color: span.color,
        family: span.family,
        bold: span.bold,
        italic: span.italic,
        original_font: span.original_font,
        rotate: span.rotate,
        formatModified: false,
        wrap: false,
        boxWidth: Math.max(120, span.bbox[2] - span.bbox[0]),
        bgEnabled: false,
        bgColor: "#ffffff",
        deleted: false,
      };
    }
    return state.draftEdits[pageIndex][spanId];
  }

  function getSelectedRecord() {
    if (!state.selected) return null;
    const { type, pageIndex, id } = state.selected;
    if (type === "added") {
      return (state.addedTexts[pageIndex] || []).find((a) => a.id === id) || null;
    }
    const draft = (state.draftEdits[pageIndex] || {})[id];
    if (draft) return draft;
    const span = (state.spansByPage[pageIndex] || []).find((s) => s.id === id);
    if (!span) return null;
    return {
      id: span.id,
      text: span.text,
      orig_bbox: span.bbox,
      origin: span.origin,
      dx: 0,
      dy: 0,
      size: span.size,
      color: span.color,
      family: span.family,
      bold: span.bold,
      italic: span.italic,
      original_font: span.original_font,
      rotate: span.rotate,
      formatModified: false,
      wrap: false,
      boxWidth: Math.max(120, span.bbox[2] - span.bbox[0]),
      bgEnabled: false,
      bgColor: "#ffffff",
      deleted: false,
    };
  }

  function updateFormatBar() {
    const rec = getSelectedRecord();
    if (!rec) {
      el.formatBar.classList.add("hidden");
      return;
    }
    el.formatBar.classList.remove("hidden");
    el.propText.value = rec.text;
    el.propText.disabled = Boolean(rec.deleted);
    el.propFamily.value = rec.family || "sans";
    el.propSize.value = Number(rec.size.toFixed(2));
    el.propBold.classList.toggle("active", Boolean(rec.bold));
    el.propItalic.classList.toggle("active", Boolean(rec.italic));
    el.propColor.value = rec.color || "#000000";
    el.propWrap.checked = Boolean(rec.wrap);

    const isSpan = state.selected.type === "span";
    el.bgGroup.classList.toggle("hidden", !isSpan);
    if (isSpan) {
      el.propBgEnabled.checked = Boolean(rec.bgEnabled);
      el.propBgColor.value = rec.bgColor || "#ffffff";
      el.propBgColor.disabled = !rec.bgEnabled;
    }
    el.propDelete.textContent = rec.deleted ? "Restore" : "Delete";
  }

  function mutateSelected(updater, skipOverlayRender = false) {
    if (!state.selected) return;
    const { type, pageIndex, id } = state.selected;
    if (type === "added") {
      const list = state.addedTexts[pageIndex] || [];
      const item = list.find((a) => a.id === id);
      if (!item) return;
      updater(item);
    } else {
      const draft = ensureDraftForSpan(pageIndex, id);
      if (!draft) return;
      updater(draft);
    }
    if (!skipOverlayRender) renderOverlay();
    renderSidebar();
    updateToolbarState();
    updateFormatBar();
  }

  function attachDragBehavior(box, getCoords, setCoords) {
    box.addEventListener("mousedown", (e) => {
      if (state.mode !== "edit" || state.editingInline) return;
      if (e.button !== 0 || e.target.tagName === "TEXTAREA") return;

      const startX = e.clientX;
      const startY = e.clientY;
      const orig = getCoords();
      let moved = false;

      const onMove = (me) => {
        const dxPx = me.clientX - startX;
        const dyPx = me.clientY - startY;
        if (!moved && Math.hypot(dxPx, dyPx) < 4) return;
        moved = true;
        box.classList.add("dragging");
        box.style.left = `${orig.leftPx + dxPx}px`;
        box.style.top = `${orig.topPx + dyPx}px`;
      };

      const onUp = (ue) => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        box.classList.remove("dragging");
        if (moved) {
          const dxPts = (ue.clientX - startX) / state.scale;
          const dyPts = (ue.clientY - startY) / state.scale;
          setCoords(dxPts, dyPts);
        }
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  function mountInlineEditor(box, rec) {
    box.innerHTML = "";
    const ta = document.createElement("textarea");
    ta.className = "inline-editor";
    ta.value = rec.text;
    ta.rows = Math.max(1, rec.text.split("\n").length);
    ta.style.fontFamily = familyToCss(rec.family);
    ta.style.fontSize = `${rec.size * state.scale}px`;
    ta.style.fontWeight = rec.bold ? "700" : "400";
    ta.style.fontStyle = rec.italic ? "italic" : "normal";
    ta.style.color = rec.color === "#ffffff" ? "#0f172a" : rec.color;
    ta.style.width = `${Math.max(120, (rec.boxWidth || 160) * state.scale)}px`;

    ta.addEventListener("input", () => {
      ta.rows = Math.max(1, ta.value.split("\n").length);
      mutateSelected((r) => {
        r.text = ta.value;
      }, true);
    });

    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        state.editingInline = false;
        renderOverlay();
      }
    });

    ta.addEventListener("blur", () => {
      state.editingInline = false;
      renderOverlay();
    });

    box.appendChild(ta);
    requestAnimationFrame(() => {
      ta.focus();
      ta.select();
    });
  }

  function renderOverlay() {
    const pageIndex = state.currentPage;
    const pageMeta = state.pages[pageIndex];
    if (!pageMeta) return;

    const w = pageMeta.width * state.scale;
    const h = pageMeta.height * state.scale;
    el.pageStage.style.width = `${w}px`;
    el.pageStage.style.height = `${h}px`;

    el.overlayLayer.innerHTML = "";
    const spans = state.spansByPage[pageIndex] || [];
    const drafts = state.draftEdits[pageIndex] || {};
    const pageHitIds = new Set(
      state.findMatches.filter((m) => m.page_index === pageIndex).map((m) => m.span_id)
    );

    for (const span of spans) {
      const draft = drafts[span.id];
      const [x0, y0, x1, y1] = span.bbox;
      const dx = draft ? draft.dx || 0 : 0;
      const dy = draft ? draft.dy || 0 : 0;
      const box = document.createElement("div");
      const isSelected =
        state.selected &&
        state.selected.type === "span" &&
        state.selected.pageIndex === pageIndex &&
        state.selected.id === span.id;

      box.className = "text-box";
      if (isSelected) box.classList.add("selected");
      if (pageHitIds.has(span.id)) box.classList.add("search-hit");
      if (draft) box.classList.add(draft.deleted ? "deleted" : "modified");

      const leftPx = (x0 + dx) * state.scale;
      const topPx = (y0 + dy) * state.scale;
      box.style.left = `${leftPx}px`;
      box.style.top = `${topPx}px`;
      box.style.minWidth = `${Math.max(12, (x1 - x0) * state.scale)}px`;
      box.style.minHeight = `${Math.max(12, (y1 - y0) * state.scale)}px`;

      if (isSelected && state.editingInline && draft && !draft.deleted) {
        mountInlineEditor(box, draft);
      } else if (draft && !draft.deleted) {
        if (draft.bgEnabled) {
          box.style.backgroundColor = draft.bgColor || "#ffffff";
        }
        const preview = document.createElement("span");
        preview.className = `text-box-preview${draft.wrap ? " wrap-preview" : ""}`;
        preview.textContent = draft.text;
        preview.style.fontFamily = familyToCss(draft.family);
        preview.style.fontSize = `${draft.size * state.scale}px`;
        preview.style.fontWeight = draft.bold ? "700" : "400";
        preview.style.fontStyle = draft.italic ? "italic" : "normal";
        preview.style.color = draft.color;
        if (draft.wrap && draft.boxWidth) {
          preview.style.width = `${draft.boxWidth * state.scale}px`;
        }
        box.appendChild(preview);
      } else {
        box.title = span.text;
      }

      box.addEventListener("click", (e) => {
        if (state.mode !== "edit") return;
        e.stopPropagation();
        state.selected = { type: "span", pageIndex, id: span.id };
        state.editingInline = false;
        renderOverlay();
        updateFormatBar();
      });

      box.addEventListener("dblclick", (e) => {
        if (state.mode !== "edit") return;
        e.stopPropagation();
        ensureDraftForSpan(pageIndex, span.id);
        state.selected = { type: "span", pageIndex, id: span.id };
        state.editingInline = true;
        renderOverlay();
        updateFormatBar();
      });

      attachDragBehavior(
        box,
        () => ({ leftPx, topPx }),
        (dxPts, dyPts) => {
          state.selected = { type: "span", pageIndex, id: span.id };
          mutateSelected((r) => {
            r.dx = (r.dx || 0) + dxPts;
            r.dy = (r.dy || 0) + dyPts;
          });
        }
      );

      el.overlayLayer.appendChild(box);
    }

    // Newly added text items
    const added = state.addedTexts[pageIndex] || [];
    for (const item of added) {
      const box = document.createElement("div");
      const isSelected =
        state.selected &&
        state.selected.type === "added" &&
        state.selected.pageIndex === pageIndex &&
        state.selected.id === item.id;

      const leftPx = item.x * state.scale;
      const topPx = item.y * state.scale;
      box.className = `text-box added${isSelected ? " selected" : ""}`;
      box.style.left = `${leftPx}px`;
      box.style.top = `${topPx}px`;

      if (isSelected && state.editingInline) {
        mountInlineEditor(box, item);
      } else {
        const preview = document.createElement("span");
        preview.className = `text-box-preview${item.wrap ? " wrap-preview" : ""}`;
        preview.textContent = item.text || "New text";
        preview.style.fontFamily = familyToCss(item.family);
        preview.style.fontSize = `${item.size * state.scale}px`;
        preview.style.fontWeight = item.bold ? "700" : "400";
        preview.style.fontStyle = item.italic ? "italic" : "normal";
        preview.style.color = item.color;
        if (item.wrap && item.boxWidth) {
          preview.style.width = `${item.boxWidth * state.scale}px`;
        }
        box.appendChild(preview);
      }

      box.addEventListener("click", (e) => {
        e.stopPropagation();
        state.selected = { type: "added", pageIndex, id: item.id };
        state.editingInline = false;
        renderOverlay();
        updateFormatBar();
      });

      box.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        state.selected = { type: "added", pageIndex, id: item.id };
        state.editingInline = true;
        renderOverlay();
        updateFormatBar();
      });

      attachDragBehavior(
        box,
        () => ({ leftPx, topPx }),
        (dxPts, dyPts) => {
          state.selected = { type: "added", pageIndex, id: item.id };
          mutateSelected((r) => {
            r.x += dxPts;
            r.y += dyPts;
          });
        }
      );

      el.overlayLayer.appendChild(box);
    }
  }

  async function selectPage(pageIndex) {
    state.currentPage = pageIndex;
    state.selected = null;
    state.editingInline = false;
    updateFormatBar();
    renderSidebar();

    const renderZoom = Math.max(2.0, state.scale);
    el.pageImage.src = `/api/doc/${state.docId}/page/${pageIndex}/image?zoom=${renderZoom}&t=${state.imageBust}`;

    if (!state.spansByPage[pageIndex]) {
      const res = await fetch(`/api/doc/${state.docId}/page/${pageIndex}/spans`);
      if (res.ok) {
        const data = await res.json();
        state.spansByPage[pageIndex] = data.spans;
      }
    }
    renderOverlay();
    updateToolbarState();
  }

  function loadDocResponse(data) {
    state.docId = data.doc_id;
    localStorage.setItem(SESSION_KEY, data.doc_id);
    state.filename = data.filename;
    state.pageCount = data.page_count;
    state.pages = data.pages;
    state.canUndo = Boolean(data.can_undo);
    state.spansByPage = {};
    state.draftEdits = {};
    state.addedTexts = {};
    state.selected = null;
    state.editingInline = false;
    state.findMatches = [];
    state.imageBust = Date.now();
    updateToolbarState();
    selectPage(0);
  }

  async function uploadFile(file) {
    if (!file) return;
    const form = new FormData();
    form.append("file", file);
    const res = await fetch("/api/upload", { method: "POST", body: form });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(err.detail || "Failed to load PDF");
      return;
    }
    const data = await res.json();
    loadDocResponse(data);
    showToast(`Loaded ${data.filename}`);
  }

  async function loadSample() {
    const res = await fetch("/api/sample", { method: "POST" });
    if (!res.ok) {
      showToast("Failed to create sample PDF");
      return;
    }
    const data = await res.json();
    loadDocResponse(data);
    showToast("Sample PDF loaded — double-click any text to edit!");
  }

  async function applyChanges() {
    const edits = getPendingEditsList();
    if (edits.length === 0) return true;
    el.btnApply.disabled = true;
    const res = await fetch(`/api/doc/${state.docId}/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ edits }),
    });
    if (!res.ok) {
      showToast("Failed to apply changes");
      updateToolbarState();
      return false;
    }
    const data = await res.json();
    state.pages = data.pages;
    state.canUndo = Boolean(data.can_undo);
    state.spansByPage = {};
    state.draftEdits = {};
    state.addedTexts = {};
    state.selected = null;
    state.editingInline = false;
    state.imageBust = Date.now();
    await selectPage(state.currentPage);
    showToast(`Applied ${edits.length} change${edits.length > 1 ? "s" : ""}`);
    return true;
  }

  async function undoLastApply() {
    const res = await fetch(`/api/doc/${state.docId}/undo`, { method: "POST" });
    if (!res.ok) {
      showToast("Nothing to undo");
      return;
    }
    const data = await res.json();
    state.pages = data.pages;
    state.canUndo = Boolean(data.can_undo);
    state.spansByPage = {};
    state.draftEdits = {};
    state.addedTexts = {};
    state.selected = null;
    state.editingInline = false;
    state.imageBust = Date.now();
    await selectPage(state.currentPage);
    showToast("Reverted last applied save");
  }

  async function runFind() {
    if (!state.docId) return;
    const q = el.findQuery.value;
    if (!q) {
      state.findMatches = [];
      el.findStatus.textContent = "";
      renderOverlay();
      return;
    }
    const cs = el.findCase.checked;
    const res = await fetch(
      `/api/doc/${state.docId}/find?q=${encodeURIComponent(q)}&case_sensitive=${cs}`
    );
    if (!res.ok) return;
    const data = await res.json();
    state.findMatches = data.matches || [];
    el.findStatus.textContent = `${data.total_matches} match${data.total_matches === 1 ? "" : "es"}`;
    if (state.findMatches.length > 0 && state.findMatches[0].page_index !== state.currentPage) {
      await selectPage(state.findMatches[0].page_index);
    } else {
      renderOverlay();
    }
  }

  async function runReplaceAll() {
    if (!state.docId) return;
    const query = el.findQuery.value;
    if (!query) return;
    const res = await fetch(`/api/doc/${state.docId}/replace`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query,
        replacement: el.findReplace.value,
        case_sensitive: el.findCase.checked,
      }),
    });
    if (!res.ok) {
      showToast("Replace failed");
      return;
    }
    const data = await res.json();
    state.pages = data.pages;
    state.canUndo = Boolean(data.can_undo);
    state.spansByPage = {};
    state.draftEdits = {};
    state.addedTexts = {};
    state.findMatches = [];
    el.findStatus.textContent = `Replaced ${data.replaced_count}`;
    state.imageBust = Date.now();
    await selectPage(state.currentPage);
    showToast(`Replaced ${data.replaced_count} occurrence${data.replaced_count === 1 ? "" : "s"}`);
  }

  function deleteSelected() {
    if (!state.selected) return;
    const { type, pageIndex, id } = state.selected;
    if (type === "added") {
      state.addedTexts[pageIndex] = (state.addedTexts[pageIndex] || []).filter((a) => a.id !== id);
      state.selected = null;
      state.editingInline = false;
      renderOverlay();
      renderSidebar();
      updateToolbarState();
      updateFormatBar();
    } else {
      mutateSelected((r) => {
        r.deleted = !r.deleted;
      });
    }
  }

  // Event Listeners
  el.btnUpload.addEventListener("click", () => el.fileInput.click());
  el.emptyUpload.addEventListener("click", () => el.fileInput.click());
  el.fileInput.addEventListener("change", (e) => {
    if (e.target.files[0]) uploadFile(e.target.files[0]);
    e.target.value = "";
  });

  el.btnSample.addEventListener("click", loadSample);
  el.emptySample.addEventListener("click", loadSample);

  ["dragenter", "dragover"].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropZone.classList.add("dragover");
    });
  });
  ["dragleave", "drop"].forEach((evt) => {
    el.dropZone.addEventListener(evt, (e) => {
      e.preventDefault();
      el.dropZone.classList.remove("dragover");
    });
  });
  el.dropZone.addEventListener("drop", (e) => {
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadFile(file);
  });

  el.modeEdit.addEventListener("click", () => {
    state.mode = "edit";
    updateToolbarState();
  });
  el.modeAdd.addEventListener("click", () => {
    state.mode = "add";
    state.selected = null;
    state.editingInline = false;
    updateFormatBar();
    updateToolbarState();
  });

  el.btnFind.addEventListener("click", () => {
    state.findOpen = !state.findOpen;
    updateToolbarState();
    if (state.findOpen) el.findQuery.focus();
  });
  el.btnFindClose.addEventListener("click", () => {
    state.findOpen = false;
    state.findMatches = [];
    updateToolbarState();
    renderOverlay();
  });
  el.findQuery.addEventListener("input", runFind);
  el.findCase.addEventListener("change", runFind);
  el.btnReplaceAll.addEventListener("click", runReplaceAll);

  el.overlayLayer.addEventListener("click", (e) => {
    if (state.mode === "add") {
      const rect = el.overlayLayer.getBoundingClientRect();
      const x = (e.clientX - rect.left) / state.scale;
      const y = (e.clientY - rect.top) / state.scale;
      const pageIndex = state.currentPage;
      if (!state.addedTexts[pageIndex]) state.addedTexts[pageIndex] = [];
      const id = `add_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
      state.addedTexts[pageIndex].push({
        id,
        text: "New text",
        x,
        y,
        size: 12,
        color: "#000000",
        family: "sans",
        bold: false,
        italic: false,
        wrap: false,
        boxWidth: 200,
      });
      state.mode = "edit";
      state.selected = { type: "added", pageIndex, id };
      state.editingInline = true;
      renderOverlay();
      renderSidebar();
      updateToolbarState();
      updateFormatBar();
    } else {
      state.selected = null;
      state.editingInline = false;
      renderOverlay();
      updateFormatBar();
    }
  });

  // Format bar controls
  el.propText.addEventListener("input", (e) => mutateSelected((r) => { r.text = e.target.value; }));
  el.propFamily.addEventListener("change", (e) => mutateSelected((r) => { r.family = e.target.value; r.formatModified = true; }));
  el.propSize.addEventListener("input", (e) => {
    const v = parseFloat(e.target.value);
    if (!Number.isNaN(v) && v >= 4) mutateSelected((r) => { r.size = v; r.formatModified = true; });
  });
  el.propBold.addEventListener("click", () => mutateSelected((r) => { r.bold = !r.bold; r.formatModified = true; }));
  el.propItalic.addEventListener("click", () => mutateSelected((r) => { r.italic = !r.italic; r.formatModified = true; }));
  el.propColor.addEventListener("input", (e) => mutateSelected((r) => { r.color = e.target.value; r.formatModified = true; }));
  el.propWrap.addEventListener("change", (e) => mutateSelected((r) => { r.wrap = e.target.checked; }));
  el.propBgEnabled.addEventListener("change", (e) => mutateSelected((r) => { r.bgEnabled = e.target.checked; }));
  el.propBgColor.addEventListener("input", (e) => mutateSelected((r) => { r.bgColor = e.target.value; }));
  el.propDelete.addEventListener("click", deleteSelected);

  el.btnApply.addEventListener("click", applyChanges);
  el.btnUndo.addEventListener("click", undoLastApply);
  el.btnDiscard.addEventListener("click", () => {
    state.draftEdits = {};
    state.addedTexts = {};
    state.selected = null;
    state.editingInline = false;
    renderOverlay();
    renderSidebar();
    updateToolbarState();
    updateFormatBar();
    showToast("Discarded unapplied drafts");
  });

  el.btnDownload.addEventListener("click", async () => {
    if (getPendingEditsList().length > 0) {
      const ok = await applyChanges();
      if (!ok) return;
    }
    window.location.href = `/api/doc/${state.docId}/download`;
  });

  el.zoomIn.addEventListener("click", () => {
    state.scale = Math.min(2.5, Math.round((state.scale + 0.15) * 100) / 100);
    renderOverlay();
    updateToolbarState();
  });
  el.zoomOut.addEventListener("click", () => {
    state.scale = Math.max(0.6, Math.round((state.scale - 0.15) * 100) / 100);
    renderOverlay();
    updateToolbarState();
  });

  // Keyboard Shortcuts
  window.addEventListener("keydown", (e) => {
    if (!state.docId) return;
    const isMeta = e.metaKey || e.ctrlKey;
    const activeTag = document.activeElement?.tagName;
    const isTyping = activeTag === "INPUT" || activeTag === "TEXTAREA" || activeTag === "SELECT";

    if (isMeta && e.key.toLowerCase() === "f") {
      e.preventDefault();
      state.findOpen = true;
      updateToolbarState();
      el.findQuery.focus();
      el.findQuery.select();
    } else if (isMeta && e.key.toLowerCase() === "s") {
      e.preventDefault();
      applyChanges();
    } else if (isMeta && e.key.toLowerCase() === "z" && !isTyping) {
      e.preventDefault();
      if (state.canUndo) undoLastApply();
    } else if ((e.key === "Delete" || e.key === "Backspace") && !isTyping && state.selected) {
      e.preventDefault();
      deleteSelected();
    } else if (e.key === "Escape") {
      if (state.findOpen) {
        state.findOpen = false;
        state.findMatches = [];
      }
      state.selected = null;
      state.editingInline = false;
      updateToolbarState();
      updateFormatBar();
      renderOverlay();
    }
  });

  // Restore last session on page load
  (async function restoreSession() {
    const savedId = localStorage.getItem(SESSION_KEY);
    if (savedId) {
      const res = await fetch(`/api/doc/${savedId}/info`);
      if (res.ok) {
        const data = await res.json();
        loadDocResponse(data);
        return;
      }
      localStorage.removeItem(SESSION_KEY);
    }
    updateToolbarState();
  })();
})();
