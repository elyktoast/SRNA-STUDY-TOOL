#!/usr/bin/env python3
"""The approval writer must only record decisions a human actually made.

The gate exists so a person looks at a flagged page. An approval recorded for a
page nobody opened is worse than no gate: it is a false record of review in a
tool that produces anesthesia care plans. These tests pin the properties that
keep that from happening. Run: python3 test_page_review_approval.py
"""
import json
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

import review_flagged_pages as R

WORKSHEET = {
    "owner_uid": "c003287a-10ce-4cc9-926e-ef7c3a162a26",
    "r2_key": "c003287a-10ce-4cc9-926e-ef7c3a162a26/book.pdf",
    "source_sha256": "a" * 64, "pdf_page_count": 2420, "filename": "book.pdf",
    "flagged": [{"pdf_page": p, "why": "image_content", "image": f"page_{p}.png"}
                for p in (1, 2, 3, 4, 27, 2276)],
}


class Args:
    def __init__(self, **kw):
        self.__dict__.update(kw)


def record(tmp, **over):
    path = Path(tmp) / "worksheet.json"
    path.write_text(json.dumps(WORKSHEET), encoding="utf-8")
    kw = dict(worksheet=str(path), reviewer="11111111-2222-4333-8444-555555555555",
              approve="1,2", reject=None, note="front matter")
    kw.update(over)
    return R.cmd_record(Args(**kw))


def main():
    failures = []
    with tempfile.TemporaryDirectory() as tmp:
        # A page extraction never flagged must be refused: approving it records a
        # judgement about something nobody was asked to look at.
        if record(tmp, approve="1,2,999") == 0:
            failures.append("approved a page that was never flagged")

        # No pages, or an empty note, means there is no decision to record.
        if record(tmp, approve="") == 0:
            failures.append("recorded an approval with no pages")

        # A page cannot be both approved and rejected in one pass.
        if record(tmp, approve="1,2", reject="2") == 0:
            failures.append("accepted a page as both approved and rejected")

        # Rejecting a page that was never flagged is refused the same way.
        if record(tmp, approve=None, reject="999") == 0:
            failures.append("rejected a page that was never flagged")
        if record(tmp, note="   ") == 0:
            failures.append("recorded an approval with a blank note")
        if record(tmp, reviewer="not-a-uuid") == 0:
            failures.append("accepted a reviewer that is not a UUID")

        # A reviewer who is not an active admin must not be able to approve.
        class NotAdmin:
            def __init__(self, conn): pass
            def is_active_admin(self, uid): return False

        class FakeConn:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def cursor(self): raise AssertionError("must not reach the database write")
            def commit(self): raise AssertionError("must not commit")

        with patch.object(R, "connect", lambda: FakeConn()), \
             patch("source_review_roles_supabase_v2.ProtectedReviewerRoleStore", NotAdmin):
            if record(tmp) == 0:
                failures.append("a non-admin reviewer recorded an approval")

        # There must be no flag that approves everything without naming pages.
        helptext = (R.__doc__ or "") + json.dumps(sorted(vars(Args(**{})).keys()))
        parser_src = Path("review_flagged_pages.py").read_text(encoding="utf-8")
        for bad in ("--approve-all", "--all", "approve_all"):
            if bad in parser_src:
                failures.append(f"an approve-everything shortcut exists: {bad}")

        # Page ranges parse, and are bounded by the document.
        if R.parse_pages("1-4,27", 2420) != [1, 2, 3, 4, 27]:
            failures.append("page range parsing is wrong")
        try:
            R.parse_pages("1,99999", 2420)
            failures.append("accepted a page beyond the document")
        except ValueError:
            pass

    for line in failures:
        print("FAIL:", line)
    print("page review approval:", "FAILED" if failures else "ok")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
