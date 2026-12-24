(() => {
  const SESSION_KEY = "pdf_editor_doc_id";

  const state = {
    docId: null,
    filename: "",
    pageCount: 0,
    pages: [],
    currentPage: 0,
    scale: 1.25,
    mode: "edit", // "edit" | "images" | "add"
    canUndo: false,
    spansByPage: {},
    imagesByPage: {},
    draftEdits: {},
    addedTexts: {},
    draftImages: {}, // changes to images already in the PDF
    addedImages: {},
    selected: null, // { type: "span" | "added" | "image" | "addedImage", pageIndex, id }
    busy: false, // a save is running
    editingInline: false,
    findOpen: false,
    findMatches: [], // [{ page_index, span_id, text, bbox }]
    version: 0, // goes up whenever the document changes
  };

  const el = {
    fileInput: document.getElementById("file-input"),
    imageInput: document.getElementById("image-input"),
    btnAddImage: document.getElementById("btn-add-image"),
    imageBar: document.getElementById("image-bar"),
    imageReplace: document.getElementById("image-replace"),
    imageDelete: document.getElementById("image-delete"),
    passwordDialog: document.getElementById("password-dialog"),
    passwordMessage: document.getElementById("password-message"),
    passwordInput: document.getElementById("password-input"),
    passwordCancel: document.getElementById("password-cancel"),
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
    modeImages: document.getElementById("mode-images"),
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
    workspace: document.getElementById("workspace"),
    emptyState: document.getElementById("empty-state"),
    dropZone: document.getElementById("drop-zone"),
    engineStatus: document.getElementById("engine-status"),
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
    // Longer messages stay up long enough to read
    toastTimer = setTimeout(() => el.toast.classList.add("hidden"), Math.max(2800, msg.length * 70));
  }

  // The PDF engine runs on this device, in the background. See engine-worker.js.
  const engine = new Worker("static/engine-worker.js?v=3.0", { type: "module" });
  const waiting = new Map(); // request id -> function that finishes it
  let lastRequestId = 0;
  let engineBroken = false;

  engine.addEventListener("message", ({ data: { id, ...reply } }) => {
    waiting.get(id)(reply);
    waiting.delete(id);
  });
  // Only when the worker itself can't start; failed requests are answered normally
  engine.addEventListener("error", () => {
    engineBroken = true;
    for (const finish of waiting.values()) finish(brokenReply());
    waiting.clear();
  });

  function brokenReply() {
    const message = "The editor could not start. Reload the page, or try an up-to-date browser.";
    return { ok: false, error: { code: "", message } };
  }

  // Ask the engine for something. Never throws: resolves to { ok, data } or { ok, error: { code, message } }
  function request(op, args = {}) {
    if (engineBroken) return Promise.resolve(brokenReply());
    return new Promise((resolve) => {
      const id = ++lastRequestId;
      waiting.set(id, resolve);
      engine.postMessage({ id, op, args });
    });
  }

  function clearDrafts() {
    state.draftEdits = {};
    state.addedTexts = {};
    state.draftImages = {};
    state.addedImages = {};
    state.selected = null;
    state.editingInline = false;
  }

  function confirmLosingDrafts(action) {
    const count = getPendingEditsList().length;
    if (count === 0) return true;
    return window.confirm(
      `You have ${count} change${count === 1 ? "" : "s"} you haven't applied. ${action} will discard ${count === 1 ? "it" : "them"}. Continue?`
    );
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
    for (const [pageStr, map] of Object.entries(state.draftImages)) {
      for (const item of Object.values(map)) {
        edits.push({
          action: item.deleted ? "delete_image" : "edit_image",
          page_index: Number(pageStr),
          image_index: item.index,
          orig_bbox: item.origBbox,
          bbox: item.bbox,
          image_data: item.deleted || !item.newData ? null : base64Of(item.newData),
        });
      }
    }
    for (const [pageStr, list] of Object.entries(state.addedImages)) {
      for (const item of list) {
        edits.push({
          action: "add_image",
          page_index: Number(pageStr),
          bbox: item.bbox,
          image_data: base64Of(item.newData),
        });
      }
    }
    return edits;
  }

  function base64Of(dataUrl) {
    return dataUrl.slice(dataUrl.indexOf(",") + 1);
  }

  function pageHasDrafts(pageIndex) {
    return [state.draftEdits, state.addedTexts, state.draftImages, state.addedImages].some(
      (drafts) => Object.keys(drafts[pageIndex] || {}).length > 0
    );
  }

  function updateToolbarState() {
    const hasDoc = Boolean(state.docId);
    el.docFilename.classList.toggle("hidden", !hasDoc);
    el.modeGroup.classList.toggle("hidden", !hasDoc);
    el.btnAddImage.classList.toggle("hidden", !hasDoc);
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
    el.btnApply.disabled = pending === 0 || state.busy;
    el.btnDiscard.disabled = pending === 0;
    el.btnUndo.disabled = !state.canUndo;
    el.pendingCount.textContent = String(pending);
    el.pendingCount.classList.toggle("hidden", pending === 0);
    el.zoomLabel.textContent = `${Math.round(state.scale * 100)}%`;

    el.modeEdit.classList.toggle("active", state.mode === "edit");
    el.modeImages.classList.toggle("active", state.mode === "images");
    el.modeAdd.classList.toggle("active", state.mode === "add");
    el.overlayLayer.classList.toggle("image-mode", state.mode === "images");
    el.overlayLayer.classList.toggle("add-mode", state.mode === "add");
  }

  // Sidebar pictures are drawn one at a time, once scrolled into view, and kept until the page
  // list is for another document. After a change the old picture stays until the new one is ready.
  const BLANK_IMAGE = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=";
  const thumbs = new Map(); // page index -> { url, version }
  let thumbQueue = Promise.resolve();
  const thumbObserver = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) {
      if (!isIntersecting) continue;
      thumbObserver.unobserve(target);
      const pageIndex = Number(target.dataset.page);
      const { version } = state;
      const url = thumbs.get(pageIndex)?.url;
      thumbs.set(pageIndex, { url, version });
      thumbQueue = thumbQueue.then(() => drawThumb(pageIndex, version));
    }
  });

  async function drawThumb(pageIndex, version) {
    if (version !== state.version) return;
    const res = await request("page_image", { page: pageIndex, zoom: 0.35 });
    if (version !== state.version || !res.ok) return;
    const old = thumbs.get(pageIndex)?.url;
    const url = URL.createObjectURL(res.data);
    thumbs.set(pageIndex, { url, version });
    const img = el.pageList.querySelector(`img[data-page="${pageIndex}"]`);
    if (img) img.src = url;
    if (old) URL.revokeObjectURL(old);
  }

  function clearThumbs() {
    for (const { url } of thumbs.values()) if (url) URL.revokeObjectURL(url);
    thumbs.clear();
  }

  function renderSidebar() {
    thumbObserver.disconnect();
    el.pageList.innerHTML = "";
    for (let i = 0; i < state.pageCount; i++) {
      const btn = document.createElement("button");
      btn.className = `page-item${i === state.currentPage ? " active" : ""}`;

      const thumb = document.createElement("img");
      thumb.className = "page-thumb";
      thumb.alt = `Page ${i + 1}`;
      thumb.dataset.page = i;
      thumb.style.aspectRatio = `${state.pages[i].width} / ${state.pages[i].height}`;
      thumb.src = thumbs.get(i)?.url || BLANK_IMAGE;
      if (thumbs.get(i)?.version !== state.version) thumbObserver.observe(thumb);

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
    const image = getSelectedImage();
    el.imageBar.classList.toggle("hidden", !image);
    if (image) {
      el.imageDelete.textContent = image.deleted ? "Restore" : "Delete";
      el.imageReplace.disabled = Boolean(image.deleted);
    }
    const rec = image ? null : getSelectedRecord();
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

  // Opening the editor starts a draft; forget it if nothing was actually changed
  function dropUnchangedDraft(rec) {
    for (const [pageIndex, map] of Object.entries(state.draftEdits)) {
      if (map[rec.id] !== rec) continue;
      const span = (state.spansByPage[pageIndex] || []).find((s) => s.id === rec.id);
      const changed =
        !span || rec.text !== span.text || rec.dx || rec.dy ||
        rec.formatModified || rec.wrap || rec.bgEnabled || rec.deleted;
      if (!changed) delete map[rec.id];
    }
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
      dropUnchangedDraft(rec);
      renderOverlay();
      renderSidebar();
      updateToolbarState();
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
    renderImages(pageIndex, pageMeta); // first, so text boxes sit above images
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

  // ---------- images ----------

  const IMAGE_MIN_SIZE = 8; // points
  const IMAGE_MAX_SIDE = 4000; // pixels; bigger photos are scaled down
  const HANDLES = [
    // [x, y] position on the box, 0..1; 0.5 marks a side handle
    [0, 0, "nwse-resize"], [0.5, 0, "ns-resize"], [1, 0, "nesw-resize"], [1, 0.5, "ew-resize"],
    [1, 1, "nwse-resize"], [0.5, 1, "ns-resize"], [0, 1, "nesw-resize"], [0, 0.5, "ew-resize"],
  ];

  function getSelectedImage() {
    if (!state.selected) return null;
    const { type, pageIndex, id } = state.selected;
    if (type === "addedImage") {
      return (state.addedImages[pageIndex] || []).find((item) => item.id === id) || null;
    }
    if (type !== "image") return null;
    const draft = (state.draftImages[pageIndex] || {})[id];
    if (draft) return draft;
    const image = (state.imagesByPage[pageIndex] || []).find((item) => item.id === id);
    return image ? { ...image, origBbox: image.bbox } : null;
  }

  // Copy the image's area from the rendered page, to show while it is being moved
  function capturePreview(pageIndex, [x0, y0, x1, y1]) {
    const page = el.pageImage;
    if (!page.complete || !page.naturalWidth) return "";
    const ratio = page.naturalWidth / state.pages[pageIndex].width;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round((x1 - x0) * ratio));
    canvas.height = Math.max(1, Math.round((y1 - y0) * ratio));
    canvas.getContext("2d").drawImage(page, -x0 * ratio, -y0 * ratio);
    return canvas.toDataURL();
  }

  function mutateSelectedImage(updater) {
    if (!state.selected) return;
    const { type, pageIndex, id } = state.selected;
    let item = getSelectedImage();
    if (!item) return;
    if (type === "image" && !(state.draftImages[pageIndex] || {})[id]) {
      item.preview = capturePreview(pageIndex, item.origBbox);
      state.draftImages[pageIndex] = { ...state.draftImages[pageIndex], [id]: item };
    }
    updater(item);
    const moved = item.origBbox && item.bbox.some((v, i) => Math.abs(v - item.origBbox[i]) > 0.01);
    if (type === "image" && !moved && !item.deleted && !item.newData) {
      delete state.draftImages[pageIndex][id]; // back to how it was
    }
    renderOverlay();
    renderSidebar();
    updateToolbarState();
    updateFormatBar();
  }

  function placeBox(node, [x0, y0, x1, y1]) {
    node.style.left = `${x0 * state.scale}px`;
    node.style.top = `${y0 * state.scale}px`;
    node.style.width = `${(x1 - x0) * state.scale}px`;
    node.style.height = `${(y1 - y0) * state.scale}px`;
  }

  function renderImages(pageIndex, pageMeta) {
    const drafts = state.draftImages[pageIndex] || {};
    for (const image of state.imagesByPage[pageIndex] || []) {
      const draft = drafts[image.id];
      if (draft) {
        const ghost = document.createElement("div");
        ghost.className = "image-ghost";
        placeBox(ghost, image.bbox);
        el.overlayLayer.appendChild(ghost);
      }
    }
    for (const image of state.imagesByPage[pageIndex] || []) {
      renderImageBox("image", pageIndex, pageMeta, drafts[image.id] || image, Boolean(drafts[image.id]));
    }
    for (const item of state.addedImages[pageIndex] || []) {
      renderImageBox("addedImage", pageIndex, pageMeta, item, true);
    }
  }

  function renderImageBox(type, pageIndex, pageMeta, item, isDraft) {
    const isSelected =
      state.selected && state.selected.type === type &&
      state.selected.pageIndex === pageIndex && state.selected.id === item.id;
    const box = document.createElement("div");
    box.className = "image-box";
    if (isDraft) box.classList.add(type === "addedImage" ? "added" : item.deleted ? "deleted" : "modified");
    if (isSelected) box.classList.add("selected");
    placeBox(box, item.bbox);
    box.title = item.deleted ? "Image will be deleted" : "Image";

    const source = item.newData || item.preview;
    if (isDraft && !item.deleted && source) {
      const img = document.createElement("img");
      img.src = source;
      img.alt = "";
      img.draggable = false;
      box.appendChild(img);
    }

    const select = () => {
      state.selected = { type, pageIndex, id: item.id };
      state.editingInline = false;
    };
    box.addEventListener("click", (e) => {
      if (state.mode === "add") return;
      e.stopPropagation();
      select();
      renderOverlay();
      updateFormatBar();
    });

    if (!item.deleted) {
      const [x0, y0, x1, y1] = item.bbox;
      // A scanned page is one big image: only drag it once selected, to avoid accidents
      const fillsPage = (x1 - x0) * (y1 - y0) > 0.8 * pageMeta.width * pageMeta.height;
      box.addEventListener("mousedown", (e) => {
        if (state.mode === "add" || (fillsPage && !isSelected)) return;
        trackImageDrag(e, box, select, (dx, dy) => [x0 + dx, y0 + dy, x1 + dx, y1 + dy]);
      });
      if (isSelected) {
        for (const [hx, hy, cursor] of HANDLES) {
          const handle = document.createElement("div");
          handle.className = "image-handle";
          handle.style.left = `${hx * 100}%`;
          handle.style.top = `${hy * 100}%`;
          handle.style.cursor = cursor;
          handle.addEventListener("mousedown", (e) => {
            e.stopPropagation();
            trackImageDrag(e, box, select, (dx, dy) => resizedBox(item.bbox, hx, hy, dx, dy));
          });
          box.appendChild(handle);
        }
      }
    }
    el.overlayLayer.appendChild(box);
  }

  function resizedBox([x0, y0, x1, y1], hx, hy, dx, dy) {
    const w = x1 - x0;
    const h = y1 - y0;
    let newW = hx === 0.5 ? w : Math.max(IMAGE_MIN_SIZE, hx === 1 ? w + dx : w - dx);
    let newH = hy === 0.5 ? h : Math.max(IMAGE_MIN_SIZE, hy === 1 ? h + dy : h - dy);
    if (hx !== 0.5 && hy !== 0.5) {
      const scale = Math.max(newW / w, newH / h); // corners keep the proportions
      newW = w * scale;
      newH = h * scale;
    }
    const left = hx === 0 ? x1 - newW : x0;
    const top = hy === 0 ? y1 - newH : y0;
    return [left, top, left + newW, top + newH];
  }

  let ignoreNextClick = false;
  function trackImageDrag(e, box, select, boxFor) {
    if (e.button !== 0) return;
    e.preventDefault();
    if (state.editingInline) document.activeElement?.blur();
    let moved = false;
    const at = (me) => boxFor((me.clientX - e.clientX) / state.scale, (me.clientY - e.clientY) / state.scale);

    const onMove = (me) => {
      if (!moved && Math.hypot(me.clientX - e.clientX, me.clientY - e.clientY) < 4) return;
      moved = true;
      box.classList.add("dragging");
      placeBox(box, at(me));
    };
    const onUp = (ue) => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (!moved) return;
      select();
      mutateSelectedImage((item) => {
        item.bbox = at(ue);
      });
      // The browser may send the page a click when a drag ends; it must not clear the selection
      ignoreNextClick = true;
      setTimeout(() => { ignoreNextClick = false; }, 0);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  // Returns { data, width, height }. PNG and JPEG are kept as they are; anything else the
  // browser can show, and oversized photos, are converted.
  async function readImageFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const { naturalWidth: width, naturalHeight: height } = img;
      if (!width || !height) throw new Error("empty image");
      const shrink = Math.min(1, IMAGE_MAX_SIDE / Math.max(width, height));
      const isJpeg = file.type === "image/jpeg";
      if (shrink === 1 && (isJpeg || file.type === "image/png")) {
        return { data: await readAsDataUrl(file), width, height };
      }
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(width * shrink);
      canvas.height = Math.round(height * shrink);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      return { data: isJpeg ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png"), width, height };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Largest box with the picture's proportions, centred in the given box
  function fitInside([x0, y0, x1, y1], width, height) {
    const scale = Math.min((x1 - x0) / width, (y1 - y0) / height);
    const w = width * scale;
    const h = height * scale;
    const left = (x0 + x1 - w) / 2;
    const top = (y0 + y1 - h) / 2;
    return [left, top, left + w, top + h];
  }

  let imagePickAction = null; // "add" | "replace"
  function pickImage(action) {
    imagePickAction = action;
    el.imageInput.click();
  }

  async function useImageFile(file) {
    const action = imagePickAction;
    const docId = state.docId;
    const target = state.selected;
    const pageIndex = state.currentPage;
    let picture;
    try {
      picture = await readImageFile(file);
    } catch {
      showToast("That image could not be read. Try a PNG or JPEG.");
      return;
    }
    if (state.docId !== docId) return;

    if (action === "replace") {
      state.selected = target;
      mutateSelectedImage((item) => {
        item.bbox = fitInside(item.bbox, picture.width, picture.height);
        item.newData = picture.data;
      });
      return;
    }
    const page = state.pages[pageIndex];
    const size = Math.min(page.width, page.height) * 0.4;
    const cx = page.width / 2;
    const cy = page.height / 2;
    const id = `img_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`;
    if (!state.addedImages[pageIndex]) state.addedImages[pageIndex] = [];
    state.addedImages[pageIndex].push({
      id,
      bbox: fitInside([cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2], picture.width, picture.height),
      newData: picture.data,
    });
    if (state.mode === "add") state.mode = "edit";
    state.selected = { type: "addedImage", pageIndex, id };
    renderOverlay();
    renderSidebar();
    updateToolbarState();
    updateFormatBar();
  }

  // ---------- pages and documents ----------

  async function selectPage(pageIndex) {
    state.currentPage = pageIndex;
    state.selected = null;
    state.editingInline = false;
    updateFormatBar();
    renderSidebar();

    const { version } = state;
    showPageImage(pageIndex);

    if (!state.spansByPage[pageIndex]) {
      const res = await request("page_contents", { page: pageIndex });
      if (version !== state.version) return; // the document changed meanwhile
      if (res.ok) {
        state.spansByPage[pageIndex] = res.data.spans;
        state.imagesByPage[pageIndex] = res.data.images;
      } else {
        showToast(res.error.message || "Could not read this page");
      }
    }
    renderOverlay();
    updateToolbarState();
  }

  async function showPageImage(pageIndex) {
    const { version } = state;
    const res = await request("page_image", { page: pageIndex, zoom: Math.max(2.0, state.scale) });
    if (version !== state.version || pageIndex !== state.currentPage) return;
    const old = el.pageImage.src;
    el.pageImage.src = res.ok ? URL.createObjectURL(res.data) : BLANK_IMAGE;
    if (old.startsWith("blob:")) URL.revokeObjectURL(old);
    if (!res.ok) showToast(res.error.message || "Could not show this page");
  }

  let warnedNotSaved = false;

  // Take over the engine's version of the document. Drafts refer to the old one, so they go.
  function useEngineDoc(data) {
    state.pageCount = data.page_count;
    state.pages = data.pages;
    state.canUndo = Boolean(data.can_undo);
    state.spansByPage = {};
    state.imagesByPage = {};
    state.version += 1;
    clearDrafts();
    if (!data.saved && !warnedNotSaved) {
      warnedNotSaved = true;
      window.alert("This browser can't store your document. You can keep editing, but download it before closing this tab.");
    }
  }

  function loadDocResponse(data) {
    state.docId = data.doc_id;
    localStorage.setItem(SESSION_KEY, data.doc_id);
    state.filename = data.filename;
    state.findMatches = [];
    clearThumbs();
    el.pageImage.src = BLANK_IMAGE;
    useEngineDoc(data);
    updateToolbarState();
    selectPage(0);
  }

  // Resolves to the typed password, or null if cancelled
  function askPassword(message) {
    el.passwordMessage.textContent = message;
    el.passwordInput.value = "";
    el.passwordDialog.returnValue = "";
    el.passwordDialog.showModal();
    el.passwordInput.focus();
    return new Promise((resolve) => {
      el.passwordDialog.addEventListener(
        "close",
        () => {
          const password = el.passwordInput.value;
          el.passwordInput.value = "";
          resolve(el.passwordDialog.returnValue === "open" ? password : null);
        },
        { once: true }
      );
    });
  }

  async function uploadFile(file) {
    if (!file || !confirmLosingDrafts("Opening another PDF")) return;
    let password = "";
    for (;;) {
      const res = await request("open", { file, password });
      if (res.ok) {
        loadDocResponse(res.data);
        showToast(`Loaded ${res.data.filename}`);
        return;
      }
      if (res.error.code !== "password_required") {
        showToast(res.error.message || "Failed to load PDF");
        return;
      }
      password = await askPassword(res.error.message);
      if (password === null) return;
    }
  }

  async function loadSample() {
    if (!confirmLosingDrafts("Opening the sample")) return;
    const res = await request("sample");
    if (!res.ok) {
      showToast(res.error.message || "Failed to create sample PDF");
      return;
    }
    loadDocResponse(res.data);
    showToast("Sample PDF loaded — double-click any text to edit!");
  }

  function setBusy(busy) {
    state.busy = busy;
    // Anything edited during a save would be lost when the new version arrives
    for (const area of [el.workspace, el.formatBar, el.imageBar]) area.inert = busy;
    updateToolbarState();
  }

  // Make a change to the document, one at a time: a second click must not apply it twice.
  // Returns the new document, or null if it failed; drafts are kept in that case.
  async function save(op, args, failure) {
    if (state.busy) return null;
    setBusy(true);
    try {
      const res = await request(op, args);
      if (res.ok) {
        useEngineDoc(res.data);
        await selectPage(state.currentPage);
        return res.data;
      }
      showToast(res.error.message || failure);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function applyChanges() {
    const edits = getPendingEditsList();
    if (edits.length === 0) return true;
    if (!(await save("apply", { edits }, "Failed to apply changes"))) return false;
    showToast(`Applied ${edits.length} change${edits.length > 1 ? "s" : ""}`);
    return true;
  }

  async function undoLastApply() {
    if (!confirmLosingDrafts("Undoing the last save")) return;
    if (await save("undo", {}, "Nothing to undo")) showToast("Reverted last applied save");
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
    const res = await request("find", { query: q, case_sensitive: el.findCase.checked });
    if (!res.ok || q !== el.findQuery.value) return; // failed, or already searching for something else
    const { data } = res;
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
    // Save unapplied changes first so replacing doesn't discard them
    if (!(await applyChanges())) return;
    const data = await save(
      "replace",
      { query, replacement: el.findReplace.value, case_sensitive: el.findCase.checked },
      "Replace failed"
    );
    if (!data) return;
    state.findMatches = [];
    renderOverlay();
    el.findStatus.textContent = `Replaced ${data.replaced_count}`;
    showToast(`Replaced ${data.replaced_count} occurrence${data.replaced_count === 1 ? "" : "s"}`);
  }

  function deleteSelected() {
    if (!state.selected) return;
    const { type, pageIndex, id } = state.selected;
    if (type === "image") {
      mutateSelectedImage((item) => {
        item.deleted = !item.deleted;
      });
    } else if (type === "added" || type === "addedImage") {
      const lists = type === "added" ? state.addedTexts : state.addedImages;
      lists[pageIndex] = (lists[pageIndex] || []).filter((a) => a.id !== id);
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

  el.btnAddImage.addEventListener("click", () => pickImage("add"));
  el.imageReplace.addEventListener("click", () => pickImage("replace"));
  el.imageDelete.addEventListener("click", deleteSelected);
  el.imageInput.addEventListener("change", (e) => {
    if (e.target.files[0]) useImageFile(e.target.files[0]);
    e.target.value = "";
  });
  el.passwordCancel.addEventListener("click", () => el.passwordDialog.close());

  // Closing or reloading the tab would lose unapplied changes, so the browser asks first
  window.addEventListener("beforeunload", (e) => {
    if (getPendingEditsList().length === 0) return;
    e.preventDefault();
    e.returnValue = "";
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
  el.modeImages.addEventListener("click", () => {
    state.mode = "images";
    state.selected = null;
    state.editingInline = false;
    renderOverlay();
    updateFormatBar();
    updateToolbarState();
    const page = state.currentPage;
    if (![...(state.imagesByPage[page] || []), ...(state.addedImages[page] || [])].length) {
      showToast("This page has no images. Logos and stamps drawn as shapes can't be edited.");
    }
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
    if (ignoreNextClick) return;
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
    clearDrafts();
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
    const res = await request("current_file");
    if (!res.ok) {
      showToast(res.error.message || "Download failed");
      return;
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(res.data);
    link.download = `edited_${state.filename}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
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

  // Get the engine ready and reopen the last document
  (async function start() {
    updateToolbarState();
    const savedId = localStorage.getItem(SESSION_KEY);
    // Both are asked for now, so a PDF the user picks meanwhile is opened after them
    const starting = request("start");
    const restoring = savedId ? request("restore", { id: savedId }) : null;

    const started = await starting;
    el.engineStatus.textContent = started.ok ? "" : started.error.message;
    const restored = await restoring;
    if (restored?.ok) loadDocResponse(restored.data);
    else if (restored?.error.code === "not_found") localStorage.removeItem(SESSION_KEY);
  })();
})();
