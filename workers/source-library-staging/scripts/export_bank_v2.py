"""Export accepted staging MC questions as a Study Studio canonical bank (goals step 10).

Reads only drafts already approved_for_bank. Each question keeps its four-part
rationale, lists every cited book (title, edition, PDF page) and any books the
cross-book check found supporting the answer, and is labelled AI-generated with
its author (the tool's writer or Claude in chat). Nothing is written to the
database; the output is a JSON file for review before it goes on the site.

    STAGING_DATABASE_URL=... python3 export_bank_v2.py OUT.json [--since 2026-12-06] [--title "..."]
"""
import json
import os
import re
import sys

OWNER = "c003287a-10ce-4cc9-926e-ef7c3a162a26"
SQL = """
  select d.id::text, d.topic, d.model, d.question_json, d.screening_json, d.created_at::text,
         (select jsonb_agg(jsonb_build_object('passage_id', p.id::text, 'filename', t.filename,
                 'edition', t.edition, 'page', p.page_start) order by t.filename, p.page_start)
            from source_library_staging.passages p
            join source_library_staging.textbooks t on t.id = p.textbook_id
           where p.id::text in (select jsonb_array_elements(d.question_json->'evidence')->>'passage_id')) books
    from source_library_staging.generated_question_drafts_v2 d
   where d.owner_uid = %s::uuid and d.status = 'approved_for_bank' and d.question_format = 'MC'
     and d.created_at >= %s::timestamptz
   order by d.created_at
"""
TITLES = {
    "Miller": "Miller's Anesthesia", "Barash": "Clinical Anesthesia (Barash)", "Nagelhout": "Nagelhout's Nurse Anesthesia",
    "Hines": "Stoelting's Anesthesia and Co-Existing Disease", "Ehrenwerth": "Anesthesia Equipment (Ehrenwerth)",
    "Flood": "Stoelting's Pharmacology and Physiology (Flood)", "Jaffe": "Anesthesiologist's Manual of Surgical Procedures (Jaffe)",
    "anesthesiologists_guide": "The Anesthesiologist's Guide to the OR",
}


def book_title(filename):
    for key, title in TITLES.items():
        if key.lower() in filename.lower():
            return title
    return re.sub(r"[_]+", " ", filename.rsplit(".", 1)[0]).strip()


def citation(books):
    """One line per book, pages merged: 'Miller's Anesthesia (10th ed.), PDF pp. 1266, 5774'."""
    grouped = {}
    for b in books or []:
        key = (book_title(b["filename"]), b.get("edition"))
        grouped.setdefault(key, []).append(b["page"])
    parts = []
    for (title, edition), pages in grouped.items():
        pages = sorted(set(p for p in pages if p is not None))
        ed = f" ({edition} ed.)" if edition else ""
        label = "PDF p." if len(pages) == 1 else "PDF pp."
        parts.append(f"{title}{ed}, {label} {', '.join(str(p) for p in pages)}")
    return "; ".join(parts)


def explanation(item):
    """The four headings Study Studio renders as sections."""
    r = item.get("rationale") or {}
    texts = {o["id"]: o["text"] for o in item["options"]}
    key = set(item.get("key") or [])
    wrong = r.get("distractor_breakdown") or {k: (v or {}).get("explanation")
                                              for k, v in (item.get("distractor_evidence") or {}).items()}
    trap = re.sub(r"^Option [A-D]:\s*", "", str(r.get("trap", "")).strip())
    lines = [f"- {texts[k]}: {v}" for k, v in sorted(wrong.items()) if k not in key and k in texts and v]
    return (f"The Core Concept: {r.get('core_concept', '').strip()}\n\n"
            f"Why the Correct Answer Wins: {r.get('why_key_wins', '').strip()}\n\n"
            f"The Trap Identified: {trap}\n\n"
            "Why the Other Choices Are Wrong:\n" + "\n".join(lines))


def also_label(source):
    """'Miller_s_Anesthesia__Gropper_.pdf, PDF p. 1266' -> "Miller's Anesthesia, PDF p. 1266"."""
    name, _, page = source.partition(", PDF")
    return book_title(name) + (", PDF" + page if page else "")


def difficulty(screening):
    level = ((screening.get("stages") or {}).get("editorial_quality") or {}).get("audit", {}).get("difficulty")
    if not isinstance(level, int):
        return "medium"
    return "easy" if level <= 4 else "hard" if level >= 7 else "medium"


def question(row, n):
    draft_id, topic, model, item, screening, created, books = row
    ids = [o["id"] for o in item["options"]]
    also = [s["source"] for s in item.get("corroborating_sources") or [] if isinstance(s, dict) and s.get("source")]
    return {"id": f"AIG-{n:03d}", "set": 1, "type": "single", "difficulty": difficulty(screening),
            "stem": item["stem"], "options": [o["text"] for o in item["options"]],
            "answer": [ids.index(k) for k in item["key"]], "explanation": explanation(item),
            "citation": citation(books), "alsoSupportedBy": [also_label(a) for a in also],
            "topic": topic.split(" — ")[0] if " — " in topic else topic, "sourceTitle": topic,
            "image": None, "aiGenerated": True,
            "author": "Claude (chat)" if model == "claude-chat" else "Generator",
            "reasoningLevel": item.get("reasoning_level"), "objective": item.get("objective"),
            "stagingDraftId": draft_id}


def bank(rows, title):
    questions = [question(row, n) for n, row in enumerate(rows, 1)]
    subtopics = {}
    for q in questions:
        subtopics[q["topic"]] = subtopics.get(q["topic"], 0) + 1
    return {"meta": {"title": title, "count": len(questions), "sets": 1, "subtopics": subtopics,
                     "aiGenerated": True,
                     "note": "AI-generated questions that passed every automated check; every choice is tied to an indexed textbook passage. Not yet human-reviewed."},
            "questions": questions}


def main(argv):
    if not argv:
        raise SystemExit("usage: export_bank_v2.py OUT.json [--since DATE] [--title TITLE]")
    out, since, title = argv[0], "2026-12-01", "AI-Generated Board Review"
    if "--since" in argv:
        since = argv[argv.index("--since") + 1]
    if "--title" in argv:
        title = argv[argv.index("--title") + 1]
    import psycopg
    with psycopg.connect(os.environ["STAGING_DATABASE_URL"]) as conn, conn.cursor() as cur:
        cur.execute(SQL, (OWNER, since))
        data = bank(cur.fetchall(), title)
    with open(out, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, ensure_ascii=False)
    print(json.dumps({"out": out, "count": data["meta"]["count"]}))


if __name__ == "__main__":
    main(sys.argv[1:])
