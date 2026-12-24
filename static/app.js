(() => {
  "use strict";

  const LAST_DOC_KEY = "pdf_editor_doc_id";
  const MAX_UNDO = 100;
  const LINE_HEIGHT = 1.2; // the engine's line spacing
  const NEW_TEXT_ASCENT = 0.85; // the engine puts new text's baseline this far (x size) below its top
  const NEW_TEXT = { size: 12, color: "#000000", family: "sans", bold: false, italic: false };
  const FONTS = {
    sans: "Helvetica, Arial, sans-serif",
    serif: "'Times New Roman', Times, serif",
    mono: "'Courier New', Courier, monospace",
  };
  const MAX_PICTURE_PIXELS = 16e6; // of a page; more can crash phones
  const DRAG_START = 4; // pixels the pointer moves before a click becomes a drag
  const BLANK_IMAGE = "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=";

  const $ = (id) => document.getElementById(id);
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const isTouch = matchMedia("(hover: none)").matches;
  const Click = isTouch ? "Tap" : "Click";

  const state = {
    docId: null,
    filename: "",
    pages: [], // [{ width, height }] in points
    spans: [], // page -> its original texts, once read
    images: [], // page -> its original images, once read
    originals: new Map(), // id -> item, for everything read so far
    items: [], // the user's changes, see below
    undo: [],
    redo: [],
    downloaded: null, // `items` as last downloaded
    selected: null, // id of the selected image
    tool: "edit", // "edit" | "text" (placing new text) | "images" (clicks go through text)
    current: 0, // page being looked at
    scale: 1, // pixels per point
    fit: true, // keep the page as wide as the window
  };

  // The item being typed or dragged, as it is right now. It joins state.items when done.
  let live = null;
  let typing = null; // { start, box, input } while a text is open for typing
  let press = null; // the mouse button or finger that is down, see "clicking and dragging"
  const find = { open: false, hits: [], at: 0 }; // hits: ids of texts with a match, in page order

  // ---------- messages ----------

  let toastTimer = 0;
  // `action` is an optional { label, run } button. `lasting` keeps the message until the next one.
  function toast(message, { action, lasting } = {}) {
    $("toast-text").textContent = message;
    $("toast-action").classList.toggle("hidden", !action);
    $("toast-action").textContent = action?.label || "";
    $("toast-action").onclick = () => {
      hideToast();
      action.run();
    };
    $("toast").classList.remove("hidden");
    clearTimeout(toastTimer);
    if (!lasting) toastTimer = setTimeout(hideToast, Math.max(action ? 6000 : 3500, message.length * 70));
  }

  function hideToast() {
    $("toast").classList.add("hidden");
  }

  // ---------- the PDF engine ----------
  // Runs on this device, in the background. See engine-worker.js.

  const engine = new Worker("static/engine-worker.js?v=4.0", { type: "module" });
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

  // Never throws: resolves to { ok, data } or { ok, error: { code, message } }
  function request(op, args = {}) {
    if (engineBroken) return Promise.resolve(brokenReply());
    return new Promise((resolve) => {
      const id = ++lastRequestId;
      waiting.set(id, resolve);
      engine.postMessage({ id, op, args });
    });
  }

  // ---------- changes ----------
  // The opened PDF never changes. What the user does is a list of items, which the engine
  // applies whenever it draws a page or makes the download. Items are replaced, never modified,
  // so undo only has to remember earlier lists. All positions are in points on the page as shown.
  //
  // text:  { id, kind, page, span, angle, text, origin, size, color, family, bold, italic,
  //          restyled, width, cover, deleted }
  // image: { id, kind, page, source, bbox, picture, deleted }
  //
  // `span` / `source` is the original in the PDF, or null for something the user added.
  // `origin` is where the first line's baseline starts. `width` is set for text that wraps.

  function textFromSpan(page, rotation, span) {
    const { id, text, origin, size, color, family, bold, italic } = span;
    const angle = (span.rotate - rotation + 360) % 360; // counterclockwise, as seen on screen
    return {
      id, kind: "text", page, span, angle, text, origin, size, color, family, bold, italic,
      restyled: false, width: null, cover: null, deleted: false,
    };
  }

  function imageFromSource(page, source) {
    return { id: source.id, kind: "image", page, source, bbox: source.bbox, picture: null, deleted: false };
  }

  const newId = () => `new_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;

  function getItem(id) {
    return state.items.find((item) => item.id === id) || state.originals.get(id);
  }

  const COMPARED = ["text", "size", "color", "family", "bold", "italic", "width", "cover", "picture", "deleted"];
  function sameItem(a, b) {
    return String(a.origin) === String(b.origin) && String(a.bbox) === String(b.bbox) &&
      COMPARED.every((key) => a[key] === b[key]);
  }

  function isAsOriginal(item) {
    if (item.span) return sameItem(item, textFromSpan(item.page, 0, item.span));
    if (item.source) return sameItem(item, imageFromSource(item.page, item.source));
    return item.deleted;
  }

  // The list with this item changed. Something put back to how it was leaves the list.
  function withItem(items, item) {
    const before = items.find((other) => other.id === item.id);
    if (before && sameItem(before, item)) return items;
    if (isAsOriginal(item)) return before ? items.filter((other) => other !== before) : items;
    return before ? items.map((other) => (other === before ? item : other)) : [...items, item];
  }

  // Make a change the user can undo. Returns false if nothing was different.
  function commit(items) {
    if (items === state.items) return false;
    state.undo.push(state.items);
    if (state.undo.length > MAX_UNDO) state.undo.shift();
    state.redo = [];
    useItems(items);
    return true;
  }

  // Returns the pages that look different now
  function useItems(items) {
    const before = new Set(state.items);
    const after = new Set(items);
    const different = [...state.items.filter((i) => !after.has(i)), ...items.filter((i) => !before.has(i))];
    const pages = [...new Set(different.map((item) => item.page))];
    state.items = items;
    if (find.open) updateHits();
    for (const page of pages) {
      staleThumbs.add(page);
      refreshPage(page);
    }
    saveSoon();
    updateToolbar();
    return pages;
  }

  function stepBack(from, to) {
    finishTyping(); // first, as it may add a change
    if (!state[from].length) return;
    select(null);
    state[to].push(state.items);
    const pages = useItems(state[from].pop());
    if (pages.length && !pages.some((page) => views[page].visible)) goToPage(Math.min(...pages));
  }
  const undo = () => stepBack("undo", "redo");
  const redo = () => stepBack("redo", "undo");

  const base64Of = (dataUrl) => dataUrl.slice(dataUrl.indexOf(",") + 1);

  // An item as an instruction for pdf_engine.py
  function toEdit(item, preview = false) {
    if (item.kind === "image") {
      const picture = !item.deleted && item.picture;
      return {
        action: !item.source ? "add_image" : item.deleted ? "delete_image" : "edit_image",
        page_index: item.page,
        image_index: item.source ? item.source.index : null,
        orig_bbox: item.source ? item.source.bbox : null,
        bbox: item.bbox,
        image_data: picture ? base64Of(preview ? picture.small : picture.data) : null,
      };
    }
    const { span, text, size, color, family, bold, italic } = item;
    const [x, y] = item.origin;
    const edit = {
      page_index: item.page, text, size, color, family, bold, italic,
      wrap: Boolean(item.width), box_width: item.width,
    };
    if (!span) return { ...edit, action: "add", x, y: y - size * NEW_TEXT_ASCENT };
    return {
      ...edit,
      action: item.deleted ? "delete" : "edit",
      orig_bbox: span.bbox,
      origin: span.origin,
      dx: x - span.origin[0],
      dy: y - span.origin[1],
      original_font: span.original_font,
      rotate: span.rotate,
      format_modified: item.restyled,
      bg_color: item.cover,
    };
  }

  // ---------- saving in this browser ----------

  let saveTimer = 0;
  let unsaved = false; // changes not sent to storage yet
  let storageWorks = true;

  function saveSoon() {
    unsaved = true;
    if (storageWorks) showSaveStatus("Saving…");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 400);
  }

  async function saveNow() {
    clearTimeout(saveTimer);
    if (!unsaved) return;
    unsaved = false;
    const { docId, undo, redo } = state;
    const items = live ? withItem(state.items, live) : state.items;
    const res = await request("save", { id: docId, history: { items, undo, redo } });
    if (docId === state.docId && !unsaved) showSaved(res.ok && res.data);
  }

  function showSaved(saved) {
    storageWorks = saved;
    showSaveStatus(saved ? "Saved on this device" : "Not saved: download before closing", !saved);
  }

  function showSaveStatus(message, problem = false) {
    $("save-status").textContent = message;
    $("save-status").classList.toggle("problem", problem);
  }

  const hasUndownloaded = () => state.items.length > 0 && state.items !== state.downloaded;

  // ---------- pages ----------

  // One per page: { stage, img, boxes, live, thumb, visible, thumbVisible, shown, problem }.
  // `shown` holds the items that are part of the current picture.
  let views = [];
  const stalePages = new Set(); // pages whose picture is out of date
  const staleThumbs = new Set();

  const pageObserver = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const page = Number(target.dataset.page);
      const view = views[page];
      if (view?.stage !== target || view.visible === isIntersecting) continue;
      view.visible = isIntersecting;
      if (isIntersecting) {
        refreshPage(page);
        readPage(page);
      } else {
        view.boxes.textContent = "";
        view.shown = new Set();
        swapPicture(view, blankPicture());
      }
    }
  }, { root: $("viewport"), rootMargin: "50% 0px" });

  const thumbObserver = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const view = views[Number(target.dataset.page)];
      if (view?.thumb === target) view.thumbVisible = isIntersecting;
    }
    drawStale();
  }, { root: $("sidebar"), rootMargin: "100px 0px" });

  function buildPages() {
    pageObserver.disconnect();
    thumbObserver.disconnect();
    for (const view of views) {
      freePicture(view.img);
      freePicture(view.thumb.firstChild);
    }
    stalePages.clear();
    staleThumbs.clear();
    views = state.pages.map(newView);
    $("pages").replaceChildren(...views.map((view) => view.stage));
    $("sidebar").replaceChildren(...views.map((view) => view.thumb));
    $("viewport").scrollTo(0, 0);
    setScale(fitScale(), true);
    for (const view of views) {
      pageObserver.observe(view.stage);
      thumbObserver.observe(view.thumb);
    }
    showCurrentPage();
  }

  function newView({ width, height }, page) {
    const stage = document.createElement("section");
    stage.className = "page";
    stage.dataset.page = page;
    stage.setAttribute("aria-label", `Page ${page + 1}`);
    const img = blankPicture();
    const boxes = document.createElement("div");
    boxes.className = "boxes";
    const liveLayer = document.createElement("div");
    liveLayer.className = "live";
    stage.append(img, boxes, liveLayer);

    const thumb = document.createElement("button");
    thumb.className = "thumb";
    thumb.dataset.page = page;
    const thumbImg = document.createElement("img");
    thumbImg.alt = "";
    thumbImg.src = BLANK_IMAGE;
    thumbImg.style.aspectRatio = `${width} / ${height}`;
    thumb.append(thumbImg, `Page ${page + 1}`);
    staleThumbs.add(page);

    return {
      stage, img, boxes, thumb, live: liveLayer,
      visible: false, thumbVisible: false, shown: new Set(), problem: "",
    };
  }

  function blankPicture() {
    const img = new Image();
    img.className = "page-image";
    img.alt = "";
    img.draggable = false;
    img.src = BLANK_IMAGE;
    return img;
  }

  function freePicture(img) {
    if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  }

  function swapPicture(view, img) {
    freePicture(view.img);
    view.img.replaceWith(img);
    view.img = img;
  }

  async function readPage(page) {
    if (state.images[page]) return;
    const view = views[page];
    const res = await request("page_contents", { page });
    if (views[page] !== view) return; // another document was opened
    if (!res.ok) {
      toast(res.error.message || `Page ${page + 1} could not be read.`);
      return;
    }
    rememberSpans(page, res.data);
    state.images[page] = res.data.images;
    for (const image of res.data.images) state.originals.set(image.id, imageFromSource(page, image));
    renderBoxes(page);
    if (page === state.current) explainScan(page);
  }

  function rememberSpans(page, { spans, rotation }) {
    if (state.spans[page]) return;
    state.spans[page] = spans;
    for (const span of spans) state.originals.set(span.id, textFromSpan(page, rotation, span));
  }

  let explainedScan = false;
  function explainScan(page) {
    const { width, height } = state.pages[page];
    const isPicture = state.images[page].some(
      ({ bbox: [x0, y0, x1, y1] }) => (x1 - x0) * (y1 - y0) > 0.5 * width * height
    );
    if (state.spans[page].length || !isPicture || explainedScan) return;
    explainedScan = true;
    toast("This page is a scan, so its words are part of a picture and can't be edited. You can still add new text on top.");
  }

  function refreshPage(page) {
    renderBoxes(page);
    stalePages.add(page);
    drawStale();
  }

  // Draws pictures one at a time: pages on screen first, nearest first, then the sidebar
  let drawing = false;
  async function drawStale() {
    if (drawing) return;
    drawing = true;
    for (;;) {
      const page = [...stalePages]
        .filter((p) => views[p].visible)
        .sort((a, b) => Math.abs(a - state.current) - Math.abs(b - state.current))[0];
      const thumb = [...staleThumbs].find((p) => views[p].thumbVisible);
      if (page !== undefined) {
        stalePages.delete(page);
        await drawPage(page);
      } else if (thumb !== undefined) {
        staleThumbs.delete(thumb);
        await drawThumb(thumb);
      } else {
        break;
      }
    }
    drawing = false;
  }

  async function drawPage(page) {
    const view = views[page];
    const { width, height } = state.pages[page];
    const zoom = Math.min(clamp(state.scale * devicePixelRatio, 1, 4), Math.sqrt(MAX_PICTURE_PIXELS / (width * height)));
    // What is being typed or dragged is left out, as it is shown on top of the picture
    const items = state.items.filter((item) => item.page === page && item.id !== live?.id);
    const edits = items.map((item) => toEdit(item, true));
    if (live?.page === page && (live.span || live.source)) edits.push(toEdit({ ...live, deleted: true }));

    let shown = items;
    let res = await request("page_image", { page, zoom, edits });
    if (views[page] !== view) return;
    const problem = res.ok ? "" : res.error.message;
    if (!res.ok && edits.length) {
      // A change can't be made, such as text that runs off the page. Say so, and show the
      // changes as plain text on top until the user corrects it.
      if (problem && problem !== view.problem) toast(problem);
      shown = [];
      const removals = edits
        .filter((edit) => edit.orig_bbox)
        .map((edit) => ({ ...edit, action: edit.action.endsWith("image") ? "delete_image" : "delete" }));
      res = await request("page_image", { page, zoom, edits: removals });
      if (views[page] !== view) return;
    }
    view.problem = problem;
    if (!res.ok) {
      toast(res.error.message || `Page ${page + 1} could not be shown.`);
      return;
    }
    const img = blankPicture();
    img.src = URL.createObjectURL(res.data);
    await img.decode().catch(() => {}); // swap only when ready, so nothing flickers
    if (views[page] !== view || !view.visible) {
      freePicture(img);
      return;
    }
    swapPicture(view, img);
    view.shown = new Set(shown);
    renderBoxes(page);
  }

  async function drawThumb(page) {
    const view = views[page];
    const edits = state.items.filter((item) => item.page === page).map((item) => toEdit(item, true));
    const zoom = clamp((112 * devicePixelRatio) / state.pages[page].width, 0.2, 1);
    const res = await request("page_image", { page, zoom, edits });
    if (views[page] !== view || !res.ok) return;
    const img = view.thumb.firstChild;
    freePicture(img);
    img.src = URL.createObjectURL(res.data);
  }

  function goToPage(page) {
    $("viewport").scrollTo({ top: views[page].stage.offsetTop - 16 });
  }

  function showCurrentPage() {
    const line = $("viewport").scrollTop + $("viewport").clientHeight * 0.4;
    let current = 0;
    while (current + 1 < views.length && views[current + 1].stage.offsetTop <= line) current++;
    $("page-label").textContent = `Page ${current + 1} of ${views.length}`;
    if (views[current].thumb.classList.contains("current")) return;
    views[state.current]?.thumb.classList.remove("current");
    views[current].thumb.classList.add("current");
    views[current].thumb.scrollIntoView({ block: "nearest" });
    state.current = current;
  }

  // ---------- zoom ----------

  function fitScale() {
    const padding = 2 * parseFloat(getComputedStyle($("pages")).paddingLeft);
    const widest = Math.max(...state.pages.map((page) => page.width));
    return clamp(($("viewport").clientWidth - padding) / widest, 0.25, 1.5);
  }

  function setScale(scale, fit = false) {
    const viewport = $("viewport");
    const { stage } = views[state.current];
    const place = (viewport.scrollTop - stage.offsetTop) / state.scale; // stay at the same spot
    state.scale = clamp(scale, 0.25, 4);
    state.fit = fit;
    views.forEach((view, page) => {
      view.stage.style.width = `${state.pages[page].width * state.scale}px`;
      view.stage.style.height = `${state.pages[page].height * state.scale}px`;
    });
    viewport.scrollTop = stage.offsetTop + place * state.scale;
    $("zoom-label").textContent = `${Math.round(state.scale * 100)}%`;
    views.forEach((view, page) => {
      if (view.visible) refreshPage(page);
    });
    if (typing) showLiveText();
    placeBar();
  }

  // ---------- boxes over the page ----------

  // Pieces of page pictures, to show an image from the PDF while it moves: id -> data URL
  const pieces = new Map();

  function renderBoxes(page) {
    const view = views[page];
    if (!view.visible) return;
    const focused = view.boxes.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    const items = state.items.filter((item) => item.page === page && item.id !== live?.id);
    if (live?.page === page && !typing) items.push(live);
    const changed = new Set([live?.id, ...items.map((item) => item.id)]);
    const unchanged = (originals = []) =>
      originals.filter(({ id }) => !changed.has(id)).map(({ id }) => state.originals.get(id));
    const present = (test) => items.filter((item) => !item.deleted && test(item));

    // In the order the engine draws, so a click reaches what is on top. How the PDF's own images
    // and text overlap is not known; text wins, and the "Edit images" tool reaches the images.
    view.boxes.replaceChildren(
      ...unchanged(state.images[page]).map((item) => imageBox(item, view, false)),
      ...present((item) => item.source).map((item) => imageBox(item, view, true)),
      ...unchanged(state.spans[page]).map((item) => textBox(item, view, false)),
      ...present((item) => item.kind === "image" && !item.source).map((item) => imageBox(item, view, true)),
      ...present((item) => item.kind === "text").map((item) => textBox(item, view, true))
    );
    // The selected image goes above everything, so dragging it never catches text instead
    const selected = view.boxes.querySelector(".image-box.selected");
    if (selected && !fillsPage(getItem(state.selected))) view.boxes.append(selected);
    if (focused) view.boxes.querySelector(`[data-id="${focused}"]`)?.focus({ preventScroll: true });
  }

  // A scan is one image as big as the page
  function fillsPage({ page, bbox: [x0, y0, x1, y1] }) {
    return (x1 - x0) * (y1 - y0) > 0.8 * state.pages[page].width * state.pages[page].height;
  }

  function renderVisible() {
    views.forEach((view, page) => renderBoxes(page));
  }

  function newBox(item, className, label) {
    const box = document.createElement("div");
    box.className = className;
    box.dataset.id = item.id;
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    box.setAttribute("aria-label", label);
    return box;
  }

  function placeRect(box, [x0, y0, x1, y1]) {
    box.style.left = `${x0 * state.scale}px`;
    box.style.top = `${y0 * state.scale}px`;
    box.style.width = `${(x1 - x0) * state.scale}px`;
    box.style.height = `${(y1 - y0) * state.scale}px`;
  }

  function textBox(item, view, changed) {
    const box = newBox(item, "text-box", `Edit text: ${item.text}`);
    if (changed) {
      box.classList.add("changed-text");
      box.classList.toggle("waiting", !view.shown.has(item));
      box.textContent = item.text;
      placeText(box, item);
    } else {
      placeRect(box, item.span.bbox);
    }
    if (find.open && find.hits.includes(item.id)) {
      box.classList.add("hit");
      box.classList.toggle("current", find.hits[find.at] === item.id);
    }
    return box;
  }

  const fontOf = (item, size) =>
    `${item.italic ? "italic" : "normal"} ${item.bold ? 700 : 400} ${size} ${FONTS[item.family] || FONTS.sans}`;

  const ruler = document.createElement("canvas").getContext("2d");
  ruler.fontKerning = "none"; // as in styles.css
  function measure(item, text) {
    ruler.font = fontOf(item, "100px");
    const { width, fontBoundingBoxAscent, fontBoundingBoxDescent } = ruler.measureText(text);
    const points = item.size / 100;
    return { width: width * points, up: fontBoundingBoxAscent * points, down: fontBoundingBoxDescent * points };
  }

  // Lay the text out as the engine will: its first baseline starts at item.origin
  function placeText(box, item) {
    const { up, down } = measure(item, "x");
    const baseline = ((item.size * LINE_HEIGHT - up - down) / 2 + up) * state.scale;
    box.style.left = `${item.origin[0] * state.scale}px`;
    box.style.top = `${item.origin[1] * state.scale - baseline}px`;
    box.style.transformOrigin = `0 ${baseline}px`;
    box.style.transform = item.angle ? `rotate(${-item.angle}deg)` : "";
    box.style.font = fontOf(item, `${item.size * state.scale}px/${LINE_HEIGHT}`);
    box.style.setProperty("--color", item.color);
    box.style.width = item.width ? `${item.width * state.scale}px` : "";
    box.classList.toggle("wrapped", Boolean(item.width));
  }

  const CORNERS = [
    // Position on the image, 0..1; 0.5 marks a side
    [0, 0, "nwse"], [0.5, 0, "ns"], [1, 0, "nesw"], [1, 0.5, "ew"],
    [1, 1, "nwse"], [0.5, 1, "ns"], [0, 1, "nesw"], [0, 0.5, "ew"],
  ];

  function imageBox(item, view, changed) {
    const box = newBox(item, "image-box", "Image");
    placeRect(box, item.bbox);
    const source = item.picture?.small || pieces.get(item.id);
    if (changed && !view.shown.has(item) && source) {
      const img = new Image();
      img.src = source;
      img.alt = "";
      img.draggable = false;
      box.append(img);
    }
    if (state.selected === item.id) {
      box.classList.add("selected");
      for (const [x, y, cursor] of CORNERS) {
        const grip = newGrip("grip-corner", `${x},${y}`);
        grip.style.left = `${x * 100}%`;
        grip.style.top = `${y * 100}%`;
        grip.style.cursor = `${cursor}-resize`;
        box.append(grip);
      }
    }
    return box;
  }

  function newGrip(className, handle, title = "") {
    const grip = document.createElement("span");
    grip.className = `grip ${className}`;
    grip.dataset.handle = handle;
    grip.title = title;
    return grip;
  }

  // ---------- typing ----------

  function startTyping(item, caret = item.text.length) {
    finishTyping();
    select(null);
    const box = document.createElement("div");
    box.className = "typing";
    const input = document.createElement("textarea");
    input.value = item.text;
    input.placeholder = "Type here";
    input.spellcheck = false;
    input.setAttribute("aria-label", "Text");
    input.addEventListener("input", () => patchLive({ text: input.value }));
    box.append(input, newGrip("grip-move", "move", "Drag to move"));
    if (!item.angle) box.append(newGrip("grip-width", "width", "Drag to set the width; longer text wraps"));

    live = item;
    typing = { start: item, box, input };
    views[item.page].live.append(box);
    showLiveText();
    input.focus({ preventScroll: true });
    input.setSelectionRange(caret, caret);
    refreshPage(item.page); // take the text out of the picture
    updateBars();
  }

  function showLiveText() {
    const { box, input } = typing;
    placeText(box, live);
    box.style.width = ""; // it follows the input, which wraps by itself
    input.wrap = live.width ? "soft" : "off";
    if (live.width) {
      input.style.width = `${live.width * state.scale}px`;
    } else {
      const least = live.text ? 4 : 5 * live.size * state.scale; // room for the hint in a new box
      input.style.width = "0";
      input.style.width = `${Math.max(input.scrollWidth + 2, least)}px`;
    }
    input.style.height = "0";
    input.style.height = `${input.scrollHeight}px`;
  }

  function patchLive(patch) {
    live = { ...live, ...patch };
    showLiveText();
    updateBars();
    saveSoon();
  }

  function finishTyping() {
    if (!typing) return;
    const item = live.text.trim() ? live : { ...live, deleted: true };
    typing.box.remove();
    typing = null;
    live = null;
    if (!commit(withItem(state.items, item))) refreshPage(item.page);
    updateBars();
  }

  function addText(page, [x, y]) {
    hideToast();
    setTool("edit");
    startTyping({
      id: newId(), kind: "text", page, span: null, angle: 0, text: "", ...NEW_TEXT,
      origin: [x, y + NEW_TEXT.size * 0.35], // the middle of the line goes where the user clicked
      restyled: false, width: null, cover: null, deleted: false,
    });
  }

  function deleteText() {
    live = { ...live, deleted: true };
    finishTyping();
    toast("Text deleted", { action: { label: "Undo", run: undo } });
  }

  // Which letter was clicked, so typing starts there
  function caretAt(item, [x, y]) {
    if (item.angle || item.width) return item.text.length;
    const lines = item.text.split("\n");
    const row = clamp(Math.floor((y - item.origin[1]) / (item.size * LINE_HEIGHT) + 0.8), 0, lines.length - 1);
    const line = lines[row];
    const width = (count) => measure(item, line.slice(0, count)).width;
    // The PDF's own font may be wider or narrower than ours
    const isOriginal = item === state.originals.get(item.id);
    const stretch = isOriginal ? (item.span.bbox[2] - item.span.bbox[0]) / (width(line.length) || 1) : 1;
    const target = (x - item.origin[0]) / stretch;
    let column = 0;
    while (column < line.length && (width(column) + width(column + 1)) / 2 < target) column++;
    return lines.slice(0, row).reduce((sum, earlier) => sum + earlier.length + 1, column);
  }

  // ---------- floating bars ----------

  function updateBars() {
    const dragging = Boolean(press?.moved);
    $("text-bar").classList.toggle("hidden", !typing || dragging);
    $("image-bar").classList.toggle("hidden", !state.selected || dragging);
    if (typing) {
      $("bar-family").value = live.family;
      if (document.activeElement !== $("bar-size")) $("bar-size").value = String(Math.round(live.size * 10) / 10);
      $("bar-bold").setAttribute("aria-pressed", live.bold);
      $("bar-italic").setAttribute("aria-pressed", live.italic);
      $("bar-color").value = live.color;
      $("text-bar").style.setProperty("--swatch", live.color);
      $("bar-cover-group").classList.toggle("hidden", !live.span);
      $("bar-cover-on").checked = Boolean(live.cover);
      $("bar-cover").classList.toggle("hidden", !live.cover);
      if (live.cover) $("bar-cover").value = live.cover;
    }
    placeBar();
  }

  // Just above what it belongs to, or below if there is no room. It floats, so the page never moves.
  function placeBar() {
    const bar = typing ? $("text-bar") : $("image-bar");
    if (bar.classList.contains("hidden")) return;
    const anchor = typing?.box || $("pages").querySelector(".image-box.selected");
    if (!anchor) return; // its page is scrolled away
    const box = anchor.getBoundingClientRect();
    const area = $("viewport").getBoundingClientRect();
    const seen = window.visualViewport; // what an on-screen keyboard leaves free
    const bottom = Math.min(area.bottom, seen ? seen.offsetTop + seen.height : area.bottom);
    const highest = area.top + 6;
    let top = box.top - bar.offsetHeight - 14;
    if (top < highest) top = box.bottom + 14;
    bar.style.top = `${clamp(top, highest, Math.max(highest, bottom - bar.offsetHeight - 6))}px`;
    bar.style.left = `${clamp(box.left, 8, Math.max(8, innerWidth - bar.offsetWidth - 8))}px`;
  }

  // ---------- images ----------

  const IMAGE_MIN_SIZE = 8; // points
  const IMAGE_MAX_SIDE = 4000; // pixels; bigger photos are scaled down
  const PREVIEW_MAX_SIDE = 1200; // pixels; enough on screen, and much faster to draw

  function select(id) {
    if (state.selected === id) return;
    state.selected = id;
    renderVisible();
    updateBars();
  }

  function deleteImage() {
    const item = getItem(state.selected);
    select(null);
    commit(withItem(state.items, { ...item, deleted: true }));
    toast("Image deleted", { action: { label: "Undo", run: undo } });
  }

  // Cut the image out of the page's picture, to show while it is dragged
  function cutOut(item) {
    const { img } = views[item.page];
    const [x0, y0, x1, y1] = item.bbox;
    const ratio = img.naturalWidth / state.pages[item.page].width;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round((x1 - x0) * ratio));
    canvas.height = Math.max(1, Math.round((y1 - y0) * ratio));
    canvas.getContext("2d").drawImage(img, -x0 * ratio, -y0 * ratio);
    return canvas.toDataURL();
  }

  function resized([x0, y0, x1, y1], [hx, hy], dx, dy) {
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

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  // Returns { data, small, width, height }, where `small` is for showing on screen. PNG and JPEG
  // are kept as they are; anything else the browser can show, and oversized photos, are converted.
  async function readImageFile(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const { naturalWidth: width, naturalHeight: height } = img;
      if (!width || !height) throw new Error("empty image");
      const isJpeg = file.type === "image/jpeg";
      const convert = (maxSide) => {
        const shrink = Math.min(1, maxSide / Math.max(width, height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(width * shrink));
        canvas.height = Math.max(1, Math.round(height * shrink));
        canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
        return isJpeg ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png");
      };
      const side = Math.max(width, height);
      const keep = side <= IMAGE_MAX_SIDE && (isJpeg || file.type === "image/png");
      const data = keep ? await readAsDataUrl(file) : convert(IMAGE_MAX_SIDE);
      return { data, small: side > PREVIEW_MAX_SIDE ? convert(PREVIEW_MAX_SIDE) : data, width, height };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  // Largest box with the picture's proportions, centred in the given box
  function fitInside([x0, y0, x1, y1], { width, height }) {
    const scale = Math.min((x1 - x0) / width, (y1 - y0) / height);
    const left = (x0 + x1 - width * scale) / 2;
    const top = (y0 + y1 - height * scale) / 2;
    return [left, top, left + width * scale, top + height * scale];
  }

  let replacing = null; // id of the image the chosen file will replace
  function pickImage(replace) {
    replacing = replace;
    $("image-input").click();
  }

  async function useImageFile(file, replace) {
    const { docId, current: page } = state;
    let picture;
    try {
      picture = await readImageFile(file);
    } catch {
      toast("That image could not be read. Try a PNG or JPEG.");
      return;
    }
    if (state.docId !== docId) return;
    finishTyping();
    if (replace) {
      const item = getItem(replace);
      commit(withItem(state.items, { ...item, picture, bbox: fitInside(item.bbox, picture) }));
      updateBars();
      return;
    }
    // In the middle of the part of the page that is on screen
    const { width, height } = state.pages[page];
    const area = $("viewport").getBoundingClientRect();
    const stage = views[page].stage.getBoundingClientRect();
    const top = clamp((area.top - stage.top) / state.scale, 0, height);
    const bottom = clamp((area.bottom - stage.top) / state.scale, 0, height);
    const half = Math.min(width, height) * 0.2;
    const middle = clamp((top + bottom) / 2, half, height - half);
    const item = {
      id: newId(), kind: "image", page, source: null, picture, deleted: false,
      bbox: fitInside([width / 2 - half, middle - half, width / 2 + half, middle + half], picture),
    };
    if (state.tool === "text") setTool("edit");
    commit([...state.items, item]);
    select(item.id);
  }

  // ---------- clicking and dragging ----------
  // Everything goes by item id, not by element: boxes are rebuilt whenever something changes,
  // which may be between a press and its release.
  //
  // press: { page, id, handle, touch, x, y, point, moved }, and once moved, { item, width }

  document.addEventListener("pointerdown", (e) => {
    if (press?.moved) cancelDrag();
    press = null;
    if (e.button !== 0 || !e.isPrimary || !state.docId) return;
    if (e.target.closest(".float-bar, dialog")) return;
    const inTyping = Boolean(e.target.closest(".typing"));
    const handle = e.target.closest("[data-handle]")?.dataset.handle || "";
    const stage = e.target.closest(".page");
    if (stage && (handle || !inTyping)) {
      const box = stage.getBoundingClientRect();
      press = {
        page: Number(stage.dataset.page),
        id: e.target.closest("[data-id]")?.dataset.id || null,
        handle,
        touch: e.pointerType === "touch",
        x: e.clientX,
        y: e.clientY,
        point: [(e.clientX - box.left) / state.scale, (e.clientY - box.top) / state.scale],
        moved: false,
      };
    }
    if (!inTyping) finishTyping();
  });

  // Keep the cursor in the text while its handles or the bar's buttons are used
  document.addEventListener("mousedown", (e) => {
    if (e.target.closest(".typing .grip, .float-bar button")) e.preventDefault();
  });

  window.addEventListener("pointermove", (e) => {
    if (!press) return;
    if (!press.moved && (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_START || !startDrag())) return;
    drag((e.clientX - press.x) / state.scale, (e.clientY - press.y) / state.scale);
  });

  window.addEventListener("pointerup", () => {
    if (!press) return;
    const done = press;
    press = null;
    if (done.moved) endDrag();
    else if (!done.handle) tap(done);
    updateBars();
  });

  // After a tap, browsers send mouse events too, which would take the cursor out of the text again
  $("pages").addEventListener("touchend", (e) => {
    if (typing && !e.target.closest(".typing")) e.preventDefault();
  });

  window.addEventListener("pointercancel", () => {
    if (press?.moved) cancelDrag();
    press = null;
    updateBars();
  });

  function tap({ page, id, point }) {
    if (state.tool === "text") {
      addText(page, point);
      return;
    }
    const item = id && getItem(id);
    if (item?.kind === "text") startTyping(item, point && caretAt(item, point));
    else select(item ? id : null);
  }

  function startDrag() {
    const { id, page, handle, touch } = press;
    const item = typing ? live : id && getItem(id);
    if (!item || state.tool === "text") return false;
    const isSelected = state.selected === id;
    if (touch && !handle && !isSelected) return false; // a finger scrolls the page
    if (item.kind === "image" && !isSelected && fillsPage(item)) return false; // select it first, to avoid accidents
    press.moved = true;
    press.item = item;
    document.body.classList.add("dragging");
    if (typing) {
      press.width = item.width || typing.input.offsetWidth / state.scale;
    } else {
      if (item.kind === "image" && !item.picture) pieces.set(id, cutOut(item));
      select(item.kind === "image" ? id : null);
      live = item;
      refreshPage(page);
    }
    updateBars();
    return true;
  }

  function drag(dx, dy) {
    const { item, handle, page, width } = press;
    if (item.kind === "image") {
      const [x0, y0, x1, y1] = item.bbox;
      const bbox = handle
        ? resized(item.bbox, handle.split(",").map(Number), dx, dy)
        : [x0 + dx, y0 + dy, x1 + dx, y1 + dy];
      live = { ...item, bbox };
    } else if (handle === "width") {
      live = { ...item, width: Math.max(item.size * 2, width + dx) };
    } else {
      live = { ...item, origin: [item.origin[0] + dx, item.origin[1] + dy] };
    }
    if (typing) {
      showLiveText();
      return;
    }
    const box = views[page].boxes.querySelector(`[data-id="${item.id}"]`);
    if (!box) return;
    if (item.kind === "image") placeRect(box, live.bbox);
    else placeText(box, live);
  }

  function endDrag() {
    document.body.classList.remove("dragging");
    if (typing) {
      saveSoon();
      return;
    }
    const item = live;
    live = null;
    if (!commit(withItem(state.items, item))) refreshPage(item.page);
  }

  function cancelDrag() {
    document.body.classList.remove("dragging");
    live = typing ? press.item : null;
    if (typing) showLiveText();
    else refreshPage(press.page);
  }

  // ---------- find and replace ----------

  async function openFind() {
    find.open = true;
    $("find-panel").classList.remove("hidden");
    $("find-query").focus();
    $("find-query").select();
    updateToolbar();
    const { docId, pages } = state;
    if (Object.keys(state.spans).length < pages.length) {
      $("find-status").textContent = "Reading pages…";
      const res = await request("all_spans");
      if (state.docId !== docId) return;
      if (!res.ok) {
        $("find-status").textContent = "";
        toast(res.error.message || "The text of this PDF could not be read.");
        return;
      }
      res.data.forEach((contents, page) => rememberSpans(page, contents));
    }
    search();
  }

  function closeFind() {
    find.open = false;
    $("find-panel").classList.add("hidden");
    renderVisible();
    updateToolbar();
  }

  function findPattern() {
    const query = $("find-query").value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    return query && new RegExp(query, $("find-case").checked ? "gu" : "giu");
  }

  function updateHits() {
    const pattern = findPattern();
    const changed = new Map(state.items.map((item) => [item.id, item]));
    const ids = state.pages.map((_, page) => (state.spans[page] || []).map((span) => span.id));
    for (const item of state.items) if (item.kind === "text" && !item.span) ids[item.page].push(item.id);
    find.hits = !pattern ? [] : ids.flat().filter((id) => {
      const item = changed.get(id) || state.originals.get(id);
      return !item.deleted && item.text.search(pattern) >= 0;
    });
    find.at = clamp(find.at, 0, Math.max(0, find.hits.length - 1));
    showFindStatus();
    renderVisible();
  }

  function showFindStatus() {
    const count = find.hits.length;
    $("find-status").textContent = !$("find-query").value ? "" : count ? `${find.at + 1} of ${count}` : "No matches";
    for (const id of ["find-prev", "find-next", "find-replace", "find-replace-all"]) $(id).disabled = !count;
  }

  // Look for the text afresh, starting from the page on screen
  function search() {
    updateHits();
    const next = find.hits.findIndex((id) => getItem(id).page >= state.current);
    goToHit(Math.max(0, next));
  }

  function goToHit(index) {
    const count = find.hits.length;
    if (!count) return;
    find.at = (index + count) % count;
    const item = getItem(find.hits[find.at]);
    const viewport = $("viewport");
    const y = views[item.page].stage.offsetTop + item.origin[1] * state.scale;
    if (y < viewport.scrollTop + 60 || y > viewport.scrollTop + viewport.clientHeight - 100) {
      viewport.scrollTo({ top: y - viewport.clientHeight / 3 });
    }
    showFindStatus();
    renderVisible();
  }

  function replaceHits(ids) {
    const pattern = findPattern();
    const replacement = $("find-replacement").value;
    let count = 0;
    let { items } = state;
    for (const id of ids) {
      const item = getItem(id);
      const text = item.text.replace(pattern, () => {
        count++;
        return replacement;
      });
      items = withItem(items, { ...item, text, deleted: !text.trim() });
    }
    commit(items);
    return count;
  }

  function replaceOne() {
    const id = find.hits[find.at];
    replaceHits([id]);
    goToHit(find.hits[find.at] === id ? find.at + 1 : find.at); // it may still match
  }

  function replaceAll() {
    const count = replaceHits(find.hits);
    toast(`Replaced ${count} ${count === 1 ? "match" : "matches"}`, { action: { label: "Undo", run: undo } });
  }

  // ---------- toolbar ----------

  function setTool(tool) {
    state.tool = tool;
    $("editor").classList.toggle("adding-text", tool === "text");
    $("editor").classList.toggle("editing-images", tool === "images");
    updateToolbar();
  }

  function updateToolbar() {
    $("tool-text").setAttribute("aria-pressed", state.tool === "text");
    $("tool-images").setAttribute("aria-pressed", state.tool === "images");
    $("tool-find").setAttribute("aria-pressed", find.open);
    $("btn-undo").disabled = !state.undo.length;
    $("btn-redo").disabled = !state.redo.length;
  }

  $("tool-text").addEventListener("click", () => {
    select(null);
    setTool(state.tool === "text" ? "edit" : "text");
    if (state.tool === "text") toast(`${Click} where you want the text`);
  });

  $("tool-images").addEventListener("click", () => {
    select(null);
    setTool(state.tool === "images" ? "edit" : "images");
    if (state.tool !== "images") return;
    const page = state.current;
    const hasImages = state.images[page]?.length || state.items.some((i) => i.page === page && i.kind === "image");
    toast(hasImages
      ? `${Click} an outlined image to move, resize, replace or delete it`
      : "This page has no images. Logos and stamps drawn as shapes can't be edited.");
  });

  $("tool-image").addEventListener("click", () => pickImage(null));
  $("tool-find").addEventListener("click", () => (find.open ? closeFind() : openFind()));
  $("btn-undo").addEventListener("click", undo);
  $("btn-redo").addEventListener("click", redo);
  $("btn-download").addEventListener("click", download);

  $("find-query").addEventListener("input", search);
  $("find-case").addEventListener("change", search);
  $("find-prev").addEventListener("click", () => goToHit(find.at - 1));
  $("find-next").addEventListener("click", () => goToHit(find.at + 1));
  $("find-close").addEventListener("click", closeFind);
  $("find-replace").addEventListener("click", replaceOne);
  $("find-replace-all").addEventListener("click", replaceAll);
  $("find-query").addEventListener("keydown", (e) => {
    if (e.key === "Enter") goToHit(find.at + (e.shiftKey ? -1 : 1));
  });

  const backToText = () => typing.input.focus({ preventScroll: true });
  const setSize = (size) => patchLive({ size: clamp(size, 4, 400) });
  $("bar-family").addEventListener("change", (e) => {
    patchLive({ family: e.target.value, restyled: true });
    backToText();
  });
  $("bar-smaller").addEventListener("click", () => setSize(Math.ceil(live.size) - 1));
  $("bar-larger").addEventListener("click", () => setSize(Math.floor(live.size) + 1));
  $("bar-size").addEventListener("input", (e) => {
    const size = parseFloat(e.target.value.replace(",", "."));
    if (size >= 4) setSize(size);
  });
  $("bar-size").addEventListener("blur", updateBars);
  $("bar-size").addEventListener("keydown", (e) => {
    if (e.key === "Enter") backToText();
  });
  $("bar-bold").addEventListener("click", () => patchLive({ bold: !live.bold, restyled: true }));
  $("bar-italic").addEventListener("click", () => patchLive({ italic: !live.italic, restyled: true }));
  $("bar-color").addEventListener("input", (e) => patchLive({ color: e.target.value }));
  $("bar-cover-on").addEventListener("change", (e) => patchLive({ cover: e.target.checked ? $("bar-cover").value : null }));
  $("bar-cover").addEventListener("input", (e) => patchLive({ cover: e.target.value }));
  $("bar-delete").addEventListener("click", deleteText);
  $("bar-done").addEventListener("click", finishTyping);

  $("image-replace").addEventListener("click", () => pickImage(state.selected));
  $("image-delete").addEventListener("click", deleteImage);
  $("image-input").addEventListener("change", (e) => {
    if (e.target.files[0]) useImageFile(e.target.files[0], replacing);
    e.target.value = "";
  });

  $("zoom-in").addEventListener("click", () => setScale(state.scale * 1.2));
  $("zoom-out").addEventListener("click", () => setScale(state.scale / 1.2));
  $("zoom-label").addEventListener("click", () => setScale(fitScale(), true));
  new ResizeObserver(() => {
    if (!state.docId) return;
    if (state.fit && fitScale() !== state.scale) setScale(fitScale(), true);
    else placeBar();
  }).observe($("viewport"));
  window.visualViewport?.addEventListener("resize", placeBar);

  let scrollFrame = 0;
  $("viewport").addEventListener("scroll", () => {
    placeBar();
    scrollFrame ||= requestAnimationFrame(() => {
      scrollFrame = 0;
      showCurrentPage();
    });
  });
  $("sidebar").addEventListener("click", (e) => {
    const thumb = e.target.closest(".thumb");
    if (thumb) goToPage(Number(thumb.dataset.page));
  });

  // ---------- opening and downloading ----------

  function useDocument(data) {
    live = typing = press = null;
    pieces.clear();
    localStorage.setItem(LAST_DOC_KEY, data.doc_id);
    Object.assign(state, {
      docId: data.doc_id,
      filename: data.filename,
      pages: data.pages,
      spans: [],
      images: [],
      originals: new Map(),
      items: data.history?.items || [],
      undo: data.history?.undo || [],
      redo: data.history?.redo || [],
      downloaded: null,
      selected: null,
      current: 0,
      scale: 1,
    });
    explainedScan = false;
    unsaved = false;
    clearTimeout(saveTimer);
    $("home").classList.add("hidden");
    for (const id of ["editor", "doc-info", "tools", "doc-actions"]) $(id).classList.remove("hidden");
    $("doc-filename").textContent = data.filename;
    $("doc-filename").title = data.filename;
    showSaved(data.saved);
    buildPages();
    closeFind();
    setTool("edit");
    updateBars();
  }

  // Resolves to the typed password, or null if cancelled
  function askPassword(message) {
    const dialog = $("password-dialog");
    const input = $("password-input");
    $("password-message").textContent = message;
    input.value = "";
    dialog.returnValue = "";
    dialog.showModal();
    input.focus();
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => {
        const password = input.value;
        input.value = "";
        resolve(dialog.returnValue === "open" ? password : null);
      }, { once: true });
    });
  }

  function mayLeaveDocument() {
    finishTyping();
    return !hasUndownloaded() || window.confirm(
      `Open another PDF? You haven't downloaded your changes to “${state.filename}”, and they will be lost.`
    );
  }

  const welcome = () => toast(isTouch ? "Tap any text to change it" : "Click any text to change it, or drag it to move it");

  async function openFile(file) {
    if (!file || !mayLeaveDocument()) return;
    let password = "";
    for (;;) {
      toast(`Opening ${file.name}…`, { lasting: true });
      const res = await request("open", { file, password });
      if (res.ok) {
        useDocument(res.data);
        welcome();
        return;
      }
      if (res.error.code !== "password_required") {
        toast(res.error.message || "This PDF could not be opened.");
        return;
      }
      hideToast();
      password = await askPassword(res.error.message);
      if (password === null) return;
    }
  }

  async function openSample() {
    toast("Opening the sample…", { lasting: true });
    const res = await request("sample");
    if (!res.ok) {
      toast(res.error.message || "The sample could not be opened.");
      return;
    }
    useDocument(res.data);
    welcome();
  }

  let preparing = false;
  async function download() {
    finishTyping();
    if (preparing) return;
    preparing = true;
    const label = $("btn-download").querySelector("span");
    label.textContent = "Preparing…";
    const { items, filename } = state;
    const res = await request("export", { edits: items.map((item) => toEdit(item)) });
    preparing = false;
    label.textContent = "Download";
    if (!res.ok) {
      toast(res.error.message || "The PDF could not be made. Undo your last change and try again.");
      return;
    }
    const link = document.createElement("a");
    link.href = URL.createObjectURL(res.data);
    link.download = `edited_${filename}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    state.downloaded = items;
    toast(`Downloaded ${link.download}`);
  }

  for (const id of ["home-open", "btn-open"]) $(id).addEventListener("click", () => $("file-input").click());
  $("home-sample").addEventListener("click", openSample);
  $("file-input").addEventListener("change", (e) => {
    openFile(e.target.files[0]);
    e.target.value = "";
  });
  $("password-cancel").addEventListener("click", () => $("password-dialog").close());

  // Files can be dropped anywhere: a PDF opens, a picture is added to the page
  let dragDepth = 0;
  const showDropHint = (show) => $("drop-hint").classList.toggle("hidden", !show);
  const hasFiles = (e) => e.dataTransfer?.types.includes("Files");
  window.addEventListener("dragenter", (e) => {
    if (hasFiles(e) && dragDepth++ === 0) showDropHint(true);
  });
  window.addEventListener("dragleave", (e) => {
    if (hasFiles(e) && --dragDepth === 0) showDropHint(false);
  });
  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    showDropHint(false);
    const file = e.dataTransfer.files[0];
    if (state.docId && file?.type.startsWith("image/")) useImageFile(file, null);
    else openFile(file);
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) saveNow();
  });
  // Only ask when closing would really lose something
  window.addEventListener("beforeunload", (e) => {
    if (!unsaved && (storageWorks || !hasUndownloaded())) return;
    saveNow();
    e.preventDefault();
    e.returnValue = "";
  });

  // ---------- keyboard ----------

  window.addEventListener("keydown", (e) => {
    if (!state.docId || $("password-dialog").open) return;
    const key = e.key.toLowerCase();
    const command = e.metaKey || e.ctrlKey;
    const inField = e.target.matches("input, textarea, select");
    const nothingTyped = e.target === typing?.input && live.text === typing.start.text;

    if (command && key === "f") {
      e.preventDefault();
      finishTyping();
      openFind();
    } else if (command && key === "s") {
      e.preventDefault();
      download();
    } else if (command && (key === "z" || key === "y")) {
      if (inField && !nothingTyped) return; // the browser undoes the typing, letter by letter
      e.preventDefault();
      if (key === "y" || e.shiftKey) redo();
      else undo();
    } else if (e.key === "Escape") {
      if (typing) finishTyping();
      else if (state.selected) select(null);
      else if (state.tool !== "edit") setTool("edit");
      else if (find.open) closeFind();
    } else if ((e.key === "Delete" || e.key === "Backspace") && state.selected && !inField) {
      e.preventDefault();
      deleteImage();
    } else if (e.key === "Enter" && e.target.matches(".text-box, .image-box")) {
      e.preventDefault();
      tap({ page: Number(e.target.closest(".page").dataset.page), id: e.target.dataset.id });
    }
  });

  // ---------- start ----------

  (async function start() {
    const lastDoc = localStorage.getItem(LAST_DOC_KEY);
    // Both are asked for now, so a PDF the user picks meanwhile is opened after them
    const starting = request("start");
    const restoring = lastDoc ? request("restore", { id: lastDoc }) : null;

    const started = await starting;
    $("home-status").textContent = started.ok ? "" : started.error.message;
    const restored = await restoring;
    if (restored?.ok) useDocument(restored.data);
    else if (restored?.error.code === "not_found") localStorage.removeItem(LAST_DOC_KEY);
  })();
})();
