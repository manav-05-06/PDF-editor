"""Automated tests for the PDF text extraction and editing engine."""

import asyncio
import io
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

import fitz
from fastapi import HTTPException, UploadFile

import main as app_main
from pdf_engine import (
    EditError,
    apply_edits_to_pdf,
    detect_font_style,
    create_sample_pdf,
    extract_page_spans,
    find_text_in_pdf,
    get_pdf_info,
    match_system_font,
    render_page_png,
    replace_text_in_pdf,
)

_real_sessions_dir = app_main.SESSIONS_DIR


def setUpModule() -> None:
    # Never touch the documents of the real app
    app_main.SESSIONS_DIR = Path(tempfile.mkdtemp(prefix="pdf-editor-tests-"))


def tearDownModule() -> None:
    shutil.rmtree(app_main.SESSIONS_DIR, ignore_errors=True)
    app_main.SESSIONS_DIR = _real_sessions_dir


class TestPdfEngine(unittest.TestCase):
    def setUp(self) -> None:
        self.sample_pdf = create_sample_pdf()

    def test_pdf_info_and_render(self) -> None:
        info = get_pdf_info(self.sample_pdf)
        self.assertEqual(info["page_count"], 2)
        self.assertEqual(len(info["pages"]), 2)

        png = render_page_png(self.sample_pdf, 0, zoom=1.5)
        self.assertTrue(png.startswith(b"\x89PNG"))

    def test_extract_edit_delete_and_add_text(self) -> None:
        page0 = extract_page_spans(self.sample_pdf, 0)
        texts = [s["text"] for s in page0["spans"]]
        self.assertIn("ACME STUDIO", texts)
        self.assertIn("$7,000", texts)

        target = next(s for s in page0["spans"] if s["text"] == "$7,000")
        to_delete = next(s for s in page0["spans"] if "QT-2026-042" in s["text"])

        edits = [
            {
                "action": "edit",
                "page_index": 0,
                "text": "$8,500",
                "orig_bbox": target["bbox"],
                "origin": target["origin"],
                "size": target["size"],
                "color": "#112233",
                "family": "sans",
                "bold": True,
                "italic": False,
                "bg_color": "#ffffff",
            },
            {
                "action": "delete",
                "page_index": 0,
                "orig_bbox": to_delete["bbox"],
                "bg_color": "#ffffff",
            },
            {
                "action": "add",
                "page_index": 0,
                "text": "Approved by Client",
                "x": 60.0,
                "y": 540.0,
                "size": 12.0,
                "color": "#059669",
                "family": "sans",
                "bold": True,
                "italic": False,
            },
        ]

        updated_pdf = apply_edits_to_pdf(self.sample_pdf, edits)
        updated_page0 = extract_page_spans(updated_pdf, 0)
        updated_texts = [s["text"] for s in updated_page0["spans"]]

        self.assertNotIn("$7,000", updated_texts)
        self.assertNotIn("QT-2026-042", updated_texts)
        self.assertIn("$8,500", updated_texts)
        self.assertIn("Approved by Client", updated_texts)

    def test_preserve_exact_format_when_only_text_changes(self) -> None:
        page0 = extract_page_spans(self.sample_pdf, 0)
        header = next(s for s in page0["spans"] if s["text"] == "ACME STUDIO")

        updated_pdf = apply_edits_to_pdf(
            self.sample_pdf,
            [
                {
                    "action": "edit",
                    "page_index": 0,
                    "text": "BETA STUDIO",
                    "orig_bbox": header["bbox"],
                    "origin": header["origin"],
                    "size": header["size"],
                    "color": header["color"],
                    "family": header["family"],
                    "bold": header["bold"],
                    "italic": header["italic"],
                    "bg_color": None,
                }
            ],
        )

        updated_page0 = extract_page_spans(updated_pdf, 0)
        edited = next(s for s in updated_page0["spans"] if s["text"] == "BETA STUDIO")
        self.assertEqual(edited["size"], header["size"])
        self.assertEqual(edited["color"], header["color"])
        self.assertEqual(edited["family"], header["family"])
        self.assertEqual(edited["bold"], header["bold"])
        self.assertEqual(edited["italic"], header["italic"])
        self.assertEqual(edited["origin"], header["origin"])

    def test_all_font_variants(self) -> None:
        edits = []
        y = 100.0
        for family in ("sans", "serif", "mono"):
            for bold in (False, True):
                for italic in (False, True):
                    edits.append({
                        "action": "add",
                        "page_index": 1,
                        "text": f"{family}-{bold}-{italic}",
                        "x": 50.0,
                        "y": y,
                        "size": 10.0,
                        "color": "#000000",
                        "family": family,
                        "bold": bold,
                        "italic": italic,
                    })
                    y += 16.0

        updated = apply_edits_to_pdf(self.sample_pdf, edits)
        page1 = extract_page_spans(updated, 1)
        texts = [s["text"] for s in page1["spans"]]
        for family in ("sans", "serif", "mono"):
            for bold in (False, True):
                for italic in (False, True):
                    self.assertIn(f"{family}-{bold}-{italic}", texts)

    def test_wrap_and_move_text(self) -> None:
        page0 = extract_page_spans(self.sample_pdf, 0)
        summary = next(s for s in page0["spans"] if "outlines the deliverables" in s["text"])

        long_text = (
            "This updated summary automatically wraps across multiple lines inside "
            "the specified bounding box width without overflowing the page."
        )
        updated_pdf = apply_edits_to_pdf(
            self.sample_pdf,
            [
                {
                    "action": "edit",
                    "page_index": 0,
                    "text": long_text,
                    "orig_bbox": summary["bbox"],
                    "origin": summary["origin"],
                    "dx": 10.0,
                    "dy": 5.0,
                    "size": summary["size"],
                    "color": summary["color"],
                    "family": summary["family"],
                    "bold": summary["bold"],
                    "italic": summary["italic"],
                    "wrap": True,
                    "box_width": 220.0,
                    "bg_color": None,
                }
            ],
        )

        updated_page0 = extract_page_spans(updated_pdf, 0)
        lines = [s for s in updated_page0["spans"] if "wraps" in s["text"] or "bounding box" in s["text"]]
        self.assertGreaterEqual(len(lines), 1)

    def test_find_and_replace_across_pages(self) -> None:
        found = find_text_in_pdf(self.sample_pdf, "Proposal", case_sensitive=True)
        self.assertGreaterEqual(found["total_matches"], 3)

        updated_pdf, count = replace_text_in_pdf(
            self.sample_pdf, "Proposal", "Contract", case_sensitive=True
        )
        self.assertEqual(count, found["total_matches"])
        after_find = find_text_in_pdf(updated_pdf, "Proposal", case_sensitive=True)
        self.assertEqual(after_find["total_matches"], 0)
        contract_find = find_text_in_pdf(updated_pdf, "Contract", case_sensitive=True)
        self.assertEqual(contract_find["total_matches"], count)

    @unittest.skipUnless(os.path.isdir("/System/Library/Fonts"), "needs macOS system fonts")
    def test_system_font_matching(self) -> None:
        matched = match_system_font("ABCDEF+Arial-BoldMT", bold=True, italic=False)
        self.assertIsNotNone(matched)
        self.assertTrue(matched[1].lower().endswith(".ttf"))

    def test_disk_session_persistence_and_undo(self) -> None:
        created = app_main.load_sample_pdf()
        doc_id = created["doc_id"]
        try:
            rep = app_main.replace_text(
                doc_id,
                app_main.ReplaceRequest(query="ACME", replacement="OMEGA", case_sensitive=True),
            )
            self.assertEqual(rep["replaced_count"], 1)
            self.assertTrue(rep["can_undo"])

            undone = app_main.undo_edits(doc_id)
            self.assertFalse(undone["can_undo"])
        finally:
            sdir = app_main._session_dir(doc_id)
            if sdir.exists():
                shutil.rmtree(sdir)

    # ---------- rotated pages ----------

    def _rotated_pdf(self, rotation: int) -> bytes:
        doc = fitz.open()
        page = doc.new_page(width=595, height=842)
        page.set_rotation(rotation)
        # write text that reads upright on screen
        pt = fitz.Point(60, 80) * page.derotation_matrix
        page.insert_text(pt, "Rotated invoice total", fontsize=14, rotate=rotation)
        return doc.tobytes()

    def test_rotated_page_spans_are_in_display_coordinates(self) -> None:
        for rotation in (90, 180, 270):
            pdf = self._rotated_pdf(rotation)
            data = extract_page_spans(pdf, 0)
            span = data["spans"][0]
            x0, y0, x1, y1 = span["bbox"]
            # the text was placed at display (60, 80): box must be there and inside the page
            self.assertAlmostEqual(x0, 60, delta=1, msg=f"rotation {rotation}")
            self.assertTrue(y0 < 80 < y1 + 1, f"rotation {rotation}: {span['bbox']}")
            self.assertGreater(x1 - x0, y1 - y0)  # reads horizontally on screen
            self.assertLessEqual(x1, data["width"])

    def test_edit_and_add_on_rotated_page(self) -> None:
        for rotation in (90, 180, 270):
            pdf = self._rotated_pdf(rotation)
            span = extract_page_spans(pdf, 0)["spans"][0]
            edited = apply_edits_to_pdf(pdf, [
                {**span, "action": "edit", "page_index": 0, "text": "Rotated invoice paid",
                 "orig_bbox": span["bbox"]},
                {"action": "add", "page_index": 0, "text": "New note", "x": 60, "y": 200, "size": 12},
            ])
            spans = extract_page_spans(edited, 0)["spans"]
            texts = {s["text"]: s for s in spans}
            self.assertIn("Rotated invoice paid", texts, f"rotation {rotation}")
            self.assertNotIn("Rotated invoice total", texts)
            new_span = texts["Rotated invoice paid"]
            self.assertAlmostEqual(new_span["bbox"][0], span["bbox"][0], delta=1)
            self.assertAlmostEqual(new_span["origin"][1], span["origin"][1], delta=1)
            note = texts["New note"]
            self.assertAlmostEqual(note["bbox"][0], 60, delta=1)
            self.assertAlmostEqual(note["bbox"][1], 200, delta=3)
            self.assertGreater(note["bbox"][2] - note["bbox"][0], note["bbox"][3] - note["bbox"][1])

    # ---------- Unicode: rupee sign and Hindi ----------

    def test_rupee_and_hindi_text(self) -> None:
        updated = apply_edits_to_pdf(self.sample_pdf, [
            {"action": "add", "page_index": 0, "text": "Total ₹7,000", "x": 50, "y": 600, "size": 12},
            {"action": "add", "page_index": 0, "text": "नमस्ते", "x": 50, "y": 640, "size": 14},
        ])
        page_text = fitz.open(stream=updated, filetype="pdf")[0].get_text()
        self.assertIn("₹7,000", page_text)
        fonts = {s["original_font"] for s in extract_page_spans(updated, 0)["spans"]}
        self.assertTrue(any("Devanagari" in f for f in fonts), fonts)

    def test_edit_existing_text_to_rupee_keeps_position(self) -> None:
        span = next(s for s in extract_page_spans(self.sample_pdf, 0)["spans"] if s["text"] == "$7,000")
        updated = apply_edits_to_pdf(self.sample_pdf, [
            {**span, "action": "edit", "page_index": 0, "text": "₹7,000", "orig_bbox": span["bbox"]},
        ])
        # ₹ comes from a fallback font, so it is its own span on the same line
        line = [s for s in extract_page_spans(updated, 0)["spans"]
                if abs(s["origin"][1] - span["origin"][1]) < 1.5 and s["bbox"][0] >= span["bbox"][0] - 2]
        self.assertEqual("".join(s["text"] for s in line), "₹7,000")
        self.assertAlmostEqual(line[0]["bbox"][0], span["bbox"][0], delta=0.5)

    # ---------- characters outside Latin-1 ----------

    def _texts_near(self, pdf: bytes, page_index: int, y: float) -> str:
        spans = extract_page_spans(pdf, page_index)["spans"]
        return "".join(s["text"] for s in spans if abs(s["origin"][1] - y) < 2)

    def test_euro_quotes_and_dashes_survive(self) -> None:
        for text in ("Price €500", "2020–2024", "“quoted” — it’s", "café"):
            for wrap in (False, True):
                updated = apply_edits_to_pdf(self.sample_pdf, [
                    {"action": "add", "page_index": 1, "text": text, "x": 50, "y": 300, "size": 12, "wrap": wrap},
                ])
                self.assertIn(text, fitz.open(stream=updated, filetype="pdf")[1].get_text())

    def test_curly_quote_edit_keeps_position_and_size(self) -> None:
        span = next(s for s in extract_page_spans(self.sample_pdf, 1)["spans"] if s["text"].startswith("Payment"))
        updated = apply_edits_to_pdf(self.sample_pdf, [
            {**span, "action": "edit", "page_index": 1, "text": "It’s due – today", "orig_bbox": span["bbox"]},
        ])
        new = next(s for s in extract_page_spans(updated, 1)["spans"] if "due" in s["text"])
        self.assertEqual(new["text"], "It’s due – today")
        self.assertAlmostEqual(new["origin"][0], span["origin"][0], delta=0.5)
        self.assertAlmostEqual(new["origin"][1], span["origin"][1], delta=0.5)
        self.assertAlmostEqual(new["size"], span["size"], delta=0.1)

    @unittest.skipUnless(os.path.isdir("/System/Library/Fonts"), "needs macOS system fonts")
    def test_curly_quote_edit_keeps_a_matched_system_font(self) -> None:
        updated = apply_edits_to_pdf(self.sample_pdf, [
            {"action": "add", "page_index": 1, "text": "It’s €5", "x": 50, "y": 300, "size": 12,
             "original_font": "ABCDEF+Georgia"},
        ])
        new = next(s for s in extract_page_spans(updated, 1)["spans"] if "€5" in s["text"])
        self.assertEqual(new["text"], "It’s €5")
        self.assertIn("Georgia", new["original_font"])

    # ---------- text that does not fit ----------

    def test_text_that_does_not_fit_is_refused_not_lost(self) -> None:
        footer = next(s for s in extract_page_spans(self.sample_pdf, 0)["spans"] if s["text"].startswith("Page 1 of 2"))
        edit = {**footer, "action": "edit", "page_index": 0, "orig_bbox": footer["bbox"], "box_width": 120.0}
        cases = {
            "wrapped": {"wrap": True, "text": "A long footer that needs many lines. " * 5},
            "wrapped, HTML engine": {"wrap": True, "text": "A long footer – that needs many lines. " * 5},
            "typed line breaks": {"wrap": False, "text": "line\n" * 10 + "end"},
            "typed line breaks, HTML engine": {"wrap": False, "text": "li–ne\n" * 10 + "end"},
        }
        for name, change in cases.items():
            with self.subTest(name), self.assertRaises(EditError) as ctx:
                apply_edits_to_pdf(self.sample_pdf, [{**edit, **change}])
            self.assertIn("page 1", str(ctx.exception))

    def test_wrapped_text_is_spaced_like_other_text(self) -> None:
        text = "One two three four five six seven eight nine ten\nAn-unbreakably-long-word-that-is-wider-than-the-box"
        edit = {"action": "add", "page_index": 1, "text": text, "x": 50, "y": 300, "size": 10}
        origins = {}
        for wrap in (False, True):
            changed = apply_edits_to_pdf(self.sample_pdf, [{**edit, "wrap": wrap, "box_width": 100}])
            spans = [s for s in extract_page_spans(changed, 1)["spans"] if 300 <= s["origin"][1] <= 420]
            origins[wrap] = [s["origin"][1] for s in spans]
            if wrap:
                self.assertTrue(all(s["bbox"][2] <= 151 for s in spans), spans)
                self.assertEqual("".join(s["text"] for s in spans).replace(" ", ""), "".join(text.split()))
        self.assertGreater(len(origins[True]), len(origins[False]))
        self.assertAlmostEqual(origins[True][0], origins[False][0], places=2)
        for above, below in zip(origins[True], origins[True][1:]):
            self.assertAlmostEqual(below - above, 12, places=2)

    def test_wrapped_text_can_use_the_bottom_margin(self) -> None:
        updated = apply_edits_to_pdf(self.sample_pdf, [
            {"action": "add", "page_index": 0, "text": "Last line", "x": 50, "y": 822, "size": 9, "wrap": True},
        ])
        self.assertIn("Last line", fitz.open(stream=updated, filetype="pdf")[0].get_text())

    def test_refused_edit_leaves_the_document_unchanged(self) -> None:
        doc_id = app_main.load_sample_pdf()["doc_id"]
        before = (app_main._session_dir(doc_id) / "current.pdf").read_bytes()
        with self.assertRaises(HTTPException) as ctx:
            app_main.apply_edits(doc_id, app_main.ApplyEditsRequest(edits=[
                {"action": "add", "page_index": 0, "text": "fine", "x": 50, "y": 600},
                {"action": "add", "page_index": 0, "text": "too long " * 200, "x": 50, "y": 800, "wrap": True},
            ]))
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertEqual((app_main._session_dir(doc_id) / "current.pdf").read_bytes(), before)
        self.assertFalse(app_main.document_info(doc_id)["can_undo"])

    # ---------- uploads ----------

    def _upload(self, data: bytes, **kwargs) -> dict:
        return asyncio.run(app_main.upload_pdf(UploadFile(file=io.BytesIO(data), filename="a.pdf"), **kwargs))

    def _session_count(self) -> int:
        return len(list(app_main.SESSIONS_DIR.iterdir()))

    def test_damaged_upload_gives_clear_error_and_no_folder(self) -> None:
        before = self._session_count()
        with self.assertRaises(HTTPException) as ctx:
            self._upload(b"%PDF" + b"junk" * 50)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("could not be opened", ctx.exception.detail)
        self.assertEqual(self._session_count(), before)

    def test_password_protected_upload(self) -> None:
        locked = fitz.open(stream=self.sample_pdf, filetype="pdf").tobytes(
            encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="secret", owner_pw="owner"
        )
        before = self._session_count()
        for password, message in ((None, "password-protected"), ("wrong", "not correct")):
            with self.assertRaises(HTTPException) as ctx:
                self._upload(locked, password=password)
            self.assertEqual(ctx.exception.detail["code"], "password_required")
            self.assertIn(message, ctx.exception.detail["message"])
        self.assertEqual(self._session_count(), before)

        doc_id = self._upload(locked, password="secret")["doc_id"]
        self.assertIn("ACME STUDIO", [s["text"] for s in app_main.page_spans(doc_id, 0)["spans"]])
        rep = app_main.replace_text(doc_id, app_main.ReplaceRequest(query="ACME", replacement="OMEGA"))
        self.assertEqual(rep["replaced_count"], 1)

    # ---------- other fixes ----------

    def test_font_names_containing_bo_are_not_bold(self) -> None:
        for name in ("Roboto-Regular", "Bodoni", "Lobster"):
            self.assertFalse(detect_font_style(name, 0)[1], name)
        self.assertTrue(detect_font_style("Roboto-Bold", 0)[1])

    def test_replace_with_backslashes_is_literal(self) -> None:
        updated, count = replace_text_in_pdf(self.sample_pdf, "Week 1", r"C:\new\1")
        self.assertEqual(count, 1)
        self.assertEqual(find_text_in_pdf(updated, r"C:\new\1", case_sensitive=True)["total_matches"], 1)

    def test_download_with_non_ascii_filename(self) -> None:
        created = app_main._create_session("रिपोर्ट.pdf", self.sample_pdf)
        try:
            resp = app_main.download_pdf(created["doc_id"])
            disposition = resp.headers["content-disposition"]
            self.assertIn("filename*=UTF-8''", disposition)
        finally:
            shutil.rmtree(app_main._session_dir(created["doc_id"]), ignore_errors=True)

    def test_upload_size_limit(self) -> None:
        old = app_main.MAX_UPLOAD_MB
        app_main.MAX_UPLOAD_MB = 0.001  # ~1 KB
        try:
            big = UploadFile(file=io.BytesIO(b"%PDF" + b"0" * 5000), filename="big.pdf")
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(app_main.upload_pdf(big))
            self.assertEqual(ctx.exception.status_code, 413)
        finally:
            app_main.MAX_UPLOAD_MB = old

    def test_expired_sessions_are_cleaned_up(self) -> None:
        old_doc = app_main._create_session("old.pdf", self.sample_pdf)["doc_id"]
        fresh_doc = app_main._create_session("fresh.pdf", self.sample_pdf)["doc_id"]
        try:
            old_dir = app_main._session_dir(old_doc)
            past = time.time() - (app_main.SESSION_TTL_HOURS + 1) * 3600
            os.utime(old_dir, (past, past))
            app_main.cleanup_expired_sessions(force=True)
            self.assertFalse(old_dir.exists())
            self.assertTrue(app_main._session_dir(fresh_doc).exists())
        finally:
            for d in (old_doc, fresh_doc):
                shutil.rmtree(app_main._session_dir(d), ignore_errors=True)

    def test_browsers_always_check_for_a_newer_page(self) -> None:
        self.assertEqual(app_main.serve_index().headers["cache-control"], "no-cache")
        files = app_main.RevalidatedStaticFiles(directory=str(app_main.STATIC_DIR))
        scope = {"type": "http", "method": "GET", "headers": []}
        response = asyncio.run(files.get_response("app.js", scope))
        self.assertEqual(response.headers["cache-control"], "no-cache")

    def test_importing_the_app_does_not_delete_documents(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(app_main.__file__).parent
            for name in ("main.py", "pdf_engine.py", "pdf_images.py"):
                shutil.copy(root / name, tmp)
            (Path(tmp) / "static").mkdir()
            old = Path(tmp) / ".sessions" / "0123456789ab"
            old.mkdir(parents=True)
            os.utime(old, (0, 0))

            run = [sys.executable, "-c"]
            subprocess.run(run + ["import main"], cwd=tmp, check=True)
            self.assertTrue(old.exists())

            start = (
                "import asyncio, main\n"
                "async def go():\n"
                "    async with main.lifespan(main.app): pass\n"
                "asyncio.run(go())"
            )
            subprocess.run(run + [start], cwd=tmp, check=True)
            self.assertFalse(old.exists())  # a running server still cleans up


if __name__ == "__main__":
    unittest.main()
