"""FastAPI server for the interactive PDF Text Editor with persistent sessions."""

from __future__ import annotations

import base64
import binascii
import functools
import json
import logging
import re
import os
import shutil
import threading
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote
from typing import Annotated, Any, List, Literal, Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from pdf_engine import (
    PasswordRequiredError,
    UnreadablePdfError,
    apply_edits_to_pdf,
    create_sample_pdf,
    extract_page_spans,
    find_text_in_pdf,
    get_pdf_info,
    open_uploaded_pdf,
    render_page_png,
    replace_text_in_pdf,
)
from pdf_images import EditError, extract_page_images

logger = logging.getLogger("pdf_editor")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
SESSIONS_DIR = BASE_DIR / ".sessions"
SESSIONS_DIR.mkdir(exist_ok=True)
MAX_HISTORY = 20
# Configurable through environment variables when deploying
MAX_UPLOAD_MB = float(os.environ.get("MAX_UPLOAD_MB", "50"))
SESSION_TTL_HOURS = float(os.environ.get("SESSION_TTL_HOURS", "720"))  # 30 days
CLEANUP_INTERVAL_SECONDS = 600

# Serializes read-modify-write of a session so concurrent requests can't lose edits
_SESSION_LOCK = threading.Lock()
_last_cleanup = 0.0


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Only a running server may delete old documents; importing this module (tests, tools) must not
    cleanup_expired_sessions(force=True)
    yield


app = FastAPI(title="PDF Text Editor", version="2.1.0", lifespan=lifespan)
# Without this, browsers may keep running an old copy of the page after an update
REVALIDATE = {"Cache-Control": "no-cache"}


class RevalidatedStaticFiles(StaticFiles):
    def file_response(self, *args: Any, **kwargs: Any) -> Response:
        response = super().file_response(*args, **kwargs)
        response.headers.update(REVALIDATE)
        return response


app.mount("/static", RevalidatedStaticFiles(directory=str(STATIC_DIR)), name="static")


class EditItem(BaseModel):
    action: str  # "edit" | "delete" | "add" | "edit_image" | "delete_image" | "add_image"
    page_index: int
    text: str = ""
    orig_bbox: Optional[List[float]] = None
    origin: Optional[List[float]] = None
    x: float = 0.0
    y: float = 0.0
    dx: float = 0.0
    dy: float = 0.0
    size: float = 12.0
    color: str = "#000000"
    family: str = "sans"
    bold: bool = False
    italic: bool = False
    original_font: Optional[str] = None
    format_modified: bool = False
    wrap: bool = False
    box_width: Optional[float] = None
    bg_color: Optional[str] = None
    rotate: Optional[int] = None
    # Images only
    image_index: Optional[int] = None
    bbox: Optional[List[float]] = None
    image_data: Optional[str] = None  # new picture, base64


class ApplyEditsRequest(BaseModel):
    edits: list[EditItem]


class ReplaceRequest(BaseModel):
    query: str
    replacement: str
    case_sensitive: bool = False


def _locked(fn):
    """Run a session-modifying endpoint while holding the session lock."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        with _SESSION_LOCK:
            return fn(*args, **kwargs)
    return wrapper


def _session_dir(doc_id: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{12}", doc_id):
        raise HTTPException(status_code=400, detail="Invalid document ID")
    return SESSIONS_DIR / doc_id


def cleanup_expired_sessions(force: bool = False) -> int:
    """Delete sessions untouched for SESSION_TTL_HOURS. Runs at most every 10 minutes."""
    global _last_cleanup
    now = time.time()
    if not force and now - _last_cleanup < CLEANUP_INTERVAL_SECONDS:
        return 0
    _last_cleanup = now
    cutoff = now - SESSION_TTL_HOURS * 3600
    removed = 0
    for sdir in SESSIONS_DIR.iterdir():
        try:
            if sdir.is_dir() and sdir.stat().st_mtime < cutoff:
                shutil.rmtree(sdir, ignore_errors=True)
                removed += 1
        except FileNotFoundError:
            pass
    return removed


async def _read_upload_limited(file: UploadFile) -> bytes:
    """Read an upload, refusing anything larger than MAX_UPLOAD_MB."""
    limit = int(MAX_UPLOAD_MB * 1024 * 1024)
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(1024 * 1024)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise HTTPException(
                status_code=413,
                detail=f"File is too large (limit is {MAX_UPLOAD_MB:g} MB)",
            )
        chunks.append(chunk)
    return b"".join(chunks)


def _create_session(filename: str, pdf_bytes: bytes, password: str = "") -> dict[str, Any]:
    # Check the file before creating anything, so a bad upload leaves no folder behind
    pdf_bytes, info = open_uploaded_pdf(pdf_bytes, password)
    cleanup_expired_sessions()
    doc_id = uuid.uuid4().hex[:12]
    sdir = _session_dir(doc_id)
    sdir.mkdir(parents=True, exist_ok=True)
    (sdir / "current.pdf").write_bytes(pdf_bytes)
    (sdir / "meta.json").write_text(
        json.dumps({"filename": filename, "history": []}),
        encoding="utf-8",
    )
    return {
        "doc_id": doc_id,
        "filename": filename,
        "can_undo": False,
        **info,
    }


def _load_session(doc_id: str) -> tuple[Path, dict[str, Any], bytes]:
    sdir = _session_dir(doc_id)
    meta_path = sdir / "meta.json"
    pdf_path = sdir / "current.pdf"
    if not meta_path.exists() or not pdf_path.exists():
        raise HTTPException(status_code=404, detail="Document session not found")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    try:
        os.utime(sdir)  # mark as recently used so cleanup keeps it
    except OSError:
        pass
    return sdir, meta, pdf_path.read_bytes()


def _save_session_update(
    sdir: Path, meta: dict[str, Any], old_bytes: bytes, new_bytes: bytes
) -> None:
    history: list[str] = meta.get("history", [])
    snap_name = f"history_{uuid.uuid4().hex[:8]}.pdf"
    (sdir / snap_name).write_bytes(old_bytes)
    history.append(snap_name)

    while len(history) > MAX_HISTORY:
        oldest = history.pop(0)
        oldest_path = sdir / oldest
        if oldest_path.exists():
            oldest_path.unlink()

    meta["history"] = history
    (sdir / "current.pdf").write_bytes(new_bytes)
    (sdir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")


@app.api_route("/health", methods=["GET", "HEAD"])
def health() -> dict[str, str]:
    """Lightweight endpoint for uptime monitors (e.g. UptimeRobot)."""
    return {"status": "ok"}


@app.get("/")
def serve_index() -> FileResponse:
    return FileResponse(BASE_DIR / "index.html", headers=REVALIDATE)


@app.get("/{name}.py")
def serve_engine_file(name: Literal["pdf_engine", "pdf_images", "browser_api"]) -> FileResponse:
    """The page runs these in the browser; see static/engine-worker.js."""
    return FileResponse(BASE_DIR / f"{name}.py", headers=REVALIDATE)


@app.post("/api/upload")
async def upload_pdf(
    file: UploadFile = File(...), password: Annotated[Optional[str], Form()] = None
) -> dict[str, Any]:
    if not file.filename or not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Please upload a valid .pdf file")
    pdf_bytes = await _read_upload_limited(file)
    if not pdf_bytes.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="Uploaded file is not a valid PDF")
    try:
        return _create_session(file.filename, pdf_bytes, password or "")
    except PasswordRequiredError as exc:
        raise HTTPException(
            status_code=422, detail={"code": "password_required", "message": str(exc)}
        ) from exc
    except UnreadablePdfError as exc:
        raise HTTPException(
            status_code=400, detail="This PDF could not be opened. It may be damaged."
        ) from exc


@app.post("/api/sample")
def load_sample_pdf() -> dict[str, Any]:
    pdf_bytes = create_sample_pdf()
    return _create_session("sample_proposal.pdf", pdf_bytes)


@app.get("/api/doc/{doc_id}/info")
def document_info(doc_id: str) -> dict[str, Any]:
    _, meta, pdf_bytes = _load_session(doc_id)
    info = get_pdf_info(pdf_bytes)
    return {
        "doc_id": doc_id,
        "filename": meta["filename"],
        "can_undo": len(meta.get("history", [])) > 0,
        **info,
    }


@app.get("/api/doc/{doc_id}/page/{page_index}/image")
def page_image(
    doc_id: str,
    page_index: int,
    zoom: float = Query(default=2.0, ge=0.2, le=4.0),
) -> Response:
    _, _, pdf_bytes = _load_session(doc_id)
    try:
        png_bytes = render_page_png(pdf_bytes, page_index, zoom=zoom)
    except IndexError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(
        content=png_bytes,
        media_type="image/png",
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/doc/{doc_id}/page/{page_index}/spans")
def page_spans(doc_id: str, page_index: int) -> dict[str, Any]:
    _, _, pdf_bytes = _load_session(doc_id)
    try:
        data = extract_page_spans(pdf_bytes, page_index)
    except IndexError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    try:
        data["images"] = extract_page_images(pdf_bytes, page_index)
    except Exception:  # an odd image must not stop the text from being editable
        logger.exception("Could not list images on page %d", page_index)
        data["images"] = []
    return data


def _engine_edit(item: EditItem) -> dict[str, Any]:
    """Convert a request item to an engine edit, decoding its picture if it has one."""
    edit = item.model_dump(exclude={"image_data"})
    if item.image_data:
        # base64 is 4/3 the size of the data
        if len(item.image_data) > MAX_UPLOAD_MB * 1024 * 1024 * 4 / 3:
            raise EditError(f"That image is too large (limit is {MAX_UPLOAD_MB:g} MB).")
        try:
            edit["image_bytes"] = base64.b64decode(item.image_data, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise EditError("That image could not be read.") from exc
    return edit


@app.post("/api/doc/{doc_id}/apply")
@_locked
def apply_edits(doc_id: str, payload: ApplyEditsRequest) -> dict[str, Any]:
    sdir, meta, pdf_bytes = _load_session(doc_id)
    if not payload.edits:
        info = get_pdf_info(pdf_bytes)
        return {
            "doc_id": doc_id,
            "filename": meta["filename"],
            "can_undo": len(meta.get("history", [])) > 0,
            **info,
        }

    try:
        updated_bytes = apply_edits_to_pdf(pdf_bytes, [_engine_edit(item) for item in payload.edits])
    except EditError as exc:
        # Nothing was saved, so the browser still has every change
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    _save_session_update(sdir, meta, pdf_bytes, updated_bytes)
    info = get_pdf_info(updated_bytes)
    return {
        "doc_id": doc_id,
        "filename": meta["filename"],
        "can_undo": len(meta.get("history", [])) > 0,
        **info,
    }


@app.post("/api/doc/{doc_id}/undo")
@_locked
def undo_edits(doc_id: str) -> dict[str, Any]:
    sdir, meta, _ = _load_session(doc_id)
    history: list[str] = meta.get("history", [])
    if not history:
        raise HTTPException(status_code=400, detail="Nothing to undo")

    snap_name = history.pop()
    snap_path = sdir / snap_name
    if not snap_path.exists():
        raise HTTPException(status_code=404, detail="Undo snapshot missing")

    restored_bytes = snap_path.read_bytes()
    snap_path.unlink()
    meta["history"] = history
    (sdir / "current.pdf").write_bytes(restored_bytes)
    (sdir / "meta.json").write_text(json.dumps(meta), encoding="utf-8")

    info = get_pdf_info(restored_bytes)
    return {
        "doc_id": doc_id,
        "filename": meta["filename"],
        "can_undo": len(history) > 0,
        **info,
    }


@app.get("/api/doc/{doc_id}/find")
def find_text(
    doc_id: str,
    q: str = Query(default=""),
    case_sensitive: bool = Query(default=False),
) -> dict[str, Any]:
    _, _, pdf_bytes = _load_session(doc_id)
    return find_text_in_pdf(pdf_bytes, q, case_sensitive=case_sensitive)


@app.post("/api/doc/{doc_id}/replace")
@_locked
def replace_text(doc_id: str, payload: ReplaceRequest) -> dict[str, Any]:
    sdir, meta, pdf_bytes = _load_session(doc_id)
    try:
        updated_bytes, count = replace_text_in_pdf(
            pdf_bytes,
            payload.query,
            payload.replacement,
            case_sensitive=payload.case_sensitive,
        )
    except EditError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if count > 0:
        _save_session_update(sdir, meta, pdf_bytes, updated_bytes)

    info = get_pdf_info(updated_bytes)
    return {
        "doc_id": doc_id,
        "filename": meta["filename"],
        "replaced_count": count,
        "can_undo": len(meta.get("history", [])) > 0,
        **info,
    }


@app.get("/api/doc/{doc_id}/download")
def download_pdf(doc_id: str) -> Response:
    _, meta, pdf_bytes = _load_session(doc_id)
    out_name = f"edited_{meta['filename']}"
    # HTTP headers must be latin-1: send an ASCII fallback plus the UTF-8 name (RFC 5987)
    ascii_name = out_name.encode("ascii", "replace").decode().replace("?", "_").replace('"', "_")
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": (
                f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(out_name)}"
            ),
            "Cache-Control": "no-store",
        },
    )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="127.0.0.1", port=8000, reload=True)
