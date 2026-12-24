"""Find, move, resize, replace, delete and add images on a PDF page.

Images are edited by rewriting the page's drawing instructions rather than by blanking
an area, so only the chosen image changes: text, backgrounds and other images that
overlap it are left alone.

Coordinates: `bbox` values exchanged with the browser are display coordinates (the page
as shown, after /Rotate, y pointing down). Inside this module, matrices map to the PDF's
own page space unless a name says otherwise.
"""

from __future__ import annotations

import math
import re
import struct
from dataclasses import dataclass
from typing import Any, Iterator, NamedTuple, Optional

import fitz  # PyMuPDF

IMAGE_ACTIONS = ("edit_image", "delete_image", "add_image")
MIN_IMAGE_SIZE = 2.0  # points; smaller images are spacers or hairlines, not worth editing
MAX_IMAGE_PIXELS = 60_000_000
MAX_FORM_DEPTH = 8

Box = tuple  # (x0, y0, x1, y1)


class EditError(ValueError):
    """An edit that cannot be applied. The message is shown to the user."""


# ---------- reading drawing instructions ----------

_WS = rb"\x00\t\n\f\r "
_DELIM = rb"()<>\[\]{}/%"
_TOKEN = re.compile(
    rb"(?P<skip>[" + _WS + rb"]+|%[^\r\n]*)"
    rb"|(?P<string>\()"
    rb"|(?P<operand>/[^" + _WS + _DELIM + rb"]*|<<|>>|<[^<>]*>|[\[\]{}])"
    rb"|(?P<word>[^" + _WS + _DELIM + rb"]+)"
    rb"|(?P<junk>.)",
    re.S,
)
_STRING_PART = re.compile(rb"\\.|[()]", re.S)
_INLINE_END = re.compile(rb"[" + _WS + rb"]EI(?=[" + _WS + rb"]|$)")


class _Unreadable(Exception):
    """The drawing instructions are too damaged to edit safely."""


def _string_end(data: bytes, pos: int) -> int:
    depth = 1
    for part in _STRING_PART.finditer(data, pos):
        token = part.group()
        if token == b"(":
            depth += 1
        elif token == b")":
            depth -= 1
            if depth == 0:
                return part.end()
    raise _Unreadable("unterminated string")


def _inline_image_end(data: bytes, pos: int) -> int:
    """End of an inline image whose binary data starts at pos."""
    for match in _INLINE_END.finditer(data, pos):
        # The bytes "EI" can occur inside the data; real drawing instructions follow the end.
        tail = data[match.end():match.end() + 16]
        if all(32 <= b < 127 or b in b"\t\n\f\r" for b in tail):
            return match.end()
    raise _Unreadable("unterminated inline image")


def _operations(data: bytes) -> Iterator[tuple]:
    """Yield (operator, operands, start, end). An inline image is one b"BI" operation."""
    operands: list = []
    start: Optional[int] = None
    pos, size = 0, len(data)
    while pos < size:
        match = _TOKEN.match(data, pos)
        kind, token = match.lastgroup, match.group()
        token_start, pos = pos, match.end()
        if kind in ("skip", "junk"):
            continue
        if start is None:
            start = token_start
        if kind == "string":
            pos = _string_end(data, pos)
            operands.append(data[token_start:pos])
        elif kind == "operand" or token[0] in b"+-.0123456789" or token in (b"true", b"false", b"null"):
            operands.append(token)
        elif token == b"BI":
            continue  # the image's settings follow, then ID and the data
        elif token == b"ID":
            pos = _inline_image_end(data, pos)
            yield b"BI", [], start, pos
            operands, start = [], None
        else:
            yield token, operands, start, pos
            operands, start = [], None


def _floats(tokens: list, count: int) -> Optional[list]:
    try:
        values = [float(t) for t in tokens[-count:]]
    except ValueError:
        return None
    return values if len(values) == count else None


def _format_matrix(matrix: fitz.Matrix) -> bytes:
    return " ".join(_format_number(v) for v in matrix).encode() + b" cm"


def _format_number(value: float) -> str:
    return f"{value:.8f}".rstrip("0").rstrip(".") or "0"


def _decode_name(token: bytes) -> str:
    raw = re.sub(rb"#([0-9A-Fa-f]{2})", lambda m: bytes([int(m.group(1), 16)]), token[1:])
    return raw.decode("utf-8", "surrogateescape")


# ---------- geometry ----------


def _bounds(points: list) -> Box:
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def _transform(points: Any, matrix: fitz.Matrix) -> list:
    a, b, c, d, e, f = matrix
    return [(x * a + y * c + e, x * b + y * d + f) for x, y in points]


def _corners(box: Box) -> list:
    x0, y0, x1, y1 = box
    return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]


def _transform_box(box: Box, matrix: fitz.Matrix) -> Box:
    return _bounds(_transform(_corners(box), matrix))


def _intersect(a: Box, b: Box) -> Box:
    return max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])


def _contains(outer: Optional[Box], inner: Box, tolerance: float = 0.5) -> bool:
    return outer is None or (
        inner[0] >= outer[0] - tolerance and inner[1] >= outer[1] - tolerance
        and inner[2] <= outer[2] + tolerance and inner[3] <= outer[3] + tolerance
    )


def _invertible(matrix: fitz.Matrix) -> bool:
    return abs(matrix.a * matrix.d - matrix.b * matrix.c) > 1e-9


def _pdf_to_display(page: fitz.Page) -> fitz.Matrix:
    """Matrix from the PDF's page space to the page as shown on screen."""
    rotation = page.rotation
    if rotation == 0:
        return page.transformation_matrix
    # PyMuPDF ignores the crop box offset in this matrix while a page is rotated
    rotate = fitz.Matrix(page.rotation_matrix)
    page.set_rotation(0)
    try:
        return page.transformation_matrix * rotate
    finally:
        page.set_rotation(rotation)


# ---------- locating images ----------


class _State(NamedTuple):
    """The parts of the graphics state that decide how an image looks."""

    ctm: fitz.Matrix
    clip: Optional[Box] = None  # bounds of the visible area
    movable: bool = True  # False when a shaped clip or soft mask is tied to the position
    replay: Optional[tuple] = None  # linked list of (previous, matrix, kind, payload)
    color_space: Optional[str] = None
    color: bytes = b""


@dataclass(frozen=True)
class _Step:
    """One drawing instruction; `form` is set when it draws a nested group."""

    start: int
    end: int
    form: Optional[int] = None


@dataclass
class _Placement:
    """One image drawn on the page. The same picture drawn twice gives two placements."""

    steps: tuple  # _Step per nesting level, the image itself last
    state: _State
    xref: Optional[int]  # None for an inline image
    source: bytes  # the instruction that draws it

    @property
    def visible(self) -> Box:
        box = _transform_box((0, 0, 1, 1), self.state.ctm)
        return _intersect(box, self.state.clip) if self.state.clip else box


_PATH_OPS = {b"m": 2, b"l": 2, b"c": 6, b"v": 4, b"y": 4, b"h": 0, b"re": 4}
_PAINT_OPS = {b"n", b"S", b"s", b"f", b"F", b"f*", b"B", b"B*", b"b", b"b*"}
_DEVICE_COLOR_SPACES = {"DeviceGray", "DeviceRGB", "DeviceCMYK", "Pattern"}


def _resource(doc: fitz.Document, owner: int, category: str, name: str) -> Optional[str]:
    kind, value = doc.xref_get_key(owner, f"Resources/{category}/{name}")
    if kind == "null":
        return None
    return value


def _reference(value: Optional[str]) -> Optional[int]:
    match = re.fullmatch(r"(\d+) \d+ R", value or "")
    return int(match.group(1)) if match else None


def _number_array(doc: fitz.Document, xref: int, key: str) -> Optional[list]:
    _, value = doc.xref_get_key(xref, key)
    target = _reference(value)
    if target:
        value = doc.xref_object(target)
    try:
        return [float(v) for v in value.strip("[] \n").split()]
    except ValueError:
        return None


def _apply_clip(state: _State, path_ops: list, source: bytes) -> _State:
    points: list = []
    for op, operands in path_ops:
        count = _PATH_OPS[op]
        values = _floats(operands, count) if count else []
        if values is None:
            continue
        if op == b"re":
            x, y, w, h = values
            points += [(x, y), (x + w, y), (x + w, y + h), (x, y + h)]
        else:
            points += list(zip(values[::2], values[1::2]))
    if not points:
        return state
    points = _transform(points, state.ctm)
    box = _bounds(points)
    subpaths = sum(op in (b"m", b"re") for op, _ in path_ops)
    is_rectangle = (
        subpaths == 1
        and not any(op in (b"c", b"v", b"y") for op, _ in path_ops)
        and all(
            min(abs(x - box[0]), abs(x - box[2])) < 0.01 and min(abs(y - box[1]), abs(y - box[3])) < 0.01
            for x, y in points
        )
    )
    return state._replace(
        clip=_intersect(state.clip, box) if state.clip else box,
        movable=state.movable and is_rectangle,
        replay=(state.replay, state.ctm, "clip", source + b" n"),
    )


def _scan_stream(
    doc: fitz.Document, data: bytes, owner: int, state: _State,
    parents: tuple, active: tuple, found: list,
) -> tuple:
    """Collect the images drawn by one stream. Returns (missing q, missing Q)."""
    stack: list = []
    underflow = 0
    path_ops: list = []
    path_start = clip_end = None

    for op, operands, start, end in _operations(data):
        if op == b"q":
            stack.append(state)
        elif op == b"Q":
            if stack:
                state = stack.pop()
            else:
                underflow += 1
        elif op == b"cm":
            values = _floats(operands, 6)
            if values:
                state = state._replace(ctm=fitz.Matrix(*values) * state.ctm)
        elif op in _PATH_OPS:
            if path_start is None:
                path_start = start
            path_ops.append((op, operands))
        elif op in (b"W", b"W*"):
            clip_end = end
        elif op in _PAINT_OPS:
            if clip_end is not None and path_start is not None:
                state = _apply_clip(state, path_ops, data[path_start:clip_end])
            path_ops, path_start, clip_end = [], None, None
        elif op == b"gs" and operands:
            name = _decode_name(operands[-1])
            value = _resource(doc, owner, "ExtGState", name)
            if value:
                kind, mask = doc.xref_get_key(owner, f"Resources/ExtGState/{name}/SMask")
                masked = kind != "null" and mask != "/None"
                state = state._replace(
                    movable=state.movable and not masked,
                    replay=(state.replay, state.ctm, "gs", value),
                )
        elif op in (b"g", b"rg", b"k"):
            state = state._replace(color_space=None, color=data[start:end])
        elif op == b"cs" and operands:
            name = _decode_name(operands[-1])
            space = f"/{name}" if name in _DEVICE_COLOR_SPACES else _resource(doc, owner, "ColorSpace", name)
            state = state._replace(color_space=space, color=b"")
        elif op in (b"sc", b"scn"):
            state = state._replace(color=data[start:end])
        elif op == b"BI":
            found.append(_Placement(parents + (_Step(start, end),), state, None, data[start:end]))
        elif op == b"Do" and operands:
            xref = _reference(_resource(doc, owner, "XObject", _decode_name(operands[-1])))
            if not xref:
                continue
            subtype = doc.xref_get_key(xref, "Subtype")[1]
            if subtype == "/Image":
                found.append(_Placement(parents + (_Step(start, end),), state, xref, data[start:end]))
            elif subtype == "/Form" and xref not in active and len(active) < MAX_FORM_DEPTH:
                inner = state
                matrix = _number_array(doc, xref, "Matrix")
                if matrix and len(matrix) == 6:
                    inner = inner._replace(ctm=fitz.Matrix(*matrix) * inner.ctm)
                bbox = _number_array(doc, xref, "BBox")
                if bbox and len(bbox) == 4:
                    x0, y0, x1, y1 = bbox
                    rect = [str(v).encode() for v in (x0, y0, x1 - x0, y1 - y0)]
                    inner = _apply_clip(inner, [(b"re", rect)], b" ".join(rect) + b" re W")
                _scan_stream(
                    doc, doc.xref_stream(xref) or b"", _form_owner(doc, xref, owner), inner,
                    parents + (_Step(start, end, xref),), active + (xref,), found,
                )
    return underflow, len(stack)


def _form_owner(doc: fitz.Document, form: int, parent: int) -> int:
    """The object whose /Resources a form uses: its own, or else its parent's."""
    return parent if doc.xref_get_key(form, "Resources")[0] == "null" else form


def _page_owner(doc: fitz.Document, page_xref: int) -> int:
    """The page, or the page-tree node it inherits /Resources from."""
    xref = page_xref
    for _ in range(64):
        if doc.xref_get_key(xref, "Resources")[0] != "null":
            return xref
        parent = _reference(doc.xref_get_key(xref, "Parent")[1])
        if not parent:
            break
        xref = parent
    return page_xref


def _scan_page(page: fitz.Page, data: bytes) -> tuple:
    found: list = []
    doc = page.parent
    balance = _scan_stream(
        doc, data, _page_owner(doc, page.xref), _State(ctm=fitz.Matrix(1, 1)), (), (), found
    )
    return found, balance


def _is_editable(placement: _Placement, display_box: Box, page_box: Box) -> bool:
    shown = _intersect(display_box, page_box)
    return (
        _invertible(placement.state.ctm)
        and display_box[2] - display_box[0] >= MIN_IMAGE_SIZE
        and display_box[3] - display_box[1] >= MIN_IMAGE_SIZE
        and shown[2] > shown[0] and shown[3] > shown[1]
    )


def extract_page_images(pdf_bytes: bytes, page_index: int) -> list:
    """List the images on a page as {"id", "index", "bbox"}, in drawing order."""
    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        if page_index < 0 or page_index >= len(doc):
            raise IndexError(f"Page index {page_index} out of range (0..{len(doc) - 1})")
        page = doc[page_index]
        if not page.get_image_info():
            return []  # skip reading what may be a very large drawing
        try:
            placements, _ = _scan_page(page, page.read_contents())
        except _Unreadable:
            return []
        to_display = _pdf_to_display(page)
        page_box = tuple(page.rect)
        images = []
        for index, placement in enumerate(placements):
            box = _transform_box(placement.visible, to_display)
            if _is_editable(placement, box, page_box):
                images.append({
                    "id": f"p{page_index}_i{index}",
                    "index": index,
                    "bbox": [round(v, 3) for v in box],
                })
        return images
    finally:
        doc.close()


# ---------- new image files ----------

# How a photo's stored pixels must be turned to look upright, per EXIF orientation value.
_EXIF_MATRICES = {
    2: (-1, 0, 0, 1, 1, 0),
    3: (-1, 0, 0, -1, 1, 1),
    4: (1, 0, 0, -1, 0, 1),
    5: (0, -1, -1, 0, 1, 1),
    6: (0, -1, 1, 0, 0, 1),
    7: (0, 1, 1, 0, 0, 0),
    8: (0, 1, -1, 0, 1, 0),
}


def _exif_orientation(data: bytes) -> int:
    """EXIF orientation (1-8) of a JPEG; 1 (upright) when absent or unreadable."""
    try:
        if data[:2] != b"\xff\xd8":
            return 1
        pos = 2
        while data[pos] == 0xFF and data[pos + 1] != 0xDA:
            length = struct.unpack(">H", data[pos + 2:pos + 4])[0]
            if data[pos + 1] == 0xE1 and data[pos + 4:pos + 10] == b"Exif\x00\x00":
                tiff = data[pos + 10:pos + 2 + length]
                order = "<" if tiff[:2] == b"II" else ">"
                offset = struct.unpack(order + "I", tiff[4:8])[0]
                count = struct.unpack(order + "H", tiff[offset:offset + 2])[0]
                for i in range(count):
                    entry = tiff[offset + 2 + i * 12:offset + 14 + i * 12]
                    if struct.unpack(order + "H", entry[:2])[0] == 0x0112:
                        return struct.unpack(order + "H", entry[8:10])[0]
                return 1
            pos += 2 + length
    except (struct.error, IndexError):
        pass
    return 1


def _embed_image(page: fitz.Page, data: bytes) -> tuple:
    """Store an image file in the PDF. Returns (xref, matrix that turns it upright)."""
    try:
        pixmap = fitz.Pixmap(data)
        pixels = pixmap.width * pixmap.height
    except Exception as exc:
        raise EditError("That image could not be read. Please use a PNG or JPEG file.") from exc
    if pixels > MAX_IMAGE_PIXELS:
        raise EditError("That image is too large. Please use one under 60 megapixels.")
    # This also draws the image, but the caller replaces the page's drawing instructions.
    xref = page.insert_image(page.rect, stream=data, keep_proportion=False)
    return xref, fitz.Matrix(*_EXIF_MATRICES.get(_exif_orientation(data), (1, 0, 0, 1, 0, 0)))


# ---------- applying edits ----------


def _add_resource(doc: fitz.Document, owner: int, category: str, value: str) -> bytes:
    """Register an object under a new name in a /Resources dictionary; returns /Name."""
    target, prefix = owner, "Resources/"
    shared = _reference(doc.xref_get_key(owner, "Resources")[1])
    if shared:
        target, prefix = shared, ""
    nested = _reference(doc.xref_get_key(target, prefix + category)[1])
    if nested:
        target, prefix = nested, ""
    else:
        prefix += f"{category}/"
    number = 0
    while _resource(doc, owner, category, f"Edit{number}") is not None:
        number += 1
    doc.xref_set_key(target, f"{prefix}Edit{number}", value)
    return f"/Edit{number}".encode()


def _new_stream(doc: fitz.Document, data: bytes, template: Optional[int] = None) -> int:
    xref = doc.get_new_xref()
    doc.update_object(xref, doc.xref_object(template) if template else "<<>>")
    if template:
        for key in ("Filter", "DecodeParms"):  # these described the old data
            doc.xref_set_key(xref, key, "null")
    doc.update_stream(xref, data)
    return xref


class _InPlace(NamedTuple):
    """Draw at the same point in the stream, so stacking order is kept."""

    matrix: fitz.Matrix  # applied on top of the matrix already in force
    xref: Optional[int] = None  # a replacement picture
    crop: tuple = ()  # corners of the visible part, when the image is partly hidden


def _polygon_clip(corners: tuple) -> bytes:
    points = [f"{_format_number(x)} {_format_number(y)}" for x, y in corners]
    return f"{points[0]} m {' l '.join(points[1:])} l h W n".encode()


def _rewrite_stream(doc: fitz.Document, data: bytes, owner: int, changes: list) -> bytes:
    """Apply (steps, _InPlace or None to remove) changes to a stream.

    Groups may be shared between pages, so an edit inside one goes to a private copy.
    """
    pieces: dict = {}
    nested: dict = {}
    for steps, change in changes:
        step = steps[0]
        if len(steps) > 1:
            nested.setdefault(step, []).append((steps[1:], change))
        elif change is None:
            pieces[step] = b""
        else:
            draw = data[step.start:step.end]
            if change.xref:
                draw = _add_resource(doc, owner, "XObject", f"{change.xref} 0 R") + b" Do"
            if change.crop:
                draw = _polygon_clip(change.crop) + b" " + draw
            pieces[step] = b"q " + _format_matrix(change.matrix) + b" " + draw + b" Q"
    for step, inner in nested.items():
        copy = _new_stream(doc, b"", template=step.form)
        content = _rewrite_stream(
            doc, doc.xref_stream(step.form) or b"", _form_owner(doc, copy, owner), inner
        )
        doc.update_stream(copy, content)
        pieces[step] = _add_resource(doc, owner, "XObject", f"{copy} 0 R") + b" Do"

    for step in sorted(pieces, key=lambda s: s.start, reverse=True):
        data = data[:step.start] + b" " + pieces[step] + b" " + data[step.end:]
    return data


def _draw_moved(doc: fitz.Document, owner: int, placement: _Placement, move: fitz.Matrix) -> bytes:
    """Draw an image on top of the page with its original crop, mask and opacity moved along."""
    state = placement.state
    parts = [b"q", _format_matrix(move)]
    entries, node = [], state.replay
    while node:
        entries.append(node[1:])
        node = node[0]
    for matrix, kind, payload in reversed(entries):
        if not _invertible(matrix):
            continue
        if kind == "gs":
            payload = _add_resource(doc, owner, "ExtGState", payload) + b" gs"
        parts += [_format_matrix(matrix), payload, _format_matrix(~matrix)]
    if state.color_space:
        space = state.color_space.encode()
        if not space.startswith(b"/"):
            space = _add_resource(doc, owner, "ColorSpace", state.color_space)
        parts.append(space + b" cs")
    parts += [state.color, _format_matrix(state.ctm)]
    if placement.xref:
        parts.append(_add_resource(doc, owner, "XObject", f"{placement.xref} 0 R") + b" Do")
    else:
        parts.append(placement.source)
    return b"\n".join(parts + [b"Q"])


def _checked_box(values: Any) -> Box:
    if not values or len(values) != 4 or not all(math.isfinite(v) for v in values):
        raise EditError("The image position is not valid.")
    x0, y0, x1, y1 = (float(v) for v in values)
    if x1 - x0 < 1 or y1 - y0 < 1:
        raise EditError("The image is too small.")
    return x0, y0, x1, y1


def edit_page_images(page: fitz.Page, edits: list) -> None:
    """Apply image edits to a page.

    edit_image:   {"image_index", "orig_bbox", "bbox", "image_bytes" (optional replacement)}
    delete_image: {"image_index", "orig_bbox"}
    add_image:    {"bbox", "image_bytes"}
    """
    doc = page.parent
    data = page.read_contents()
    try:
        placements, (missing_q, missing_Q) = _scan_page(page, data)
    except _Unreadable as exc:
        if any(e["action"] != "add_image" for e in edits):
            raise EditError(f"The images on page {page.number + 1} can't be edited.") from exc
        raise EditError(f"Images can't be added to page {page.number + 1}.") from exc

    to_display = _pdf_to_display(page)
    from_display = ~to_display
    page_box = _transform_box(tuple(page.rect), from_display)
    changes: dict = {}  # image index -> (steps, change)
    on_top: list = []  # functions returning instructions, called once resources are settled

    for edit in edits:
        new_file = edit.get("image_bytes")
        embedded = _embed_image(page, new_file) if new_file else None

        if embedded:
            x0, y0, x1, y1 = new_box = _checked_box(edit.get("bbox"))
            xref, turn = embedded
            upright = turn * fitz.Matrix(x1 - x0, 0, 0, y0 - y1, x0, y1) * from_display

            def draw_new(owner: int, xref: int = xref, matrix: fitz.Matrix = upright) -> bytes:
                name = _add_resource(doc, owner, "XObject", f"{xref} 0 R")
                return b"q " + _format_matrix(matrix) + b" " + name + b" Do Q"

        if edit["action"] == "add_image":
            if not embedded:
                raise EditError("No image file was provided.")
            on_top.append(draw_new)
            continue

        index = edit.get("image_index")
        if index is None or not 0 <= index < len(placements):
            raise EditError("This page has changed. Please reload and try again.")
        placement = placements[index]
        state = placement.state
        old_box = _transform_box(placement.visible, to_display)
        if not _is_editable(placement, old_box, tuple(page.rect)):
            raise EditError("That image can't be edited.")
        expected = edit.get("orig_bbox") or ()
        if len(expected) != 4 or any(abs(a - b) > 1 for a, b in zip(expected, old_box)):
            raise EditError("This page has changed. Please reload and try again.")

        if edit["action"] == "delete_image":
            changes[index] = (placement.steps, None)
            continue

        new_box = _checked_box(edit.get("bbox"))
        # Whatever lands outside the page is invisible anyway, so only the rest must fit.
        target = _intersect(_transform_box(new_box, from_display), page_box)
        fits_clip = state.movable and _contains(state.clip, target)
        if embedded:
            if fits_clip:
                changes[index] = (placement.steps, _InPlace(upright * ~state.ctm, xref))
            else:
                changes[index] = (placement.steps, None)
                on_top.append(draw_new)
            continue

        scale_x = (new_box[2] - new_box[0]) / (old_box[2] - old_box[0])
        scale_y = (new_box[3] - new_box[1]) / (old_box[3] - old_box[1])
        move = to_display * fitz.Matrix(
            scale_x, 0, 0, scale_y, new_box[0] - old_box[0] * scale_x, new_box[1] - old_box[1] * scale_y
        ) * from_display
        whole = _contains(state.clip, _transform_box((0, 0, 1, 1), state.ctm))
        if fits_clip:
            crop = () if whole else tuple(_transform(_corners(placement.visible), ~state.ctm))
            changes[index] = (placement.steps, _InPlace(state.ctm * move * ~state.ctm, crop=crop))
        else:
            changes[index] = (placement.steps, None)
            on_top.append(lambda owner, p=placement, m=move: _draw_moved(doc, owner, p, m))

    owner = _page_owner(doc, page.xref)
    content = _rewrite_stream(doc, data, owner, list(changes.values()))
    # Isolate the original instructions so nothing they leave behind affects what follows.
    parts = [b"q " * (missing_q + 1) + content + b"\n" + b"Q " * (missing_Q + 1)]
    parts += [draw(owner) for draw in on_top]
    page.set_contents(_new_stream(doc, b"\n".join(parts)))
    # Drops resources that are no longer drawn, so a deleted picture really leaves the file.
    page.clean_contents(sanitize=1)
