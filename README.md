# PDF Editor

A PDF text editor that runs entirely in the browser. PDFs are opened, edited and saved on
the user's own device and are never uploaded, so it needs no server: any static file host works.

- Click any text to change, restyle or delete it; drag it to move it; add new text anywhere
- Move, resize, replace, delete and add images ("Edit images" outlines them)
- Find & Replace across all pages
- Rotated / landscape pages supported
- Unicode text, including ₹ and Hindi (Devanagari), via bundled Noto fonts
- Opens password-protected PDFs (the edited copy is saved without the password)
- Undo and redo every change; work is saved automatically in the browser
- Works with a mouse, a keyboard or a touch screen

## Run locally

```bash
python3 -m http.server --bind 127.0.0.1 8000
```

Open http://127.0.0.1:8000 (opening `index.html` as a file does not work).

## Publish for free (GitHub Pages)

On GitHub: Settings → Pages → Source "Deploy from a branch" → branch `main`, folder `/ (root)`.
There is no build step. Every push to `main` updates the site.

## How it works

- `static/engine-worker.js` runs Python and PyMuPDF, built for browsers (Pyodide), in the
  background. They come from jsDelivr and PyPI: about 25 MB on the first visit, then cached.
- `pdf_engine.py` and `pdf_images.py` do the PDF work; `browser_api.py` connects them to the page.
- The opened PDF never changes. `static/app.js` keeps a list of the user's changes, and the engine
  applies them whenever it draws a page or makes the download, so both always look the same.
- The PDF, the changes and the undo steps are kept in the browser's storage, so they are still
  there after a reload. They are removed once unused for 7 days.
- After changing `app.js`, `engine-worker.js` or `styles.css`, raise the `?v=` numbers in
  `index.html` and `app.js` so browsers fetch the new files.

## Tests

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m unittest discover -s tests
```

## Server version (no longer needed)

`main.py` and the `Dockerfile` are from when the PDF work ran on a server. They still serve the
page, but the page no longer uses the server's `/api` addresses.

```bash
docker build -t pdf-editor .
docker run -p 8000:8000 -v pdf-sessions:/app/.sessions pdf-editor
```

On Render or Railway: create a web service from this repo using the Dockerfile,
run a single instance, and mount a persistent disk at `/app/.sessions`.

### Settings (environment variables)

| Variable            | Default | Meaning                                         |
|---------------------|---------|-------------------------------------------------|
| `PORT`              | 8000    | Port to listen on (set automatically by hosts)  |
| `MAX_UPLOAD_MB`     | 50      | Largest PDF accepted                            |
| `SESSION_TTL_HOURS` | 720     | Uploaded documents unused this long are deleted (the Docker image sets 24) |

Note: there is no login. Anyone with a document's link can open it, so add
authentication before using it for confidential files.
