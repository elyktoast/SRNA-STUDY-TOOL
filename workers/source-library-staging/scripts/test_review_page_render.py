#!/usr/bin/env python3
"""Flagged pages render to PNG, and a render failure never blocks publication.

The reviewer has to see a page to judge it. The old UI pointed an iframe at the
PDF with a #page fragment, which iOS Safari ignores, so a reviewer on an iPad was
shown the cover and asked about page 2276. Rendering at publication fixes that
for every device. It must stay strictly optional, though: the queue is valid
without images, and refusing to publish because one page would not rasterise
would be a worse failure than a missing picture.
Run: python3 test_review_page_render.py
"""
import json
import sys
import tempfile
from pathlib import Path

import pymupdf

from source_review_r2_publish_v2 import render_flagged_pages, review_page_key

KEY = "c003287a-10ce-4cc9-926e-ef7c3a162a26/book.pdf"


def main():
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        pdf = root / "book.pdf"
        doc = pymupdf.open()
        for i in range(4):
            doc.new_page().insert_text((72, 100), f"Page {i + 1}", fontsize=24)
        doc.save(str(pdf))
        doc.close()

        queue = json.dumps({"pages": [{"pdf_page": 2}, {"pdf_page": 4}]})
        rendered = render_flagged_pages(pdf, queue, KEY)
        if sorted(rendered) != [2, 4]:
            failures.append(f"rendered the wrong pages: {sorted(rendered)}")
        for page, png in rendered.items():
            if not png.startswith(b"\x89PNG"):
                failures.append(f"page {page} is not a PNG")
            if len(png) < 500:
                failures.append(f"page {page} rendered suspiciously small ({len(png)} bytes)")

        # A page outside the document is skipped, not fatal.
        out_of_range = render_flagged_pages(pdf, json.dumps({"pages": [{"pdf_page": 99}]}), KEY)
        if out_of_range != {}:
            failures.append("rendered a page outside the document")

        # An unreadable PDF must return nothing rather than raise: publication
        # of a valid queue cannot depend on rasterising succeeding.
        broken = root / "broken.pdf"
        broken.write_bytes(b"%PDF-1.4\nnot really a pdf")
        try:
            if render_flagged_pages(broken, queue, KEY) != {}:
                failures.append("an unreadable PDF produced images")
        except Exception as exc:
            failures.append(f"an unreadable PDF raised instead of returning nothing: {type(exc).__name__}")

        # No flagged pages means no work and no error.
        if render_flagged_pages(pdf, json.dumps({"pages": []}), KEY) != {}:
            failures.append("rendered images for a queue with no flagged pages")

    # The R2 key stays under the owner prefix the worker checks.
    key = review_page_key(KEY, 2276)
    if key != "c003287a-10ce-4cc9-926e-ef7c3a162a26/_review_pages/book.pdf/2276.png":
        failures.append(f"unexpected image key: {key}")
    if not key.startswith(KEY.split("/")[0] + "/"):
        failures.append("image key is not owner-scoped")

    for line in failures:
        print("FAIL:", line)
    print("review page render:", "FAILED" if failures else "ok")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
