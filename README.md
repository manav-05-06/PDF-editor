# PDF Editor

A web-based PDF text editor built with FastAPI and PyMuPDF.

- Edit, move, restyle or delete existing text; add new text anywhere
- Find & Replace across all pages
- Rotated / landscape pages supported
- Unicode text, including ₹ and Hindi (Devanagari), via bundled Noto fonts
- Undo history, download the edited PDF

## Run locally

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/uvicorn main:app --reload
```

Open http://127.0.0.1:8000

## Tests

```bash
.venv/bin/python -m unittest discover -s tests
```

## Deploy (Docker)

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
| `SESSION_TTL_HOURS` | 24      | Uploaded documents unused this long are deleted |

Note: there is no login. Anyone with a document's link can open it, so add
authentication before using it for confidential files.
