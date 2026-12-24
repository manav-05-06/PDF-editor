"""PDF text extraction, rendering, font matching, wrapping, and find/replace engine."""

from __future__ import annotations

import html
import os
import re
from functools import lru_cache
from pathlib import Path
from typing import Any

import fitz  # PyMuPDF

from pdf_images import IMAGE_ACTIONS, EditError, edit_page_images

BASE14_FONTS: dict[tuple[str, bool, bool], str] = {
    ("sans", False, False): "helv",
    ("sans", True, False): "hebo",
    ("sans", False, True): "heit",
    ("sans", True, True): "hebi",
    ("serif", False, False): "tiro",
    ("serif", True, False): "tibo",
    ("serif", False, True): "tiit",
    ("serif", True, True): "tibi",
    ("mono", False, False): "cour",
    ("mono", True, False): "cobo",
    ("mono", False, True): "coit",
    ("mono", True, True): "cobi",
}

BASE14_PREFIXES = ("helvetica", "times", "courier", "symbol", "zapfdingbats")

FONT_DIRS = (
    "/System/Library/Fonts/Supplemental",
    "/System/Library/Fonts",
    "/Library/Fonts",
)


def int_color_to_hex(color_int: int) -> str:
    """Convert a PyMuPDF 0xRRGGBB integer color to a #RRGGBB hex string."""
    r = (color_int >> 16) & 0xFF
    g = (color_int >> 8) & 0xFF
    b = color_int & 0xFF
    return f"#{r:02x}{g:02x}{b:02x}"


def hex_to_rgb_tuple(hex_color: str | None) -> tuple[float, float, float]:
    """Convert #RRGGBB hex string to normalized (r, g, b) floats in [0, 1]."""
    if not hex_color:
        return (0.0, 0.0, 0.0)
    cleaned = hex_color.lstrip("#")
    if len(cleaned) != 6:
        return (0.0, 0.0, 0.0)
    r = int(cleaned[0:2], 16) / 255.0
    g = int(cleaned[2:4], 16) / 255.0
    b = int(cleaned[4:6], 16) / 255.0
    return (r, g, b)


def detect_font_style(font_name: str, flags: int) -> tuple[str, bool, bool]:
    """Infer (family, bold, italic) from a PDF font name and span flags."""
    lower = (font_name or "").lower()
    bold = bool(flags & 16) or any(
        k in lower for k in ("bold", "black", "heavy", "demi", "semibold", "-bd")
    )
    italic = bool(flags & 2) or any(
        k in lower for k in ("italic", "oblique", "slant", "-it")
    )

    if any(k in lower for k in ("cour", "mono", "consola", "menlo", "fira", "code")):
        family = "mono"
    elif any(k in lower for k in ("times", "serif", "garamond", "georgia", "cambria", "palatino")):
        family = "serif"
    else:
        family = "sans"

    return family, bold, italic


def get_base14_font(family: str, bold: bool, italic: bool) -> str:
    """Map (family, bold, italic) to a PyMuPDF built-in Base-14 font name."""
    fam = family if family in ("sans", "serif", "mono") else "sans"
    return BASE14_FONTS[(fam, bool(bold), bool(italic))]


@lru_cache(maxsize=1)
def _system_font_index() -> dict[str, str]:
    """Build a normalized-name -> font-file-path index of installed system TTF/OTF fonts."""
    index: dict[str, str] = {}
    for directory in FONT_DIRS:
        if not os.path.isdir(directory):
            continue
        for entry in Path(directory).iterdir():
            if entry.suffix.lower() not in (".ttf", ".otf"):
                continue
            norm = re.sub(r"[^a-z0-9]", "", entry.stem.lower())
            index.setdefault(norm, str(entry))
    return index


def match_system_font(
    original_font: str | None, bold: bool, italic: bool
) -> tuple[str, str] | None:
    """Try to match an embedded PDF font name to a local system TTF/OTF file."""
    if not original_font:
        return None
    clean = original_font.split("+", 1)[-1]
    lower = clean.lower()
    if any(lower.startswith(p) for p in BASE14_PREFIXES):
        return None

    base = re.sub(
        r"[-_, ]*(psmt|mt|std|pro|regular|bold|italic|oblique|semibold|demi|light|medium)+",
        "",
        lower,
    )
    base_norm = re.sub(r"[^a-z0-9]", "", base)
    if not base_norm:
        return None

    index = _system_font_index()
    suffix_candidates = []
    if bold and italic:
        suffix_candidates.append(f"{base_norm}bolditalic")
    elif bold:
        suffix_candidates.append(f"{base_norm}bold")
    elif italic:
        suffix_candidates.append(f"{base_norm}italic")
    suffix_candidates.append(base_norm)

    for candidate in suffix_candidates:
        if candidate in index:
            return f"sys_{candidate}", index[candidate]
    return None


def resolve_font(
    original_font: str | None,
    family: str,
    bold: bool,
    italic: bool,
    use_original_font: bool = True,
) -> tuple[str, str | None]:
    """Return (fontname, fontfile_or_none) for inserting text."""
    if use_original_font and original_font:
        matched = match_system_font(original_font, bold, italic)
        if matched:
            return matched
    return get_base14_font(family, bold, italic), None


CSS_FAMILY = {"sans": "sans-serif", "serif": "serif", "mono": "monospace"}
# Distance from the top of an HTML line box to the text baseline, as a fraction of font size.
HTML_BASELINE_RATIO = 0.971
# The HTML engine starts text 1pt right of the box edge.
HTML_LEFT_INSET = 1.0


def _encodable(text: str, encoding: str) -> bool:
    try:
        text.encode(encoding)
        return True
    except UnicodeEncodeError:
        return False


@lru_cache(maxsize=32)
def _load_font(fontfile: str) -> fitz.Font:
    return fitz.Font(fontfile=fontfile)


def needs_html_engine(text: str, fontfile: str | None) -> bool:
    """True if plain insertion would lose characters, so the HTML engine must draw the text.

    PyMuPDF writes text in the built-in fonts as Latin-1 and turns anything else, such as
    € “ ” ’ and –, into a dot. Font files cover those, but other scripts also need shaping.
    """
    if not fontfile:
        return not _encodable(text, "latin-1")
    if not _encodable(text, "cp1252"):
        return True
    font = _load_font(fontfile)
    return any(not font.has_glyph(ord(c)) for c in set(text) if not c.isspace())


def dir_to_rotate(direction: Any) -> int:
    """Convert a PyMuPDF line direction vector to an insert_text `rotate` angle."""
    dx, dy = float(direction[0]), float(direction[1])
    if abs(dx) >= abs(dy):
        return 0 if dx >= 0 else 180
    return 90 if dy < 0 else 270


def _display_rect_to_page(page: fitz.Page, rect: fitz.Rect) -> fitz.Rect:
    return (fitz.Rect(rect) * page.derotation_matrix).normalize()


def _insert_unicode_text(
    page: fitz.Page,
    display_rect: fitz.Rect,
    text: str,
    size: float,
    color: str,
    family: str,
    bold: bool,
    italic: bool,
    wrap: bool,
    rotate: int,
) -> bool:
    """Insert text with full Unicode support and script shaping (Devanagari, etc.).

    Uses MuPDF's HTML engine, which falls back to bundled Noto fonts per script.
    `display_rect` is the text box in display (rotated-page) coordinates.
    Returns False, having drawn nothing, if the text does not fit.
    """
    css = (
        f"* {{ font-family: {CSS_FAMILY.get(family, 'sans-serif')}; font-size: {size}px; "
        f"color: {color or '#000000'}; font-weight: {'bold' if bold else 'normal'}; "
        f"font-style: {'italic' if italic else 'normal'}; margin: 0; padding: 0; "
        f"white-space: {'pre-wrap' if wrap else 'pre'}; }}"
    )
    body = html.escape(text).replace("\n", "<br>")
    spare_height, _ = page.insert_htmlbox(
        _display_rect_to_page(page, display_rect),
        f"<div>{body}</div>",
        css=css,
        scale_low=1,  # never shrink the text to fit
        rotate=rotate,
    )
    return spare_height >= 0


def _wrap_lines(lines: list[str], font: fitz.Font, size: float, width: float) -> list[str]:
    """Break lines between words, or inside a word that is wider than a whole line."""
    def fits(text: str) -> bool:
        return font.text_length(text.rstrip(), size) <= width

    wrapped = []
    for text in lines:
        line = ""
        for word in re.findall(r"\s*\S+\s*?|\s+$", text):
            if line and not fits(line + word):
                wrapped.append(line.rstrip())
                line, word = "", word.lstrip()
            while len(word) > 1 and not fits(word):
                cut = next(n for n in range(len(word) - 1, 0, -1) if n == 1 or fits(word[:n]))
                wrapped.append(word[:cut])
                word = word[cut:]
            line += word
        wrapped.append(line.rstrip())
    return wrapped


def _does_not_fit(text: str, page: fitz.Page) -> EditError:
    snippet = " ".join(text.split())
    if len(snippet) > 30:
        snippet = snippet[:30].rstrip() + "…"
    return EditError(
        f"“{snippet}” runs past the bottom of page {page.number + 1}. "
        "Shorten it, make it smaller or move it up."
    )


class UnreadablePdfError(ValueError):
    """The uploaded file cannot be opened as a PDF."""


class PasswordRequiredError(ValueError):
    """The uploaded PDF needs a password, or the given one is wrong."""


def open_uploaded_pdf(pdf_bytes: bytes, password: str = "") -> tuple[bytes, dict[str, Any]]:
    """Check an uploaded PDF and unlock it. Returns (unlocked bytes, page info)."""
    try:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    except Exception as exc:
        raise UnreadablePdfError from exc
    try:
        if doc.needs_pass:
            if not password:
                raise PasswordRequiredError("This PDF is password-protected.")
            if not doc.authenticate(password):
                raise PasswordRequiredError("That password is not correct.")
            pdf_bytes = doc.tobytes(encryption=fitz.PDF_ENCRYPT_NONE)
    finally:
        doc.close()
    try:
        info = get_pdf_info(pdf_bytes)
    except Exception as exc:
        raise UnreadablePdfError from exc
    if info["page_count"] == 0:
        raise UnreadablePdfError
    return pdf_bytes, info


def get_pdf_info(pdf_bytes: bytes) -> dict[str, Any]:
    """Return page count and dimensions (in PDF points) for a PDF."""
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        pages = []
        for idx, page in enumerate(doc):
            rect = page.rect
            pages.append({
                "page_index": idx,
                "width": round(rect.width, 2),
                "height": round(rect.height, 2),
            })
        return {"page_count": len(doc), "pages": pages}
    finally:
        doc.close()


def render_page_png(
    pdf_bytes: bytes,
    page_index: int,
    zoom: float = 2.0,
    edits: list[dict[str, Any]] | None = None,
) -> bytes:
    """Render a page to PNG bytes at the given zoom factor.

    `edits` shows the page as it would look with them, without changing the PDF.
    """
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        if page_index < 0 or page_index >= len(doc):
            raise IndexError(f"Page index {page_index} out of range (0..{len(doc) - 1})")
        if edits:
            _edit_document(doc, edits)
        page = doc[page_index]
        matrix = fitz.Matrix(zoom, zoom)
        pix = page.get_pixmap(matrix=matrix, alpha=False)
        return pix.tobytes("png")
    finally:
        doc.close()


def _merge_line_spans(raw_spans: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge adjacent same-style spans on the same line for cleaner sentence editing."""
    merged: list[dict[str, Any]] = []
    for sp in raw_spans:
        text = sp.get("text", "")
        if not text:
            continue
        if not text.strip() and not merged:
            continue
        if not merged:
            if text.strip():
                merged.append(dict(sp))
            continue

        prev = merged[-1]
        same_font = prev.get("font") == sp.get("font")
        same_size = abs(float(prev.get("size", 12)) - float(sp.get("size", 12))) < 0.35
        same_color = prev.get("color") == sp.get("color")
        gap = float(sp["bbox"][0]) - float(prev["bbox"][2])
        max_gap = float(prev.get("size", 12)) * 0.6

        if same_font and same_size and same_color and -2.0 <= gap <= max_gap:
            prev["text"] = prev["text"] + text
            prev["bbox"] = [
                min(prev["bbox"][0], sp["bbox"][0]),
                min(prev["bbox"][1], sp["bbox"][1]),
                max(prev["bbox"][2], sp["bbox"][2]),
                max(prev["bbox"][3], sp["bbox"][3]),
            ]
        elif text.strip():
            merged.append(dict(sp))

    return [m for m in merged if m.get("text", "").strip()]


def extract_page_spans(pdf_bytes: bytes, page_index: int) -> dict[str, Any]:
    """Extract editable text spans with bounding boxes and style metadata."""
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        if page_index < 0 or page_index >= len(doc):
            raise IndexError(f"Page index {page_index} out of range (0..{len(doc) - 1})")
        return _page_spans(doc[page_index], page_index)
    finally:
        doc.close()


def extract_all_spans(pdf_bytes: bytes) -> list[dict[str, Any]]:
    """Spans for every page, opening the document only once."""
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        return [_page_spans(page, i) for i, page in enumerate(doc)]
    finally:
        doc.close()


def _page_spans(page: fitz.Page, page_index: int) -> dict[str, Any]:
    rect = page.rect  # as displayed, i.e. after /Rotate
    rot = page.rotation_matrix
    text_dict = page.get_text("dict", flags=fitz.TEXTFLAGS_TEXT)

    spans: list[dict[str, Any]] = []
    span_counter = 0

    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            line_rotate = dir_to_rotate(line.get("dir", (1, 0)))
            line_spans = _merge_line_spans(line.get("spans", []))
            for span in line_spans:
                text = span.get("text", "")
                if not text.strip():
                    continue
                # PyMuPDF reports unrotated page coordinates; the browser shows the
                # rotated page, so convert everything to display coordinates.
                raw_bbox = span.get("bbox", [0, 0, 0, 0])
                raw_origin = span.get("origin", [raw_bbox[0], raw_bbox[3]])
                bbox = list((fitz.Rect(raw_bbox) * rot).normalize())
                origin = list(fitz.Point(raw_origin) * rot)
                font_name = span.get("font", "")
                flags = int(span.get("flags", 0))
                family, bold, italic = detect_font_style(font_name, flags)
                size = float(span.get("size", 12.0))
                color = int_color_to_hex(int(span.get("color", 0)))

                spans.append({
                    "id": f"p{page_index}_s{span_counter}",
                    "text": text,
                    "bbox": [float(v) for v in bbox],
                    "origin": [float(origin[0]), float(origin[1])],
                    "size": float(size),
                    "color": color,
                    "family": family,
                    "bold": bold,
                    "italic": italic,
                    "original_font": font_name,
                    "rotate": line_rotate,
                })
                span_counter += 1

    return {
        "page_index": page_index,
        "width": round(rect.width, 2),
        "height": round(rect.height, 2),
        "rotation": page.rotation,
        "spans": spans,
    }


def apply_edits_to_pdf(pdf_bytes: bytes, edits: list[dict[str, Any]]) -> bytes:
    """Apply text and image edits, deletions, moves, and additions to a PDF.

    Raises EditError, leaving nothing half-applied, if an edit cannot be carried out.
    """
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        if _edit_document(doc, edits):
            doc.subset_fonts()
        return doc.tobytes(garbage=3, deflate=True)
    finally:
        doc.close()


def _edit_document(doc: fitz.Document, edits: list[dict[str, Any]]) -> bool:
    """Carry out edits on an open document. Returns whether font files were embedded."""
    used_custom_font = False
    edits_by_page: dict[int, list[dict[str, Any]]] = {}
    for edit in edits:
        p_idx = int(edit.get("page_index", 0))
        edits_by_page.setdefault(p_idx, []).append(edit)

    for page_index, page_edits in edits_by_page.items():
        if page_index < 0 or page_index >= len(doc):
            continue
        page = doc[page_index]

        # Images first: they are looked up by their position in the page's original
        # instructions, which the text edits below rewrite.
        image_edits = [e for e in page_edits if e.get("action") in IMAGE_ACTIONS]
        if image_edits:
            edit_page_images(page, image_edits)

        # All coordinates from the browser are display coordinates (page as shown,
        # after /Rotate). PyMuPDF wants unrotated page coordinates, so convert.
        derot = page.derotation_matrix

        # Step 1: Redact original text for modified/deleted/moved spans
        has_redactions = False
        for edit in page_edits:
            action = edit.get("action")
            if action in ("edit", "delete") and edit.get("orig_bbox"):
                x0, y0, x1, y1 = [float(v) for v in edit["orig_bbox"]]
                # shrink a little across the text line so neighbouring lines survive
                if int(edit.get("rotate") or page.rotation) % 180 == page.rotation % 180:
                    if (y1 - y0) > 4.0:
                        y0 += 0.5
                        y1 -= 0.5
                elif (x1 - x0) > 4.0:
                    x0 += 0.5
                    x1 -= 0.5
                redact_rect = _display_rect_to_page(page, fitz.Rect(x0, y0, x1, y1))
                bg = edit.get("bg_color")
                fill = hex_to_rgb_tuple(bg) if bg else False
                page.add_redact_annot(redact_rect, fill=fill)
                has_redactions = True

        if has_redactions:
            page.apply_redactions(
                images=fitz.PDF_REDACT_IMAGE_NONE,
                graphics=fitz.PDF_REDACT_LINE_ART_NONE,
            )

        # Step 2: Insert updated and newly added text
        for edit in page_edits:
            action = edit.get("action")
            if action not in ("edit", "add"):
                continue
            text = edit.get("text", "")
            if not text:
                continue

            size = max(4.0, float(edit.get("size", 12.0)))
            color_hex = edit.get("color", "#000000") or "#000000"
            color = hex_to_rgb_tuple(color_hex)
            family = edit.get("family", "sans")
            bold = bool(edit.get("bold", False))
            italic = bool(edit.get("italic", False))
            dx = float(edit.get("dx", 0.0))
            dy = float(edit.get("dy", 0.0))
            wrap = bool(edit.get("wrap", False))
            box_width = edit.get("box_width")
            # Existing text keeps its own direction; new text reads upright on screen.
            rotate = edit.get("rotate")
            rotate = page.rotation if rotate is None or action == "add" else int(rotate)

            if action == "edit":
                origin = edit.get("origin")
                orig_bbox = edit.get("orig_bbox")
                if origin and len(origin) == 2:
                    base_x = float(origin[0]) + dx
                    base_y = float(origin[1]) + dy
                elif orig_bbox:
                    base_x = float(orig_bbox[0]) + dx
                    base_y = float(orig_bbox[3]) - size * 0.15 + dy
                else:
                    base_x = float(edit.get("x", 50.0))
                    base_y = float(edit.get("y", 50.0))
            else:
                base_x = float(edit.get("x", 50.0))
                base_y = float(edit.get("y", 50.0)) + size * 0.85

            if wrap:
                avail_w = float(box_width) if box_width else max(120.0, page.rect.width - base_x - 36.0)
            else:
                avail_w = max(page.rect.width - base_x, 50.0)

            fontname, fontfile = resolve_font(
                edit.get("original_font"), family, bold, italic,
                use_original_font=not bool(edit.get("format_modified", False)),
            )
            use_html = needs_html_engine(text, fontfile)

            lines = text.splitlines() or [text]
            if wrap and not use_html:  # the HTML engine wraps by itself
                font = _load_font(fontfile) if fontfile else fitz.Font(fontname)
                lines = _wrap_lines(lines, font, size, avail_w)
            line_height = size * 1.2
            last_line_y = base_y + (len(lines) - 1) * line_height
            if base_y < page.rect.height < last_line_y:
                raise _does_not_fit(text, page)

            if use_html:
                # €, ₹, Hindi and other scripts: HTML engine with Noto fallback fonts + shaping
                html_top = base_y - size * HTML_BASELINE_RATIO
                html_bottom = page.rect.height
                if not wrap:
                    # room for taller scripts; the lines were checked against the page above
                    html_bottom = max(html_bottom, last_line_y + len(lines) * size)
                box = fitz.Rect(base_x - HTML_LEFT_INSET, html_top, base_x + avail_w, html_bottom)
                if box.is_empty or not _insert_unicode_text(
                    page, box, text, size, color_hex, family, bold, italic, wrap, rotate
                ):
                    raise _does_not_fit(text, page)
                continue

            if fontfile:
                used_custom_font = True

            for line_idx, line_text in enumerate(lines):
                if not line_text:
                    continue
                pt = fitz.Point(base_x, base_y + line_idx * line_height) * derot
                page.insert_text(
                    pt,
                    line_text,
                    fontname=fontname,
                    fontfile=fontfile,
                    fontsize=size,
                    color=color,
                    rotate=rotate,
                )

    return used_custom_font


def find_text_in_pdf(
    pdf_bytes: bytes, query: str, case_sensitive: bool = False
) -> dict[str, Any]:
    """Find all occurrences of query across all pages."""
    if not query:
        return {"total_matches": 0, "matches": []}

    matches: list[dict[str, Any]] = []
    for page_index, page_data in enumerate(extract_all_spans(pdf_bytes)):
        for span in page_data["spans"]:
            haystack = span["text"] if case_sensitive else span["text"].lower()
            needle = query if case_sensitive else query.lower()
            if needle in haystack:
                matches.append({
                    "page_index": page_index,
                    "span_id": span["id"],
                    "text": span["text"],
                    "bbox": span["bbox"],
                })
    return {"total_matches": len(matches), "matches": matches}


def replace_text_in_pdf(
    pdf_bytes: bytes,
    query: str,
    replacement: str,
    case_sensitive: bool = False,
) -> tuple[bytes, int]:
    """Replace all occurrences of query across all pages, preserving span formatting."""
    if not query:
        return pdf_bytes, 0

    edits: list[dict[str, Any]] = []
    replaced_count = 0
    pattern = re.compile(re.escape(query), 0 if case_sensitive else re.IGNORECASE)

    for page_index, page_data in enumerate(extract_all_spans(pdf_bytes)):
        for span in page_data["spans"]:
            new_text, count = pattern.subn(lambda _m: replacement, span["text"])
            if count > 0:
                replaced_count += count
                edits.append({
                    "action": "edit",
                    "page_index": page_index,
                    "text": new_text,
                    "orig_bbox": span["bbox"],
                    "origin": span["origin"],
                    "size": span["size"],
                    "color": span["color"],
                    "family": span["family"],
                    "bold": span["bold"],
                    "italic": span["italic"],
                    "original_font": span.get("original_font"),
                    "rotate": span.get("rotate"),
                    "format_modified": False,
                    "bg_color": None,
                })

    if not edits:
        return pdf_bytes, 0
    return apply_edits_to_pdf(pdf_bytes, edits), replaced_count


def create_sample_pdf() -> bytes:
    """Create a clean 2-page sample PDF for testing and immediate demo use."""
    doc = fitz.open()

    # Page 1: Project Proposal / Invoice-style document
    p1 = doc.new_page(width=595, height=842)  # A4
    p1.draw_rect(fitz.Rect(40, 40, 555, 115), color=(0.15, 0.35, 0.65), fill=(0.15, 0.35, 0.65))
    p1.insert_text((58, 78), "ACME STUDIO", fontname="hebo", fontsize=22, color=(1, 1, 1))
    p1.insert_text((58, 100), "Creative Design & Engineering Proposal", fontname="helv", fontsize=11, color=(0.88, 0.92, 1))

    p1.insert_text((50, 155), "Prepared For:", fontname="hebo", fontsize=11, color=(0.25, 0.25, 0.25))
    p1.insert_text((50, 174), "Alex Rivera, Product Director", fontname="helv", fontsize=12, color=(0.1, 0.1, 0.1))
    p1.insert_text((50, 192), "Northstar Labs Inc.", fontname="helv", fontsize=11, color=(0.35, 0.35, 0.35))

    p1.insert_text((380, 155), "Date:", fontname="hebo", fontsize=11, color=(0.25, 0.25, 0.25))
    p1.insert_text((425, 155), "December 8, 2026", fontname="helv", fontsize=11, color=(0.1, 0.1, 0.1))
    p1.insert_text((380, 174), "Quote #:", fontname="hebo", fontsize=11, color=(0.25, 0.25, 0.25))
    p1.insert_text((435, 174), "QT-2026-042", fontname="cour", fontsize=11, color=(0.1, 0.1, 0.1))

    p1.draw_line((50, 220), (545, 220), color=(0.82, 0.85, 0.9), width=1)

    p1.insert_text((50, 252), "1. Executive Summary", fontname="hebo", fontsize=14, color=(0.15, 0.35, 0.65))
    p1.insert_text((50, 276), "This document outlines the deliverables, timeline, and pricing for the", fontname="helv", fontsize=11, color=(0.15, 0.15, 0.15))
    p1.insert_text((50, 294), "interactive PDF editor web application. Click any text to edit it directly.", fontname="helv", fontsize=11, color=(0.15, 0.15, 0.15))

    p1.insert_text((50, 340), "2. Scope & Pricing", fontname="hebo", fontsize=14, color=(0.15, 0.35, 0.65))
    p1.draw_rect(fitz.Rect(50, 355, 545, 382), color=(0.93, 0.95, 0.98), fill=(0.93, 0.95, 0.98))
    p1.insert_text((60, 373), "Deliverable", fontname="hebo", fontsize=10, color=(0.2, 0.2, 0.2))
    p1.insert_text((360, 373), "Timeline", fontname="hebo", fontsize=10, color=(0.2, 0.2, 0.2))
    p1.insert_text((475, 373), "Amount", fontname="hebo", fontsize=10, color=(0.2, 0.2, 0.2))

    rows = [
        ("PDF Text Extraction Engine", "Week 1", "$2,400"),
        ("Interactive Canvas & Toolbar", "Week 2", "$3,200"),
        ("Testing & Deployment", "Week 3", "$1,400"),
    ]
    y = 404
    for name, time_str, price in rows:
        p1.insert_text((60, y), name, fontname="helv", fontsize=10.5, color=(0.15, 0.15, 0.15))
        p1.insert_text((360, y), time_str, fontname="helv", fontsize=10.5, color=(0.3, 0.3, 0.3))
        p1.insert_text((475, y), price, fontname="cour", fontsize=10.5, color=(0.1, 0.1, 0.1))
        p1.draw_line((50, y + 10), (545, y + 10), color=(0.9, 0.9, 0.9), width=0.7)
        y += 30

    p1.insert_text((360, 505), "Total Estimate:", fontname="hebo", fontsize=12, color=(0.15, 0.35, 0.65))
    p1.insert_text((475, 505), "$7,000", fontname="hebo", fontsize=12, color=(0.15, 0.35, 0.65))

    p1.insert_text((50, 790), "Page 1 of 2  |  Confidential Proposal", fontname="heit", fontsize=9, color=(0.5, 0.5, 0.5))

    # Page 2: Notes & Approval
    p2 = doc.new_page(width=595, height=842)
    p2.insert_text((50, 70), "3. Terms & Approval", fontname="hebo", fontsize=16, color=(0.15, 0.35, 0.65))
    p2.insert_text((50, 105), "All deliverables include full source code and automated test coverage.", fontname="tiro", fontsize=12, color=(0.15, 0.15, 0.15))
    p2.insert_text((50, 125), "Payment is due within 30 days of final milestone acceptance.", fontname="tiro", fontsize=12, color=(0.15, 0.15, 0.15))
    p2.insert_text((50, 190), "Authorized Signature: ___________________________", fontname="helv", fontsize=11, color=(0.2, 0.2, 0.2))
    p2.insert_text((50, 790), "Page 2 of 2  |  Confidential Proposal", fontname="heit", fontsize=9, color=(0.5, 0.5, 0.5))

    return doc.tobytes()
