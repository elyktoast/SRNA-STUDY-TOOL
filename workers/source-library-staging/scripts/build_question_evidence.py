#!/usr/bin/env python3
"""Read-only textbook evidence retrieval for question generation and verification.

Returns short, source-linked excerpts; PDF page numbers are NOT printed-page citations.
Run only on trusted backend infrastructure. Never expose DATABASE_URL to browsers.
"""
import argparse
import json
import os
import re

from search_passages import search, search_many, supports_pipeline, UUID_RE
from item_source_scope_v2 import source_scope

TEACHING_PREFIX = re.compile(
    r"^(?:explain|describe|discuss|identify|define|summarize|evaluate|analy[sz]e|"
    r"compare(?:\s+and\s+contrast)?|contrast|recognize|understand)\s+"
    r"(?:the\s+)?(?:relationship\s+between\s+)?", re.I)


def topic_search_query(topic):
    """Remove instructional wording without dropping clinical search terms."""
    if not isinstance(topic, str) or not topic.strip() or len(topic) > 500:
        raise ValueError("Topic must be 1..500 characters")
    # Teaching verbs need not occur in a textbook's explanation. Keep the
    # complete clinical subject/relation and every scope predicate unchanged.
    return TEACHING_PREFIX.sub("", topic.strip(), count=1).strip() or topic.strip()


_FOCUS_FILLER = frozenset("""
about above according across additional after also among and are based before between
compare describe determine differences distinguish during explain identify impact into
limitations measured measurement measures other patterns reason relationship role
signals signal specific study their these those through under understanding used using what
when where which with
""".split())


def lecture_focus_queries(heading, point):
    """Shorter scoped searches retain two focus terms beyond the heading."""
    focus = topic_search_query(point)
    title_terms = list(dict.fromkeys(re.findall(r"[^\W_]+", heading.rsplit(":", 1)[-1].casefold())))
    terms = list(dict.fromkeys(re.findall(r"[^\W_]+", focus.casefold())))
    terms = [word for word in terms if len(word) >= 4 and word not in _FOCUS_FILLER and word not in title_terms]
    anchor = [word for word in title_terms if len(word) >= 4 and word not in _FOCUS_FILLER][-2:]
    if len(terms) < 2 or not anchor:
        return [focus]
    starts = dict.fromkeys((0, (len(terms)-2)//2, len(terms)-2))
    return list(dict.fromkeys([focus, *(" ".join(anchor + terms[i:i+2]) for i in starts)]))


# Lecture and blueprint wording that the indexed books spell another way.
SYNONYMS = ((re.compile(r"\bEKGs?\b", re.I), "ECG"),)
_GENERIC = frozenset("""
basic concept concepts characteristics clinical application applications common general interpretation
interpret principles principle overview types type parts part methods method including management
identify describe list discuss recognize explain
""".split())


def normalize_terms(query):
    for pattern, replacement in SYNONYMS:
        query = pattern.sub(replacement, query)
    return query


def plain_query(query):
    """The same topic without generic and teaching words ('basic', 'concepts',
    'parts', 'identify and describe'). Every clinical term stays, so the search
    is not broadened; lecture objectives rarely appear word for word in a book."""
    words = re.findall(r"[^\W_][\w'-]*", normalize_terms(query))
    kept = [w for w in words if w.casefold() not in _GENERIC]
    return " ".join(kept) if len(kept) >= 2 and len(kept) < len(words) else None


def _source_records(rows):
    sources = []
    for row in rows:
        sources.append({
            "passage_id": row["passage_id"],
            "textbook_id": row["textbook_id"],
            "filename": row["filename"],
            "pdf_page_start": row["pdf_page_start"],
            "pdf_page_end": row["pdf_page_end"],
            "excerpt": row["excerpt"],
            "section_heading": row.get("section_heading"),
            "edition": row.get("edition"),
            "citation_verified": False,
            "citation_type": "physical_pdf_page_1_based",
        })
    return sources

def build_evidence(conn, owner_uid, topic, *, textbook_id=None, limit=8,
                   section_id=None, include_subsections=False,
                   page_start=None, page_end=None, textbook_ids=None, balance_books=False):
    query = normalize_terms(topic_search_query(topic))
    queries = [query]
    if " — " in query:
        heading, focus = query.split(" — ", 1)
        # A derived slide focus can contain teaching verbs or a synonym absent
        # from a particular book. Fall back within the SAME authorized scope;
        # the full focused topic still governs authoring and source validation.
        for candidate in (*lecture_focus_queries(heading, focus),
                          topic_search_query(heading.rsplit(":", 1)[-1].strip())):
            if len(candidate) >= 5 and candidate not in queries:
                queries.append(candidate)
    plain = plain_query(query)
    if plain and plain not in queries:
        queries.append(plain)
    def scoped_search(**scope):
        for candidate in queries:
            rows = search(conn, candidate, owner_uid, limit=limit, **scope)
            if rows:
                return rows
        return []
    books = source_scope(textbook_id, textbook_ids)
    if balance_books:
        if textbook_id is not None or textbook_ids is not None:
            raise ValueError('Balanced library discovery requires no explicit book selection')
        if not isinstance(owner_uid, str) or not UUID_RE.fullmatch(owner_uid):
            raise ValueError('Invalid owner UUID')
        with conn.cursor() as cur:
            cur.execute("""select id::text from source_library_staging.textbooks
              where owner_uid=%s::uuid and status='ready' order by id limit 9""", (owner_uid,))
            books = [r[0] for r in cur.fetchall()]
        if len(books) > 8:
            raise ValueError('Select at most eight textbooks for combined evidence')
    if balance_books or (books is not None and len(books) > 1):
        if any(value is not None for value in (section_id, page_start, page_end)) or include_subsections:
            raise ValueError('Physical page and section filters require a single textbook')
        if type(limit) is not int or not (1 if balance_books else len(books)) <= limit <= 50:
            raise ValueError('Passage limit must cover every selected textbook, up to 50')
        # Fair, bounded interleaving prevents one large book monopolizing the
        # packet. Each search independently enforces ownership and ready state.
        if len(books) > 1 and supports_pipeline(conn):
            groups = [[] for _ in books]
            for candidate in queries:
                missing = [i for i, group in enumerate(groups) if not group]
                if not missing:
                    break
                results = search_many(conn, owner_uid, [
                    (candidate, {"textbook_id": books[i], "limit": limit}) for i in missing])
                for i, group in zip(missing, results):
                    groups[i] = group
        else:
            groups = [scoped_search(textbook_id=book) for book in books]
        if balance_books:
            groups.sort(key=lambda group: -group[0].get('rank',0) if group else 0)
        rows = [group[index] for index in range(limit) for group in groups
                if index < len(group)][:limit]
        if textbook_id is not None and rows and not any(row['textbook_id'] == textbook_id for row in rows):
            raise ValueError('No indexed textbook evidence found in primary textbook')
    else:
        rows = scoped_search(textbook_id=textbook_id,
                      section_id=section_id, include_subsections=include_subsections,
                      page_start=page_start, page_end=page_end)
    sources = _source_records(rows)
    return {
        "topic": topic.strip(),
        "evidence_count": len(sources),
        "can_generate_grounded_questions": bool(sources),
        "sources": sources,
        "instructions": (
            "Use only supplied source excerpts as evidence. For each proposed answer, "
            "explain which passage_id supports it. If evidence is insufficient, flag "
            "the question for review instead of inventing an answer. PDF page numbers "
            "are location references, not verified printed textbook citations."
        ),
    }


def evidence_from_passages(conn, owner_uid, topic, passage_ids):
    """Evidence packet for a question written outside the tool (goals: Claude-written questions).

    Uses exactly the passages the question cites, in citation order, with the
    same owner and ready-textbook checks as search. Unknown or foreign IDs fail.
    """
    ids = list(dict.fromkeys(passage_ids))
    if not ids or len(ids) > 30 or any(not isinstance(i, str) or not UUID_RE.fullmatch(i) for i in ids):
        raise ValueError("Cite 1 to 30 indexed passage IDs")
    if not isinstance(owner_uid, str) or not UUID_RE.fullmatch(owner_uid):
        raise ValueError("Invalid owner UUID")
    with conn.cursor() as cur:
        cur.execute("""
          select p.id::text, p.textbook_id::text, t.filename, p.page_start, p.page_end,
                 left(p.content, 6000), s.heading, t.edition
            from source_library_staging.passages p
            join source_library_staging.textbooks t on t.id = p.textbook_id
            left join source_library_staging.sections s on s.id = p.section_id
           where p.id = any(%s::uuid[]) and t.owner_uid = %s::uuid and t.status = 'ready'
        """, (ids, owner_uid))
        found = {r[0]: r for r in cur.fetchall()}
    if set(found) != set(ids):
        raise ValueError("Every cited passage must be indexed in a ready textbook you own")
    rows = [{"passage_id": r[0], "textbook_id": r[1], "filename": r[2], "pdf_page_start": r[3],
             "pdf_page_end": r[4], "excerpt": r[5], "section_heading": r[6], "edition": r[7]}
            for r in (found[i] for i in ids)]
    sources = _source_records(rows)
    return {"topic": topic.strip(), "evidence_count": len(sources),
            "can_generate_grounded_questions": bool(sources), "sources": sources,
            "instructions": "Externally written question: evidence is the passages it cites."}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("topic")
    parser.add_argument("--owner-uid", required=True)
    parser.add_argument("--textbook-id")
    parser.add_argument("--limit", type=int, default=8)
    args = parser.parse_args()
    if not os.environ.get("DATABASE_URL"):
        parser.error("DATABASE_URL required")
    import psycopg
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        result = build_evidence(conn, args.owner_uid, args.topic,
                                textbook_id=args.textbook_id, limit=args.limit)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
