// Runs the PDF engine (pdf_engine.py, with Python and PyMuPDF built for browsers) on the
// visitor's own device. Documents stay in this browser's storage; nothing is uploaded.

const PYTHON_URL = "https://cdn.jsdelivr.net/pyodide/v0.29.5/full/";
// PyMuPDF's browser build must match the Python above: "pyemscripten_2025_0" is Pyodide 0.29
const PYMUPDF_URL =
  "https://files.pythonhosted.org/packages/58/8c/d897dcd32a25b58186c968b15ce4324ca029e9d96460de12325314e390be/pymupdf-1.28.2-cp313-abi3-pyemscripten_2025_0_wasm32.whl";
const PYMUPDF_HASH = "sha256-LhtXTA/SyyOAIQM/08D5xDiIFmON8GTkv7VtnYFzbcg=";
const ENGINE_FILES = ["pdf_engine.py", "pdf_images.py", "browser_api.py"];

const MAX_UNDO = 20;
const KEEP_DAYS = 7; // documents unused this long are removed from the browser

class UserError extends Error {
  constructor(message, code = "") {
    super(message);
    this.code = code;
  }
}

// ---------- Python ----------

async function download(url, options) {
  const res = await fetch(url, options);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function startEngine() {
  try {
    const [python, pymupdf, ...sources] = await Promise.all([
      import(`${PYTHON_URL}pyodide.mjs`).then((m) => m.loadPyodide({ indexURL: PYTHON_URL })),
      download(PYMUPDF_URL, { integrity: PYMUPDF_HASH }),
      // no-cache: check for a newer copy, so an update is never half old and half new
      ...ENGINE_FILES.map((name) => download(new URL(`../${name}`, import.meta.url), { cache: "no-cache" })),
    ]);
    python.unpackArchive(pymupdf, "wheel");
    ENGINE_FILES.forEach((name, i) => python.FS.writeFile(name, sources[i]));
    const api = python.pyimport("browser_api");
    return (op, args, data) => {
      const view = python.toPy(data);
      const answer = api.run(op, args, view);
      const reply = answer.toJs();
      answer.destroy();
      view.destroy();
      return reply;
    };
  } catch (error) {
    console.error(error);
    throw new UserError("The editor could not be downloaded. Check your connection, then reload the page.");
  }
}

const engine = startEngine();
engine.catch(() => {}); // reported by whichever request is waiting for it

// Returns [result, new file or undefined]
async function python(op, args = {}, data = new Uint8Array()) {
  const run = await engine;
  let reply;
  try {
    reply = run(op, JSON.stringify(args), data);
  } catch (error) {
    if (error.name === "PythonError") throw error;
    console.error(error); // Python itself stopped, and can't be used again
    throw new UserError("The editor stopped working. Reload the page to continue from your last applied change.");
  }
  const { result, error } = JSON.parse(reply[0]);
  if (error) throw new UserError(error.message, error.code);
  return [result, reply[1]];
}

// ---------- browser storage ----------
// "docs" holds { id, filename, keys, usedAt }; "files" holds each version, oldest first in `keys`

function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const database = (() => {
  const request = indexedDB.open("pdf-editor", 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("docs", { keyPath: "id" });
    request.result.createObjectStore("files");
  };
  return done(request);
})();
database.then(removeOldDocuments).catch((error) => console.warn("Browser storage:", error));

// Runs `work(docs, files)` as one step: either all of it is stored or none
async function store(work) {
  const tx = (await database).transaction(["docs", "files"], "readwrite");
  const finished = new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
  work(tx.objectStore("docs"), tx.objectStore("files"));
  await finished;
}

async function removeOldDocuments(db) {
  const docs = await done(db.transaction("docs").objectStore("docs").getAll());
  const cutoff = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
  const old = docs.filter((saved) => saved.usedAt < cutoff);
  await store((docStore, files) => {
    for (const { id, keys } of old) {
      docStore.delete(id);
      keys.forEach((key) => files.delete(key));
    }
  });
}

// ---------- the open document ----------

let doc = null; // { id, filename, versions: [{ key, file }] }, newest version last

const newVersion = (bytes) => ({
  key: crypto.randomUUID(),
  file: new Blob([bytes], { type: "application/pdf" }),
});

// Save the document after `added` joined and `removed` left its versions. Editing carries on
// if the browser refuses (storage full or blocked), but the user is told.
async function describe(info, added = [], removed = []) {
  let saved = true;
  try {
    await store((docs, files) => {
      added.forEach(({ key, file }) => files.put(file, key));
      removed.forEach(({ key }) => files.delete(key));
      docs.put({ id: doc.id, filename: doc.filename, keys: doc.versions.map((v) => v.key), usedAt: Date.now() });
    });
  } catch (error) {
    console.warn("Browser storage:", error);
    saved = false;
  }
  return { ...info, doc_id: doc.id, filename: doc.filename, can_undo: doc.versions.length > 1, saved };
}

function begin(filename, info, bytes) {
  doc = { id: crypto.randomUUID(), filename, versions: [newVersion(bytes)] };
  return describe(info, doc.versions);
}

async function change(op, args) {
  const [info, bytes] = await python(op, args);
  if (!bytes) return describe(info);
  const version = newVersion(bytes);
  doc.versions.push(version);
  return describe(info, [version], doc.versions.splice(0, doc.versions.length - MAX_UNDO - 1));
}

const operations = {
  start: async () => {
    await engine;
  },

  async open({ file, password }) {
    const [info, bytes] = await python("open", { password }, new Uint8Array(await file.arrayBuffer()));
    return begin(file.name, info, bytes);
  },

  async sample() {
    const [info, bytes] = await python("sample");
    return begin("sample_proposal.pdf", info, bytes);
  },

  // Reopen a document from an earlier visit
  async restore({ id }) {
    const tx = (await database).transaction(["docs", "files"]);
    const found = await done(tx.objectStore("docs").get(id));
    const files = found ? await Promise.all(found.keys.map((key) => done(tx.objectStore("files").get(key)))) : [];
    if (!files.length || files.includes(undefined)) throw new UserError("Document not found", "not_found");
    const versions = files.map((file, i) => ({ key: found.keys[i], file }));
    const [info] = await python("load", {}, new Uint8Array(await files.at(-1).arrayBuffer()));
    doc = { id, filename: found.filename, versions };
    return describe(info);
  },

  apply: (args) => change("apply", args),
  replace: (args) => change("replace", args),

  async undo() {
    if (doc.versions.length < 2) throw new UserError("Nothing to undo");
    const [info] = await python("load", {}, new Uint8Array(await doc.versions.at(-2).file.arrayBuffer()));
    return describe(info, [], [doc.versions.pop()]);
  },

  async page_image(args) {
    const [, png] = await python("page_image", args);
    return new Blob([png], { type: "image/png" });
  },

  page_contents: async (args) => (await python("page_contents", args))[0],
  find: async (args) => (await python("find", args))[0],
  current_file: async () => doc.versions.at(-1).file,
};

// One request at a time, in order
let queue = Promise.resolve();
self.addEventListener("message", ({ data: { id, op, args } }) => {
  queue = queue.then(async () => {
    try {
      self.postMessage({ id, ok: true, data: await operations[op](args) });
    } catch (error) {
      const known = error instanceof UserError;
      if (!known) console.error(error); // the page shows a general message
      const { code, message } = known ? error : { code: "", message: "" };
      self.postMessage({ id, ok: false, error: { code, message } });
    }
  });
});
