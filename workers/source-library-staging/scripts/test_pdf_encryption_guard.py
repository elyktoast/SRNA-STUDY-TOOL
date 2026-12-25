#!/usr/bin/env python3
"""A password-protected PDF must fail with a named reason, not silently yield nothing.

PyMuPDF opens an encrypted PDF without raising, but reports zero pages until it is
authenticated. Before this guard existed, such a file travelled all the way down the
pipeline and surfaced only as a bare ValueError("No searchable passages") with the
exception text stripped, which is indistinguishable from a book that genuinely has
no text. Run: python3 test_pdf_encryption_guard.py
"""
import json
import re
import sys
import tempfile
from pathlib import Path

import pymupdf

from extract_textbook import EncryptedPdfError, extract
from process_r2_backlog import safe_error_details
from extract_textbook import NoSearchablePassagesError
from import_extraction import validate as import_validate

OWNER = "c003287a-10ce-4cc9-926e-ef7c3a162a26"


def _raise_marker():
    raise ValueError("do not leak this")


def build(path, **save_kwargs):
    doc = pymupdf.open()
    for i in range(3):
        page = doc.new_page()
        page.insert_text((72, 100), f"Page {i + 1}. " + "Clinical text for extraction. " * 6,
                         fontsize=11)
    doc.save(str(path), **save_kwargs)
    doc.close()
    return path


def main():
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)

        # A plain PDF still extracts, and reports no encryption scheme.
        plain = build(root / "plain.pdf")
        result = extract(plain, root / "out_plain", OWNER, OWNER + "/plain.pdf")
        if result["passage_count"] < 1:
            failures.append("a plain PDF produced no passages")
        if result["encryption_scheme"] is not None:
            failures.append("a plain PDF reported an encryption scheme")

        # Owner password only: opens with the empty user password, so it must still
        # extract. Rejecting these would lock out most commercially purchased books.
        owner_only = build(root / "owneronly.pdf", encryption=pymupdf.PDF_ENCRYPT_AES_256,
                           owner_pw="owner-secret", permissions=pymupdf.PDF_PERM_PRINT)
        result = extract(owner_only, root / "out_owner", OWNER, OWNER + "/owneronly.pdf")
        if result["passage_count"] < 1:
            failures.append("an owner-password-only PDF produced no passages")
        if not isinstance(result["encryption_scheme"], str):
            failures.append("an owner-password-only PDF did not record its encryption scheme")

        # User password set: genuinely unreadable, and must say so.
        locked = build(root / "locked.pdf", encryption=pymupdf.PDF_ENCRYPT_AES_256,
                       owner_pw="owner-secret", user_pw="user-secret",
                       permissions=pymupdf.PDF_PERM_PRINT)
        try:
            extract(locked, root / "out_locked", OWNER, OWNER + "/locked.pdf")
            failures.append("a password-protected PDF extracted without raising")
        except EncryptedPdfError as exc:
            if exc.diagnostics.get("encrypted") is not True:
                failures.append("EncryptedPdfError did not report encrypted=True")
            if exc.diagnostics.get("authenticated") is not False:
                failures.append("EncryptedPdfError did not report authenticated=False")

    # A textbook whose bookmarks are not in page order must still index. Coté and
    # Lerman was rejected outright for this, which cost the whole book.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        doc = pymupdf.open()
        for i in range(12):
            page = doc.new_page()
            page.insert_text((72, 100), f"Page {i + 1}. " + "Clinical text. " * 8, fontsize=11)
        doc.set_toc([[1, "Front matter", 1], [1, "Chapter 1", 3], [1, "Chapter 2", 6],
                     [1, "Volume 2 Chapter 1", 2], [1, "Volume 2 Chapter 2", 8],
                     [1, "Appendix", 4], [1, "Index", 11]])
        doc.save(str(root / "toc.pdf"))
        doc.close()
        result = extract(root / "toc.pdf", root / "out_toc", OWNER, OWNER + "/toc.pdf")
        if result["sections_dropped_out_of_order"] != 2:
            failures.append("wrong number of out-of-order bookmarks dropped: "
                            + str(result["sections_dropped_out_of_order"]))
        if result["section_count"] != 5:
            failures.append("wrong number of sections kept: " + str(result["section_count"]))
        if result["passage_count"] < 1:
            failures.append("a book with out-of-order bookmarks produced no passages")
        try:
            import_validate(root / "out_toc")
        except ValueError as exc:
            failures.append("validate() still rejects ordered-after-drop sections: "
                            + type(exc).__name__)

    # The zero-passage raise lives in validate(), not in process_r2_textbook.
    # A PDF with pages but no extractable text must reach the operator with counts.
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        (folder / "passages.jsonl").write_text("", encoding="utf-8")
        (folder / "manifest.json").write_text(json.dumps({
            "schema_version": 1, "status": "extracted_not_indexed", "citation_verified": False,
            "filename": "book.pdf", "owner_uid": OWNER, "r2_key": OWNER + "/book.pdf",
            "sha256": "0" * 64, "size_bytes": 1024, "pdf_page_count": 1200,
            "passage_count": 0, "requires_ocr_review": True, "ocr_attempted": True,
            "ocr_pages": [1, 2, 3], "ocr_failed_pages": [1, 2, 3], "low_text_pages": [1, 2, 3],
            "image_pages": [1, 2, 3], "encryption_scheme": None,
            "ocr_error_types": ["RuntimeError"],
        }), encoding="utf-8")
        try:
            import_validate(folder)
            failures.append("an empty extraction validated without raising")
        except NoSearchablePassagesError as exc:
            if exc.diagnostics.get("pdf_pages") != 1200:
                failures.append("validate() did not report the page count")
            if exc.diagnostics.get("ocr_failed_pages_count") != 3:
                failures.append("validate() did not report failed OCR pages")
        except ValueError as exc:
            failures.append("validate() raised a bare ValueError: " + type(exc).__name__)

    # Diagnostics must reach the operator, carrying no file text and no SQL.
    details = safe_error_details(NoSearchablePassagesError("x", {
        "pdf_pages": 0, "passages": 0, "encrypted": True, "ocr_attempted": True,
        "ocr_error_types": ["RuntimeError", "not a valid name!"],
        "page_text": "TEXT FROM THE BOOK", "sql": "; DROP TABLE passages",
    }))
    blob = repr(details)
    if "TEXT FROM THE BOOK" in blob or "DROP TABLE" in blob:
        failures.append("safe_error_details leaked unwhitelisted diagnostic content")
    if details.get("diagnostics", {}).get("pdf_pages") != 0:
        failures.append("safe_error_details dropped the page count")
    if details.get("diagnostics", {}).get("ocr_error_types") != ["RuntimeError"]:
        failures.append("safe_error_details did not sanitize ocr_error_types")
    if not re.fullmatch(r"[A-Za-z_][A-Za-z_0-9]*", details["error_type"]):
        failures.append("error_type is not a bare class name")

    # Many guards in the chain raise a bare ValueError, so the operator needs the
    # raise site to tell them apart. It must be a file name and line only, and the
    # exception message must still never appear.
    try:
        _raise_marker()
    except ValueError as exc:
        located = safe_error_details(exc)
    if "do not leak this" in repr(located):
        failures.append("safe_error_details leaked the exception message")
    site = located.get("raised_at")
    if not isinstance(site, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}\.py:[0-9]{1,6}", site):
        failures.append("safe_error_details did not record a usable raise site")

    for line in failures:
        print("FAIL:", line)
    print("pdf encryption guard:", "FAILED" if failures else "ok")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
