"""The PDF operations the page offers, run in the visitor's browser by static/engine-worker.js.

This module holds the PDF being edited; the worker keeps its earlier versions and saves them.
"""

from __future__ import annotations

import base64
import binascii
import json
from typing import Any, Optional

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

_pdf = b""


def _use(pdf_bytes: bytes, info: Optional[dict] = None) -> dict[str, Any]:
    """Make this the PDF being edited. Returns its page info."""
    global _pdf
    info = info or get_pdf_info(pdf_bytes)  # first, so a bad file changes nothing
    _pdf = pdf_bytes
    return info


def _open(data: bytes, password: str = "") -> tuple:
    if not data.startswith(b"%PDF"):
        raise EditError("That file is not a PDF.")
    pdf_bytes, info = open_uploaded_pdf(data, password)
    return _use(pdf_bytes, info), pdf_bytes


def _sample(_data: bytes) -> tuple:
    pdf_bytes = create_sample_pdf()
    return _use(pdf_bytes), pdf_bytes


def _load(data: bytes) -> tuple:
    return _use(data), None


def _page_image(_data: bytes, page: int, zoom: float) -> tuple:
    return {}, render_page_png(_pdf, page, zoom=min(max(zoom, 0.2), 4.0))


def _page_contents(_data: bytes, page: int) -> tuple:
    contents = extract_page_spans(_pdf, page)
    try:
        contents["images"] = extract_page_images(_pdf, page)
    except Exception as exc:  # an odd image must not stop the text from being editable
        print(f"Could not list images on page {page}: {exc!r}")
        contents["images"] = []
    return contents, None


def _engine_edit(edit: dict[str, Any]) -> dict[str, Any]:
    """Decode the edit's new picture, if it has one."""
    edit = dict(edit)
    picture = edit.pop("image_data", None)
    if picture:
        try:
            edit["image_bytes"] = base64.b64decode(picture, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise EditError("That image could not be read.") from exc
    return edit


def _apply(_data: bytes, edits: list) -> tuple:
    pdf_bytes = apply_edits_to_pdf(_pdf, [_engine_edit(edit) for edit in edits])
    return _use(pdf_bytes), pdf_bytes


def _replace(_data: bytes, query: str, replacement: str, case_sensitive: bool = False) -> tuple:
    pdf_bytes, count = replace_text_in_pdf(_pdf, query, replacement, case_sensitive=case_sensitive)
    info = _use(pdf_bytes)
    return {**info, "replaced_count": count}, pdf_bytes if count else None


def _find(_data: bytes, query: str, case_sensitive: bool = False) -> tuple:
    return find_text_in_pdf(_pdf, query, case_sensitive=case_sensitive), None


# Each returns (result, new file or None)
OPERATIONS = {
    "open": _open,
    "sample": _sample,
    "load": _load,
    "page_image": _page_image,
    "page_contents": _page_contents,
    "apply": _apply,
    "replace": _replace,
    "find": _find,
}


def run(op: str, args: str = "{}", data: Any = b"") -> tuple:
    """Run an operation with JSON arguments. Returns (JSON reply, new file or None).

    The reply holds "result", or "error" for a problem to show the user.
    """
    try:
        result, file = OPERATIONS[op](bytes(data), **json.loads(args))
    except PasswordRequiredError as exc:
        return _error(str(exc), "password_required"), None
    except UnreadablePdfError:
        return _error("This PDF could not be opened. It may be damaged."), None
    except EditError as exc:
        return _error(str(exc)), None
    except MemoryError:
        return _error("This PDF is too large to edit in this browser."), None
    return json.dumps({"result": result}), file


def _error(message: str, code: str = "") -> str:
    return json.dumps({"error": {"code": code, "message": message}})
