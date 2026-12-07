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


DOMAINS = {"I": "Basic Sciences", "II": "Equipment, Instrumentation, and Technology",
           "III": "General Principles of Anesthesia",
           "IV": "Anesthesia for Surgical Procedures and Special Populations"}
SET_OF = {roman: n for n, roman in enumerate(DOMAINS, 1)}


def domain_set(objective):
    """NCE domain from 'II.C.2' -> set 2; unknown objectives fall to set 0 and are left out."""
    return SET_OF.get(str(objective or "").split(".")[0], 0)


def current_rules_pass(item):
    """Older approvals predate the multi-source rationale rules; keep only those that meet them now."""
    from item_text_checks import rationale_voice_issues
    return not rationale_voice_issues(item)


def question(row, n):
    draft_id, topic, model, item, screening, created, books = row
    ids = [o["id"] for o in item["options"]]
    also = [s["source"] for s in item.get("corroborating_sources") or [] if isinstance(s, dict) and s.get("source")]
    return {"id": f"AIG-{n:03d}", "set": domain_set(item.get("objective")), "type": "single", "difficulty": difficulty(screening),
            "stem": item["stem"], "options": [o["text"] for o in item["options"]],
            "answer": [ids.index(k) for k in item["key"]], "explanation": explanation(item),
            "citation": citation(books), "alsoSupportedBy": [also_label(a) for a in also],
            "topic": topic.split(" — ")[0] if " — " in topic else topic, "sourceTitle": topic,
            "image": None, "aiGenerated": True,
            "author": "Claude (chat)" if model == "claude-chat" else "Generator",
            "reasoningLevel": item.get("reasoning_level"), "objective": item.get("objective"),
            "stagingDraftId": draft_id}


def book_count(q):
    return len({part.split(" (")[0].split(",")[0] for part in q["citation"].split("; ") if part}
               | {a.split(",")[0] for a in q["alsoSupportedBy"]})


def bank(rows, title):
    """Questions grouped by NCE domain (set 1-4), oldest first within a domain."""
    kept = [row for row in rows if domain_set(row[3].get("objective")) and current_rules_pass(row[3])]
    kept.sort(key=lambda row: domain_set(row[3].get("objective")))
    questions, seen = [], set()
    for row in kept:
        q = question(row, len(questions) + 1)
        repeat = (q["topic"], q["options"][q["answer"][0]].casefold())
        # Board standard for the site: two or more books behind the question,
        # never the same tested answer twice for a topic, and not rated easy.
        if book_count(q) < 2 or repeat in seen or q["difficulty"] == "easy":
            continue
        seen.add(repeat)
        questions.append(q)
    subtopics, sets = {}, sorted({q["set"] for q in questions})
    for q in questions:
        subtopics[q["topic"]] = subtopics.get(q["topic"], 0) + 1
    roman = {n: r for r, n in SET_OF.items()}
    return {"meta": {"title": title, "count": len(questions), "sets": len(sets), "subtopics": subtopics,
                     "setLabels": {str(n): f"NCE Domain {roman[n]}: {DOMAINS[roman[n]]}" for n in sets},
                     "left_out": len(rows) - len(questions), "aiGenerated": True,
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
        rows = cur.fetchall()
        data = bank(rows, title)
    if "--audit" in argv:
        # Every approved draft, kept or not, with the raw question for review and repair.
        from item_text_checks import rationale_voice_issues
        data["audit"] = [{"draft_id": r[0], "topic": r[1], "model": r[2], "created": r[5], "question": r[3],
                          "books": r[6], "voice_issues": rationale_voice_issues(r[3]),
                          "difficulty": difficulty(r[4])} for r in rows]
    with open(out, "w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=1, ensure_ascii=False)
    print(json.dumps({"out": out, "count": data["meta"]["count"], "left_out": data["meta"]["left_out"]}))
    if "--print" in argv:
        # Compact one-line copy for a workflow log (gzip + base64), so the bank can be rebuilt elsewhere.
        import base64, gzip
        print("BANK_GZ_B64 " + base64.b64encode(gzip.compress(json.dumps(data, ensure_ascii=False).encode())).decode())


if __name__ == "__main__":
    main(sys.argv[1:])
