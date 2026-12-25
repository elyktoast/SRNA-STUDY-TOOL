#!/usr/bin/env python3
"""Run local PDF extraction, validate the index, and optionally import it.

Staging only. Does not fetch R2 objects or run automatically on upload.
Requires PyMuPDF; --apply additionally requires psycopg and DATABASE_URL.
Example:
 python process_textbook.py book.pdf --owner-uid UUID --r2-key UUID/book.pdf --out ./index --dry-run
 python process_textbook.py book.pdf --owner-uid UUID --r2-key UUID/book.pdf --out ./index --apply
"""
import argparse
import hashlib
import json
import os
import re
from pathlib import Path

from extract_textbook import extract
from import_extraction import import_passages, validate
from source_extraction_quality_v2 import assess
from source_page_review_v2 import load_reviewed_pages
from source_review_roles_supabase_v2 import ProtectedReviewerRoleStore
from source_review_db_v2 import load_approved_pages
from source_review_authorization_v2 import approved_pages_for_import
from import_extraction import read_jsonl


class ReviewRequiredError(ValueError):
    """Source needs authenticated review; other backlog items may proceed."""

    def __init__(self, message, diagnostics=None):
        super().__init__(message)
        self.diagnostics = diagnostics or {}


def process(pdf, out, owner_uid, r2_key, apply=False, expected_sha256=None, ocr=False, review_images=False, reviewed_pages=(), page_review_file=None):
    manifest = extract(pdf, out, owner_uid, r2_key, ocr=ocr, review_images=review_images)
    validated = validate(out)
    if expected_sha256 is not None and validated["sha256"] != expected_sha256:
        raise ValueError("Extracted PDF digest differs from original R2 download")
    if validated["sha256"] != manifest["sha256"]:
        raise ValueError("Extraction manifest changed during validation")
    # Verify the source bytes again before any database write. A manifest alone
    # cannot establish that passages came from the current source PDF.
    with pdf.open("rb") as source:
        current_sha256 = hashlib.file_digest(source, "sha256").hexdigest()
    if current_sha256 != validated["sha256"]:
        raise ValueError("Source PDF changed after extraction; refusing import")
    if apply and reviewed_pages:
        raise ValueError("Unattested page flags cannot authorize indexing")
    if apply and page_review_file:
        raise ValueError("Local page review JSON is not authenticated; import requires trusted server-side approval")
    verified_pages = load_reviewed_pages(page_review_file, validated) if page_review_file else ()
    quality = assess(validated, reviewed_pages=verified_pages if apply else tuple(set(verified_pages) | set(reviewed_pages)))
    sections = list(read_jsonl(out / "sections.jsonl")) if (out / "sections.jsonl").exists() else []
    volume_bookmarks = [
        {"pdf_page": section["start_page"], "heading": section["heading"][:120]}
        for section in sections
        if re.search(r"\bvol(?:ume)?\.?\s*(?:1|2|i|ii)\b", section["heading"], re.I)
    ][:20]
    detail_by_page = {item["pdf_page"]: item for item in validated.get("low_text_details", [])}
    review_required_pages = [
        {"pdf_page": page,
         "reason": detail_by_page.get(page, {}).get("review_category", "ocr_or_low_text_review"),
         "ocr_failed": page in validated.get("ocr_failed_pages", []),
         "visual_blank_candidate": detail_by_page.get(page, {}).get("visual_blank_candidate", False)}
        for page in quality["unresolved_pdf_pages"]
    ]
    result = {
        "review_required_pages": review_required_pages,
        "section_count": len(sections),
        "volume_bookmark_candidates": volume_bookmarks,
        "extraction_quality": quality,
        "pdf_pages": validated["pdf_page_count"],
        "passages": validated["passage_count"],
        "requires_ocr_review": validated["requires_ocr_review"],
        "low_text_pages": validated.get("low_text_pages", []),
        "ocr_review_pages": validated.get("ocr_review_pages", []),
        "low_text_details": validated.get("low_text_details", []),
        "ocr_attempted": validated.get("ocr_attempted", False),
        "encrypted": validated.get("encrypted", False),
        "ocr_error_types": validated.get("ocr_error_types", []),
        "ocr_pages": validated.get("ocr_pages", []),
        "ocr_failed_pages": validated.get("ocr_failed_pages", []),
        "source_sha256": validated["sha256"],
        "visual_review_available_locally": bool(review_images),
        "indexed": False,
        "citation_verified": False,
    }
    if apply:
        url = os.environ.get("DATABASE_URL")
        if not url:
            raise ValueError("DATABASE_URL required for --apply")
        import psycopg
        with psycopg.connect(url, autocommit=False) as conn:
            # A workflow input is NOT reviewer authorization. Check the canonical
            # protected admin store, then read immutable, active approvals for this
            # exact owner, PDF digest and R2 key. Missing/unsafe schema fails closed.
            if ProtectedReviewerRoleStore(conn).is_active_admin(owner_uid) is not True:
                raise ValueError("Active operator-admin required for staging indexing")
            if not quality["ready_for_unqualified_indexing"]:
                proof = load_approved_pages(
                    conn, validated, authenticated_reviewer_uid=owner_uid,
                    reviewer_is_admin=True)
                reviewed = approved_pages_for_import(
                    validated, proof, authenticated_reviewer_uid=owner_uid,
                    reviewer_is_admin=True)
                quality = assess(validated, reviewed_pages=tuple(sorted(reviewed)))
                result["extraction_quality"] = quality
                result["review_required_pages"] = [
                    page for page in review_required_pages
                    if page["pdf_page"] in quality["unresolved_pdf_pages"]
                ]
            if not quality["ready_for_unqualified_indexing"]:
                raise ReviewRequiredError(
                    "Unresolved OCR or low-text pages require documented review before indexing",
                    diagnostics=result)
            # The importer checks and locks protected approvals again inside
            # the same transaction as the index write, preventing stale approval
            # evidence or concurrent revocation from authorizing publication.
            result["textbook_id"] = import_passages(
                out, validated, conn, authenticated_reviewer_uid=owner_uid,
                reviewer_is_admin=True)
        result["indexed"] = True
    return result


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("pdf", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--owner-uid", required=True)
    parser.add_argument("--r2-key", required=True)
    parser.add_argument("--ocr", action="store_true", help="Attempt Tesseract OCR on low-text pages")
    parser.add_argument("--review-images", action="store_true", help="Generate local visual-review PNGs; do not upload to GitHub")
    parser.add_argument("--reviewed-page", type=int, action="append", default=[],
                        help="PDF page manually reviewed against original; repeat per page")
    parser.add_argument("--page-review-file", type=Path,
                        help="Source-bound JSON attestations for reviewed PDF pages")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    print(json.dumps(process(args.pdf, args.out, args.owner_uid, args.r2_key, args.apply, ocr=args.ocr, review_images=args.review_images, reviewed_pages=args.reviewed_page, page_review_file=args.page_review_file), indent=2))


if __name__ == "__main__":
    main()
