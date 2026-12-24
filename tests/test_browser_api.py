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


class TestBrowserApi(unittest.TestCase):
    def setUp(self) -> None:
        self.info, _, self.sample = call("sample")

    def test_sample_and_page_image(self) -> None:
        self.assertEqual(self.info["page_count"], 2)
        self.assertIn("ACME STUDIO", texts())
        _, error, png = call("page_image", page=1, zoom=0.35)
        self.assertIsNone(error)
        self.assertTrue(png.startswith(b"\x89PNG"))

    def test_replace_then_load_earlier_version(self) -> None:
        result, _, changed = call("replace", query="acme", replacement="OMEGA")
        self.assertEqual(result["replaced_count"], 1)
        self.assertIn("OMEGA STUDIO", texts())
        self.assertNotEqual(changed, self.sample)
        call("load", self.sample)  # what undo does
        self.assertIn("ACME STUDIO", texts())

    def test_replace_without_matches_makes_no_new_version(self) -> None:
        result, _, file = call("replace", query="not in there", replacement="x")
        self.assertEqual(result["replaced_count"], 0)
        self.assertIsNone(file)

    def test_apply_text_and_picture(self) -> None:
        pix = fitz.Pixmap(fitz.csRGB, fitz.IRect(0, 0, 8, 8), False)
        pix.clear_with(90)
        picture = base64.b64encode(pix.tobytes("png")).decode()
        _, error, file = call("apply", edits=[
            {"action": "add", "page_index": 0, "text": "नमस्ते ₹500", "x": 60, "y": 600, "size": 14},
            {"action": "add_image", "page_index": 0, "bbox": [60, 640, 160, 740], "image_data": picture},
        ])
        self.assertIsNone(error)
        self.assertTrue(file.startswith(b"%PDF"))
        contents = call("page_contents", page=0)[0]
        self.assertIn("₹", " ".join(span["text"] for span in contents["spans"]))
        self.assertEqual(len(contents["images"]), 1)

    def test_failed_edit_changes_nothing(self) -> None:
        for edit in (
            {"action": "add", "page_index": 0, "text": "a\n" * 80, "x": 60, "y": 600, "size": 14},
            {"action": "add_image", "page_index": 0, "bbox": [0, 0, 50, 50], "image_data": "not base64!"},
        ):
            before = texts()
            _, error, file = call("apply", edits=[edit])
            self.assertTrue(error["message"])
            self.assertIsNone(file)
            self.assertEqual(texts(), before)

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

    def test_find(self) -> None:
        self.assertEqual(call("find", query="acme")[0]["total_matches"], 1)
        self.assertEqual(call("find", query="acme", case_sensitive=True)[0]["total_matches"], 0)


if __name__ == "__main__":
    unittest.main()
