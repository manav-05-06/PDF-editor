"""Tests for finding and editing images. Results are checked by rendering the page."""

import base64
import struct
import unittest

import fitz
from fastapi import HTTPException

import main as app_main
from pdf_engine import EditError, apply_edits_to_pdf, create_sample_pdf
from pdf_images import extract_page_images
from tests import test_pdf_engine

RED, GREEN, BLUE, WHITE = (255, 0, 0), (0, 160, 0), (0, 0, 255), (255, 255, 255)
YELLOW, GRAY = (255, 255, 0), (200, 200, 200)

# Same temporary documents folder as the other tests, so real documents are never touched
setUpModule = test_pdf_engine.setUpModule
tearDownModule = test_pdf_engine.tearDownModule


def picture(top_left=BLUE, rest=RED, kind="png", size=(40, 20)) -> bytes:
    """A picture with one marked corner, so turned or mirrored results are noticed."""
    w, h = size
    pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, w, h))
    pix.set_rect(pix.irect, rest)
    pix.set_rect(fitz.IRect(0, 0, w // 2, h // 2), top_left)
    return pix.tobytes(kind)


def new_page(rotation: int = 0):
    doc = fitz.open()
    page = doc.new_page(width=400, height=300)
    page.set_rotation(rotation)
    return doc, page


def draw(page: fitz.Page, content: bytes) -> None:
    """Replace the page's drawing instructions."""
    doc = page.parent
    xref = doc.get_new_xref()
    doc.update_object(xref, "<<>>")
    doc.update_stream(xref, content)
    page.set_contents(xref)


class ImageTestCase(unittest.TestCase):
    def color(self, pdf: bytes, x: float, y: float, page_index: int = 0) -> tuple:
        page = fitz.open(stream=pdf, filetype="pdf")[page_index]
        return page.get_pixmap().pixel(int(x), int(y))

    def assertColor(self, pdf, x, y, expected, page_index=0) -> None:
        actual = self.color(pdf, x, y, page_index)
        self.assertTrue(
            all(abs(a - b) < 30 for a, b in zip(actual, expected)), f"at ({x}, {y}): {actual}, expected {expected}"
        )

    def assertPicture(self, pdf, box, top_left=BLUE, rest=RED, page_index=0) -> None:
        """The picture fills the box and is upright."""
        x0, y0, x1, y1 = box
        dx, dy = (x1 - x0) / 5, (y1 - y0) / 5
        self.assertColor(pdf, x0 + dx, y0 + dy, top_left, page_index)
        self.assertColor(pdf, x1 - dx, y0 + dy, rest, page_index)
        self.assertColor(pdf, x0 + dx, y1 - dy, rest, page_index)
        self.assertColor(pdf, x1 - dx, y1 - dy, rest, page_index)

    def edit(self, pdf, bbox=None, index=0, page_index=0, action="edit_image", data=None) -> bytes:
        image = extract_page_images(pdf, page_index)[index]
        return apply_edits_to_pdf(pdf, [{
            "action": action, "page_index": page_index, "image_index": image["index"],
            "orig_bbox": image["bbox"], "bbox": bbox, "image_bytes": data,
        }])


class TestEditingImages(ImageTestCase):
    def setUp(self) -> None:
        doc, page = new_page()
        page.draw_rect(fitz.Rect(0, 0, 400, 300), color=None, fill=tuple(c / 255 for c in GRAY))
        page.insert_image(fitz.Rect(50, 50, 150, 100), stream=picture())
        page.insert_image(fitz.Rect(100, 80, 200, 130), stream=picture(YELLOW, GREEN))
        page.insert_text((60, 90), "Text over the image", fontsize=12)
        self.pdf = doc.tobytes()

    def test_lists_images_in_drawing_order(self) -> None:
        boxes = [[round(v) for v in i["bbox"]] for i in extract_page_images(self.pdf, 0)]
        self.assertEqual(boxes, [[50, 50, 150, 100], [100, 80, 200, 130]])

    def test_move_and_resize(self) -> None:
        for box in ([200, 180, 300, 230], [20, 150, 80, 290]):
            updated = self.edit(self.pdf, box)
            self.assertPicture(updated, box)
            self.assertColor(updated, 55, 55, GRAY)  # gone from the old place

    def test_overlapping_content_is_untouched(self) -> None:
        updated = self.edit(self.pdf, action="delete_image")
        self.assertColor(updated, 55, 55, GRAY)
        self.assertPicture(updated, (100, 80, 200, 130), YELLOW, GREEN)
        self.assertIn("Text over the image", fitz.open(stream=updated, filetype="pdf")[0].get_text())

    def test_stacking_order_is_kept(self) -> None:
        updated = self.edit(self.pdf, [90, 70, 210, 140])  # now fully under the second image
        self.assertPicture(updated, (100, 80, 200, 130), YELLOW, GREEN)
        self.assertColor(updated, 205, 135, RED)

    def test_deleted_picture_leaves_the_file(self) -> None:
        updated = fitz.open(stream=self.edit(self.pdf, action="delete_image"), filetype="pdf")
        images = [x for x in range(1, updated.xref_length()) if updated.xref_get_key(x, "Subtype")[1] == "/Image"]
        self.assertEqual(len(images), 1)

    def test_replace_keeps_stacking_order(self) -> None:
        updated = self.edit(self.pdf, [50, 50, 150, 100], data=picture(GREEN, BLUE))
        self.assertColor(updated, 60, 60, GREEN)
        self.assertColor(updated, 140, 55, BLUE)
        self.assertColor(updated, 120, 85, YELLOW)  # the second image is still on top

    def test_several_edits_and_text_on_one_page(self) -> None:
        first, second = extract_page_images(self.pdf, 0)
        updated = apply_edits_to_pdf(self.pdf, [
            {"action": "add", "page_index": 0, "text": "New text", "x": 20, "y": 20, "size": 12},
            {"action": "edit_image", "page_index": 0, "image_index": 0, "orig_bbox": first["bbox"], "bbox": [250, 20, 350, 70]},
            {"action": "delete_image", "page_index": 0, "image_index": 1, "orig_bbox": second["bbox"]},
            {"action": "add_image", "page_index": 0, "bbox": [250, 200, 350, 250], "image_bytes": picture(GREEN, BLUE)},
        ])
        self.assertPicture(updated, (250, 20, 350, 70))
        self.assertPicture(updated, (250, 200, 350, 250), GREEN, BLUE)
        self.assertColor(updated, 150, 120, GRAY)
        self.assertIn("New text", fitz.open(stream=updated, filetype="pdf")[0].get_text())

    def test_bad_requests_are_refused(self) -> None:
        box = extract_page_images(self.pdf, 0)[0]["bbox"]
        good = {"action": "edit_image", "page_index": 0, "image_index": 0, "orig_bbox": box, "bbox": [10, 10, 60, 60]}
        for change in (
            {"image_index": 9}, {"image_index": None}, {"orig_bbox": [0, 0, 5, 5]}, {"bbox": None},
            {"bbox": [10, 10, 10, 10]}, {"bbox": [0, 0, float("nan"), 5]}, {"image_bytes": b"not a picture"},
            {"action": "add_image"},
        ):
            with self.subTest(change), self.assertRaises(EditError):
                apply_edits_to_pdf(self.pdf, [{**good, **change}])


class TestUnusualPages(ImageTestCase):
    def test_rotated_pages(self) -> None:
        for rotation in (90, 180, 270):
            with self.subTest(rotation):
                doc, page = new_page(rotation)
                pdf = apply_edits_to_pdf(doc.tobytes(), [
                    {"action": "add_image", "page_index": 0, "bbox": [40, 60, 140, 110], "image_bytes": picture()},
                ])
                self.assertPicture(pdf, (40, 60, 140, 110))
                self.assertEqual([round(v) for v in extract_page_images(pdf, 0)[0]["bbox"]], [40, 60, 140, 110])
                self.assertPicture(self.edit(pdf, [100, 150, 250, 200]), (100, 150, 250, 200))

    def test_cropped_and_rotated_page(self) -> None:
        for rotation in (0, 90):
            doc, page = new_page()
            page.insert_image(fitz.Rect(100, 100, 200, 150), stream=picture())
            page.set_cropbox(fitz.Rect(50, 60, 350, 280))
            page.set_rotation(rotation)
            pdf = doc.tobytes()
            x0, y0, x1, y1 = extract_page_images(pdf, 0)[0]["bbox"]
            self.assertColor(pdf, x0 + 3, y0 + 3, BLUE if rotation == 0 else RED)
            self.assertColor(pdf, x0 - 3, y0 - 3, WHITE)
            self.assertColor(pdf, x1 + 3, y1 + 3, WHITE)
            moved = self.edit(pdf, [x0 + 20, y0 + 30, x1 + 20, y1 + 30])
            self.assertColor(moved, x0 + 5, y0 + 5, WHITE)
            self.assertColor(moved, x1 + 15, y1 + 25, RED)

    def _page_with(self, content: bytes, xobject: bytes = None) -> bytes:
        """A page using picture /Im, drawn by the given instructions."""
        doc, page = new_page()
        xref = page.insert_image(fitz.Rect(0, 0, 10, 10), stream=picture())
        resources = f"<</XObject<</Im {xref} 0 R>>/ExtGState<</Half<</ca .5>>>>>>"
        if xobject:
            form = doc.get_new_xref()
            doc.update_object(
                form, f"<</Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</XObject<</Im {xref} 0 R>>>>>>"
            )
            doc.update_stream(form, xobject)
            resources = f"<</XObject<</Form {form} 0 R>>>>"
            other = doc.new_page(width=400, height=300)  # shares the group
            doc.xref_set_key(other.xref, "Resources", resources)
            draw(other, content)
            page = doc[0]
        doc.xref_set_key(page.xref, "Resources", resources)
        draw(page, content)
        return doc.tobytes()

    def test_cropped_image_moves_with_its_crop(self) -> None:
        # Only the left half of a 100 x 50 picture shows
        pdf = self._page_with(b"q 50 200 50 50 re W n q 100 0 0 50 50 200 cm /Im Do Q Q")
        self.assertEqual([round(v) for v in extract_page_images(pdf, 0)[0]["bbox"]], [50, 50, 100, 100])
        for box in ([250, 200, 300, 250], [55, 55, 80, 80]):  # outside and inside the crop area
            updated = self.edit(pdf, box)
            x0, y0, x1, y1 = box
            self.assertColor(updated, x0 + 4, y0 + 4, BLUE)
            self.assertColor(updated, x1 - 4, y0 + 4, BLUE)
            self.assertColor(updated, x1 - 4, y1 - 4, RED)
            self.assertColor(updated, x1 + 4, y0 + 4, WHITE)

    def test_round_crop_and_opacity_move_along(self) -> None:
        circle = b"100 225 m 100 260 50 260 50 225 c 50 190 100 190 100 225 c W n"
        updated = self.edit(self._page_with(b"q /Half gs " + circle + b" 50 0 0 50 50 200 cm /Im Do Q"), [250, 180, 300, 230])
        self.assertColor(updated, 251, 181, WHITE)  # corner cut off by the round crop
        self.assertColor(updated, 285, 215, (255, 128, 128))  # half see-through

    def test_image_in_a_group_shared_by_two_pages(self) -> None:
        pdf = self._page_with(b"q 1 0 0 1 50 150 cm /Form Do Q", b"q 100 0 0 50 0 25 cm /Im Do Q")
        self.assertEqual([round(v) for v in extract_page_images(pdf, 0)[0]["bbox"]], [50, 75, 150, 125])
        for box in ([60, 80, 120, 110], [250, 200, 350, 250]):  # inside and outside the group's area
            updated = self.edit(pdf, box)
            self.assertPicture(updated, box)
            self.assertPicture(updated, (50, 75, 150, 125), page_index=1)  # other page unchanged
        removed = self.edit(pdf, action="delete_image")
        self.assertColor(removed, 60, 85, WHITE)
        self.assertPicture(removed, (50, 75, 150, 125), page_index=1)

    def test_inline_image(self) -> None:
        pixels = bytes(BLUE + RED + RED + RED)
        content = b"q 100 0 0 50 50 200 cm BI /W 2 /H 2 /CS /RGB /BPC 8 ID " + pixels + b" EI Q"
        pdf = self._page_with(content + b" (EI Do \\) /Im) pop")
        self.assertPicture(self.edit(pdf, [200, 200, 300, 250]), (200, 200, 300, 250))
        self.assertColor(self.edit(pdf, action="delete_image"), 60, 60, WHITE)

    def test_unbalanced_page_does_not_shift_added_image(self) -> None:
        for content in (b"q 2 0 0 2 30 30 cm", b"Q Q 2 0 0 2 30 30 cm"):
            updated = apply_edits_to_pdf(self._page_with(content), [
                {"action": "add_image", "page_index": 0, "bbox": [40, 60, 140, 110], "image_bytes": picture()},
            ])
            self.assertPicture(updated, (40, 60, 140, 110))

    def test_phone_photos_are_turned_upright(self) -> None:
        plain = picture(kind="jpeg", size=(80, 40))
        # EXIF orientation -> which corner of the shown photo holds the stored top-left corner
        corners = {1: "TL", 2: "TR", 3: "BR", 4: "BL", 5: "TL", 6: "TR", 7: "BR", 8: "BL"}
        for order, mark in ((">", b"MM"), ("<", b"II")):
            for orientation, corner in corners.items():
                tiff = mark + struct.pack(order + "HI", 42, 8) + struct.pack(order + "H", 1)
                tiff += struct.pack(order + "HHIHH", 0x0112, 3, 1, orientation, 0) + bytes(4)
                body = b"Exif\0\0" + tiff
                photo = plain[:2] + b"\xff\xe1" + struct.pack(">H", len(body) + 2) + body + plain[2:]
                pdf = apply_edits_to_pdf(create_sample_pdf(), [
                    {"action": "add_image", "page_index": 1, "bbox": [100, 300, 200, 400], "image_bytes": photo},
                ])
                spots = {"TL": (115, 315), "TR": (185, 315), "BL": (115, 385), "BR": (185, 385)}
                with self.subTest(orientation=orientation):
                    for name, (x, y) in spots.items():
                        self.assertColor(pdf, x, y, BLUE if name == corner else RED, page_index=1)


class TestImageRequests(ImageTestCase):
    def test_add_move_undo_through_the_server(self) -> None:
        doc_id = app_main.load_sample_pdf()["doc_id"]
        self.assertEqual(app_main.page_spans(doc_id, 1)["images"], [])
        app_main.apply_edits(doc_id, app_main.ApplyEditsRequest(edits=[{
            "action": "add_image", "page_index": 1, "bbox": [100, 300, 200, 350],
            "image_data": base64.b64encode(picture()).decode(),
        }]))
        image = app_main.page_spans(doc_id, 1)["images"][0]
        app_main.apply_edits(doc_id, app_main.ApplyEditsRequest(edits=[{
            "action": "edit_image", "page_index": 1, "image_index": image["index"],
            "orig_bbox": image["bbox"], "bbox": [300, 300, 400, 350],
        }]))
        self.assertPicture(app_main.download_pdf(doc_id).body, (300, 300, 400, 350), page_index=1)
        app_main.undo_edits(doc_id)
        self.assertPicture(app_main.download_pdf(doc_id).body, (100, 300, 200, 350), page_index=1)

    def test_bad_picture_gives_clear_error(self) -> None:
        doc_id = app_main.load_sample_pdf()["doc_id"]
        for data in ("%%%", base64.b64encode(b"hello").decode()):
            with self.assertRaises(HTTPException) as ctx:
                app_main.apply_edits(doc_id, app_main.ApplyEditsRequest(edits=[
                    {"action": "add_image", "page_index": 0, "bbox": [0, 0, 50, 50], "image_data": data},
                ]))
            self.assertEqual(ctx.exception.status_code, 422)
            self.assertIn("could not be read", ctx.exception.detail)


if __name__ == "__main__":
    unittest.main()
