#!/usr/bin/env python3
"""Review a book's flagged pages and record the decisions that let it index.

Extraction flags pages it cannot vouch for: OCR failed, the page is mostly an
image, the text is too short, or it looks blank. Those are exactly the pages
where a dose table can be silently missing, so the importer refuses to index
until an admin has looked at each one and said so. Until now nothing could
record that decision, so the first book to hit the gate could not be imported
at all.

Two phases, deliberately separate, because an approval that nobody looked at is
worse than no gate: it records diligence that did not happen.

  render   downloads the PDF, writes a PNG of every flagged page, and a
           worksheet listing them. Nothing is written to the database.
  record   reads the worksheet, and writes approvals only for the pages you
           listed by number, with your note. A page you did not name stays
           unapproved, and a page that was never flagged is refused.

  DATABASE_URL=... R2_... python3 review_flagged_pages.py render \\
      --owner-uid <uuid> --r2-key <key> --out /tmp/review
  DATABASE_URL=... python3 review_flagged_pages.py record \\
      --worksheet /tmp/review/worksheet.json --reviewer <uuid> \\
      --approve 1-4,27 --note "front matter, no clinical content"

There is no flag that approves everything. That is not an oversight.
"""
import argparse
import json
import os
import sys
from pathlib import Path
from uuid import UUID

SCHEMA = "source_library_staging"
DECISION = "approved"


def connect():
    url = os.environ.get("DATABASE_URL")
    if not url:
        print("DATABASE_URL is not set", file=sys.stderr)
        raise SystemExit(2)
    import psycopg
    return psycopg.connect(url, autocommit=False)


def parse_pages(raw, limit):
    pages = set()
    for part in (raw or "").split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            start, end = int(a), int(b)
            if start > end:
                raise ValueError(f"reversed range: {part}")
            pages.update(range(start, end + 1))
        else:
            pages.add(int(part))
    for page in pages:
        if not 1 <= page <= limit:
            raise ValueError(f"page {page} is outside this document (1 to {limit})")
    return sorted(pages)


def cmd_render(args):
    import pymupdf
    from process_r2_textbook import fetch_r2
    from extract_textbook import extract
    from import_extraction import validate

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    pdf = out / "source.pdf"
    fetched = fetch_r2(pdf, args.owner_uid, args.r2_key, None)
    extract(pdf, out / "extraction", args.owner_uid, args.r2_key, ocr=not args.no_ocr)
    manifest = validate(out / "extraction")

    flagged = sorted(set(manifest.get("low_text_pages", []))
                     | set(manifest.get("ocr_failed_pages", []))
                     | set(manifest.get("ocr_review_pages", [])))
    blank = set(manifest.get("visual_blank_candidates", []))
    images = set(manifest.get("image_pages", []))
    failed = set(manifest.get("ocr_failed_pages", []))

    pages_dir = out / "pages"
    pages_dir.mkdir(exist_ok=True)
    entries = []
    with pymupdf.open(pdf) as doc:
        for page in flagged:
            why = ("ocr_failed" if page in failed else
                   "image_content" if page in images else
                   "blank_candidate" if page in blank else "short_text")
            # 150 dpi is enough to read a dose table without producing files too
            # large to flick through.
            pix = doc.load_page(page - 1).get_pixmap(matrix=pymupdf.Matrix(2, 2))
            name = f"page_{page:05d}_{why}.png"
            pix.save(str(pages_dir / name))
            entries.append({"pdf_page": page, "why": why, "image": name})

    worksheet = {
        "owner_uid": manifest["owner_uid"], "r2_key": manifest["r2_key"],
        "source_sha256": manifest["sha256"], "pdf_page_count": manifest["pdf_page_count"],
        "filename": manifest.get("filename"), "flagged": entries,
    }
    (out / "worksheet.json").write_text(json.dumps(worksheet, indent=2), encoding="utf-8")

    print(f"{fetched['size_bytes']} bytes, {manifest['pdf_page_count']} pages, "
          f"{manifest['passage_count']} passages")
    print(f"{len(entries)} flagged page(s) rendered to {pages_dir}")
    for e in entries:
        print(f"  page {e['pdf_page']:>6}  {e['why']:<16} {e['image']}")
    if not entries:
        print("nothing flagged; this book needs no approvals")
    else:
        print("\nOpen those images, then record only the pages you have actually looked at.")
    return 0


def cmd_record(args):
    from source_review_roles_supabase_v2 import ProtectedReviewerRoleStore

    worksheet = json.loads(Path(args.worksheet).read_text(encoding="utf-8"))
    flagged = {e["pdf_page"] for e in worksheet["flagged"]}
    if not flagged:
        print("worksheet lists no flagged pages; nothing to record")
        return 0
    try:
        UUID(args.reviewer)
    except ValueError:
        print(f"reviewer is not a UUID: {args.reviewer}", file=sys.stderr)
        return 2
    if not args.note.strip():
        print("a review note is required; it is the record of what you saw", file=sys.stderr)
        return 2

    approved = parse_pages(args.approve, worksheet["pdf_page_count"])
    rejected = parse_pages(args.reject, worksheet["pdf_page_count"])
    both = sorted(set(approved) & set(rejected))
    if both:
        print(f"these pages are listed as both approved and rejected: {both}", file=sys.stderr)
        return 2
    decisions = [(p, "approved") for p in approved] + [(p, "rejected") for p in rejected]
    if not decisions:
        print("no pages given; use --approve and/or --reject with the pages you reviewed",
              file=sys.stderr)
        return 2
    # Recording a page that extraction never flagged would be a judgement about
    # something nobody was asked to look at, and would hide a worksheet that does
    # not belong to the key being indexed.
    stray = sorted({p for p, _ in decisions} - flagged)
    if stray:
        print(f"these pages were not flagged for this source: {stray}", file=sys.stderr)
        return 2

    with connect() as conn:
        if ProtectedReviewerRoleStore(conn).is_active_admin(args.reviewer) is not True:
            print(f"{args.reviewer} is not an active operator-admin; "
                  f"grant it with grant_reviewer_admin.py first", file=sys.stderr)
            return 2
        with conn.cursor() as cur:
            for page, decision in decisions:
                cur.execute(
                    # The table is unique on (owner, sha, key, page, reviewer), so a
                    # second look at the same page updates the decision rather than
                    # failing or stacking rows. Re-recording also clears a revocation.
                    f"""insert into {SCHEMA}.page_review_approvals_v2
                          (id, owner_uid, source_sha256, r2_key, pdf_page,
                           reviewer_uid, decision, reviewed_at, revoked_at, review_note)
                        values (gen_random_uuid(), %s, %s, %s, %s, %s, %s, now(), null, %s)
                        on conflict (owner_uid, source_sha256, r2_key, pdf_page, reviewer_uid)
                        do update set decision=excluded.decision, reviewed_at=now(),
                                      revoked_at=null, review_note=excluded.review_note""",
                    (worksheet["owner_uid"], worksheet["source_sha256"], worksheet["r2_key"],
                     page, args.reviewer, decision, args.note.strip()))
        conn.commit()

    remaining = sorted(flagged - {p for p, _ in decisions})
    print(f"recorded {len(decisions)} decision(s) by {args.reviewer}: "
          f"approved {approved or '[]'}, rejected {rejected or '[]'}")
    if rejected:
        print("a rejected page stays unresolved, so the book will not import while one stands. "
              "That is the point: reject means the page needs fixing, not skipping.")
    if remaining:
        print(f"no decision yet on: {remaining}")
    elif not rejected:
        print("every flagged page is approved; the book can now be indexed with apply=true")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    render = sub.add_parser("render", help="download, extract and render flagged pages")
    render.add_argument("--owner-uid", required=True)
    render.add_argument("--r2-key", required=True)
    render.add_argument("--out", required=True)
    render.add_argument("--no-ocr", action="store_true")
    render.set_defaults(func=cmd_render)

    record = sub.add_parser("record", help="record approvals for pages you reviewed")
    record.add_argument("--worksheet", required=True)
    record.add_argument("--reviewer", required=True)
    record.add_argument("--approve", help="page numbers you reviewed and accept, e.g. 1-4,27")
    record.add_argument("--reject", help="page numbers you reviewed and will not accept")
    record.add_argument("--note", required=True)
    record.set_defaults(func=cmd_record)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
