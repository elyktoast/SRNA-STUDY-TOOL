"""Queue a file of externally written MC questions for screening.

The file is a JSON list of {"topic": ..., "item": {...}} written by Claude in
chat. Rows are labelled "<file stem> Q<n>"; a label already queued for this
owner and author is skipped, so rerunning a file never duplicates it. A
revised question goes in a new file (or a new label) and is screened afresh.

    STAGING_DATABASE_URL=... python3 load_external_submissions_v2.py FILE [--author claude-chat]
"""
import json
import os
import sys

OWNER = "c003287a-10ce-4cc9-926e-ef7c3a162a26"


def rows(path, author):
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, list) or not 1 <= len(data) <= 200:
        raise ValueError("Submission file must hold 1 to 200 questions")
    stem = os.path.splitext(os.path.basename(path))[0]
    out = []
    for n, entry in enumerate(data, 1):
        item, topic = entry.get("item"), entry.get("topic")
        if not isinstance(item, dict) or item.get("format") != "MC" or not isinstance(topic, str) or not topic.strip():
            raise ValueError(f"Question {n} needs a topic and an MC item")
        out.append((OWNER, author, f"{stem} Q{n}", topic.strip(), json.dumps(item)))
    return out


def load(conn, records):
    added = 0
    with conn.cursor() as cur:
        for owner, author, label, topic, item in records:
            cur.execute("""
              insert into source_library_staging.external_question_submissions
                (owner_uid, author, source_label, topic, item_json)
              select %s::uuid, %s, %s, %s, %s::jsonb
               where not exists (select 1 from source_library_staging.external_question_submissions
                                  where owner_uid=%s::uuid and author=%s and source_label=%s)
            """, (owner, author, label, topic, item, owner, author, label))
            added += cur.rowcount
    conn.commit()
    return added


def main(argv):
    if not argv or len(argv) not in (1, 3) or (len(argv) == 3 and argv[1] != "--author"):
        raise SystemExit("usage: load_external_submissions_v2.py FILE [--author NAME]")
    author = argv[2] if len(argv) == 3 else "claude-chat"
    import psycopg
    records = rows(argv[0], author)
    with psycopg.connect(os.environ["STAGING_DATABASE_URL"]) as conn:
        print(json.dumps({"file": argv[0], "questions": len(records), "queued": load(conn, records)}))


if __name__ == "__main__":
    main(sys.argv[1:])
