#!/usr/bin/env python3
"""Private, read-only full-text search for staged textbook passages.

Requires psycopg[binary]. DATABASE_URL must be a trusted server-side credential.
Never expose this script or the database credential to student browsers.
"""
import argparse
from contextlib import ExitStack
import json
import os
import re

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)

# Dense keyword lists can outrank explanatory text with cover-density ranking.
# Demote explicitly labelled back matter, without deleting it or guessing that
# every numbered list is a bibliography. Keep all scope/page predicates intact.
BACK_MATTER_ORDER_SQL = r"""case when
    coalesce(s.heading, '') ~* '^[[:space:]]*(index|references|bibliography)[[:space:]]*$'
    or p.content ~* '^[[:space:]]*(references|bibliography)([[:space:]]|$)'
    or coalesce(p.reference_entries, 0) >= 3
    then 1 else 0 end"""


def _search_statement(query, owner_uid, limit=10, textbook_id=None, section_id=None,
           include_subsections=False, page_start=None, page_end=None):
    if not query or not query.strip():
        raise ValueError("Search query required")
    if not isinstance(owner_uid, str) or not UUID_RE.fullmatch(owner_uid):
        raise ValueError("Invalid owner UUID")
    for label, value in (("textbook", textbook_id), ("section", section_id)):
        if value is not None and (not isinstance(value, str) or not UUID_RE.fullmatch(value)):
            raise ValueError(f"Invalid {label} UUID")
    if type(limit) is not int or not 1 <= limit <= 50:
        raise ValueError("Limit must be 1..50")
    for label, value in (("page_start", page_start), ("page_end", page_end)):
        if value is not None and (type(value) is not int or value < 1):
            raise ValueError(f"{label} must be a positive integer")
    if page_start is not None and page_end is not None and page_start > page_end:
        raise ValueError("page_start cannot exceed page_end")
    if include_subsections and not section_id:
        raise ValueError("Section ID required to include subsections")
    sql = """
      select p.id::text, t.id::text, t.filename, p.chunk_index,
             p.page_start, p.page_end, s.id::text, s.heading,
             ts_rank_cd(p.content_search, websearch_to_tsquery('english', %s)) as rank,
             left(p.content, 1600) as excerpt, t.edition
        from source_library_staging.passages p
        join source_library_staging.textbooks t on t.id=p.textbook_id
        left join source_library_staging.sections s on s.id=p.section_id
       where t.owner_uid=%s
         and t.status='ready'
         and p.content_search @@ websearch_to_tsquery('english', %s)
    """
    params = [query, owner_uid, query]
    if textbook_id:
        sql += " and t.id=%s::uuid"
        params.append(textbook_id)
    if section_id:
        if include_subsections:
            sql += """ and p.section_id in (
              with recursive descendants as (
                select s0.id, s0.textbook_id from source_library_staging.sections s0
                join source_library_staging.textbooks t0 on t0.id=s0.textbook_id
                where s0.id=%s::uuid and t0.owner_uid=%s and t0.status='ready'
                union all
                select child.id, child.textbook_id
                  from source_library_staging.sections child
                  join descendants parent on child.parent_section_id=parent.id
                 and child.textbook_id=parent.textbook_id
              ) select id from descendants
            )"""
            params.extend([section_id, owner_uid])
        else:
            sql += " and p.section_id=%s::uuid"
            params.append(section_id)
    if page_start is not None:
        sql += " and p.page_end >= %s"
        params.append(page_start)
    if page_end is not None:
        sql += " and p.page_start <= %s"
        params.append(page_end)
    sql += " order by " + BACK_MATTER_ORDER_SQL + ", rank desc, t.id, p.chunk_index limit %s"
    params.append(limit)
    return sql, params


def _passages(rows):
    return [
        {"passage_id": r[0], "textbook_id": r[1], "filename": r[2],
         "chunk_index": r[3], "pdf_page_start": r[4], "pdf_page_end": r[5],
         "section_id": r[6], "section_heading": r[7],
         "rank": float(r[8]), "excerpt": r[9], "edition": r[10] if len(r) > 10 else None,
         "citation_verified": False, "page_numbering": "physical_pdf_page_1_based"}
        for r in rows
    ]


def search(conn, query, owner_uid, limit=10, textbook_id=None, section_id=None,
           include_subsections=False, page_start=None, page_end=None):
    statement = _search_statement(query, owner_uid, limit, textbook_id, section_id,
                                  include_subsections, page_start, page_end)
    with conn.cursor() as cur:
        cur.execute(*statement)
        return _passages(cur.fetchall())


def supports_pipeline(conn):
    try:
        from psycopg import Connection, capabilities
    except ImportError:
        return False
    return isinstance(conn, Connection) and capabilities.has_pipeline()


def search_many(conn, owner_uid, requests):
    """Execute identical read-only searches with one protocol sync."""
    if not 1 <= len(requests) <= 32:
        raise ValueError("Expected 1..32 scoped passage searches")
    statements = [_search_statement(query, owner_uid, **scope) for query, scope in requests]
    with ExitStack() as cursors:
        pending = [cursors.enter_context(conn.cursor()) for _ in statements]
        # Exit the pipeline before fetching: fetching inside the loop would
        # force each cursor to wait before sending the next request.
        with conn.pipeline():
            for cursor, statement in zip(pending, statements):
                cursor.execute(*statement)
        return [_passages(cursor.fetchall()) for cursor in pending]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("query")
    parser.add_argument("--owner-uid", required=True)
    parser.add_argument("--textbook-id")
    parser.add_argument("--section-id")
    parser.add_argument("--include-subsections", action="store_true")
    parser.add_argument("--limit", type=int, default=10)
    parser.add_argument("--page-start", type=int)
    parser.add_argument("--page-end", type=int)
    args = parser.parse_args()
    url = os.environ.get("DATABASE_URL")
    if not url:
        parser.error("DATABASE_URL required")
    import psycopg
    with psycopg.connect(url) as conn:
        rows = search(conn, args.query, args.owner_uid, args.limit, args.textbook_id, args.section_id,
                      args.include_subsections, args.page_start, args.page_end)
    print(json.dumps({"results": rows, "note": "PDF page references are not verified printed-page citations"}, indent=2))


if __name__ == "__main__":
    main()
