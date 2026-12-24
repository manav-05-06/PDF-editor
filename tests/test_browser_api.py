"""Tests for the operations the page runs in the browser. They need no browser themselves."""

import base64
import json
import unittest

import fitz

import browser_api


def call(op, data=b"", **args):
    reply, file = browser_api.run(op, json.dumps(args), data)
    reply = json.loads(reply)
    return reply.get("result"), reply.get("error"), file


def texts(page=0):
    return [span["text"] for span in call("page_contents", page=page)[0]["spans"]]


def picture():
    pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 8, 8), False)
    pix.clear_with(90)
    return base64.b64encode(pix.tobytes("png")).decode()


class TestBrowserApi(unittest.TestCase):
    def setUp(self) -> None:
        self.info, _, self.sample = call("sample")

    def test_sample_and_page_image(self) -> None:
        self.assertEqual(self.info["page_count"], 2)
        self.assertIn("ACME STUDIO", texts())
        _, error, png = call("page_image", page=1, zoom=0.35)
        self.assertIsNone(error)
        self.assertTrue(png.startswith(b"\x89PNG"))

    def test_page_image_shows_edits_exactly_as_the_download_does(self) -> None:
        span = call("page_contents", page=0)[0]["spans"][0]
        image = {"action": "add_image", "page_index": 0, "bbox": [60, 640, 160, 740], "image_data": picture()}
        edits = [
            {"action": "edit", "page_index": 0, "text": "OMEGA", "orig_bbox": span["bbox"],
             "origin": span["origin"], "size": span["size"], "color": "#ffffff", "dx": 20, "rotate": span["rotate"]},
            {"action": "add", "page_index": 0, "text": "नमस्ते ₹500", "x": 60, "y": 600, "size": 14},
            image,
        ]
        plain = call("page_image", page=0, zoom=1)[2]
        preview = call("page_image", page=0, zoom=1, edits=edits)[2]
        _, error, file = call("export", edits=edits)
        self.assertIsNone(error)
        self.assertNotEqual(preview, plain)
        self.assertEqual(call("page_image", page=0, zoom=1)[2], plain)  # the open PDF did not change

        call("load", file)
        self.assertEqual(call("page_image", page=0, zoom=1)[2], preview)
        contents = call("page_contents", page=0)[0]
        self.assertIn("₹", " ".join(texts()))
        self.assertIn("OMEGA", texts())
        self.assertEqual(len(contents["images"]), 1)

    def test_export_without_edits_is_the_original_file(self) -> None:
        self.assertEqual(call("export", edits=[])[2], self.sample)

    def test_impossible_edits_are_explained(self) -> None:
        for edit in (
            {"action": "add", "page_index": 0, "text": "a\n" * 80, "x": 60, "y": 600, "size": 14},
            {"action": "add_image", "page_index": 0, "bbox": [0, 0, 50, 50], "image_data": "not base64!"},
        ):
            for op, args in (("export", {}), ("page_image", {"page": 0, "zoom": 1})):
                _, error, file = call(op, edits=[edit], **args)
                self.assertTrue(error["message"])
                self.assertIsNone(file)

    def test_bad_files_are_refused_and_leave_the_open_document(self) -> None:
        for data in (b"hello", b"%PDF-1.7 garbage"):
            _, error, file = call("open", data)
            self.assertTrue(error["message"])
            self.assertIsNone(file)
        self.assertIn("ACME STUDIO", texts())

    def test_password(self) -> None:
        doc = fitz.open(stream=self.sample, filetype="pdf")
        locked = doc.tobytes(encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="secret", owner_pw="owner")
        doc.close()
        for password in ("", "wrong"):
            self.assertEqual(call("open", locked, password=password)[1]["code"], "password_required")
        info, error, unlocked = call("open", locked, password="secret")
        self.assertIsNone(error)
        self.assertEqual(info["page_count"], 2)
        self.assertFalse(fitz.open(stream=unlocked, filetype="pdf").needs_pass)

    def test_all_spans_match_each_page(self) -> None:
        pages = call("all_spans")[0]
        self.assertEqual([p["spans"] for p in pages],
                         [call("page_contents", page=i)[0]["spans"] for i in range(2)])


if __name__ == "__main__":
    unittest.main()
