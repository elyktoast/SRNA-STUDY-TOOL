"""Goals step 5: hold a question that tests the same fact by the same reasoning
as any question already in the bank, from any lecture or batch.

Two signals, both from bge-m3 embeddings of approved drafts:

- the stem alone (`stem` similarity), which catches reworded copies; and
- the stem with its correct answer (`fact` similarity), which catches the
  same fact asked from the same direction even when the stems differ in
  wording.

Thresholds below were set with calibrate() against the 9 repeats found by hand
in the first 149 approved questions; rerun it after changing the embedding model.
"""
from item_semantic_duplicates import answer_signature, cosine, item_answer_text

# Calibrated 2026-12-07 on 149 approved questions and 9 hand-found repeats:
# hand-found repeats with the same answer scored 0.80-0.90 on fact similarity,
# while different-angle pairs with the same answer reached 0.83 (ketamine for a
# cataleptic trance versus for hemorrhagic shock). Embeddings alone cannot draw
# that line, so the middle band goes to a reviewer model.
STEM_THRESHOLD = 0.85       # stems this alike count as the same fact whatever the answer
COPY_THRESHOLD = 0.92       # a reworded copy of one question: always held

# Kyle, Dec 8: up to about 3 questions on the same fact are fine until the bank
# is large; get many questions before tightening. A candidate is held once the
# bank already has ALLOWANCE questions on its fact, and from LARGE_BANK approved
# questions on, the first repeat is held.
ALLOWANCE = 3
LARGE_BANK = 5000


def allowance(bank_size):
    return 1 if bank_size >= LARGE_BANK else ALLOWANCE


def held(matches, bank_size):
    """True when the matches make the candidate one repeat too many (or a copy)."""
    return (any(m["similarity"] >= COPY_THRESHOLD for m in matches)
            or len(matches) >= allowance(bank_size))
AUTO_THRESHOLD = 0.87       # same answer and this close: a repeat
REVIEW_THRESHOLD = 0.78     # from here up: the reviewer judges same fact, same angle
REVIEW_LIMIT = 3

APPROVED_SQL = """
  select id::text, question_json from source_library_staging.generated_question_drafts_v2
   where owner_uid = %s::uuid and status = 'approved_for_bank' and question_format = 'MC'
"""


def fact_text(item):
    return item["stem"].strip() + "\nAnswer: " + (item_answer_text(item) or "")


def _vectors(embed, items):
    texts = [t for item in items for t in (item["stem"], fact_text(item))]
    return embed(texts)


def _explanation(item):
    r = item.get("rationale") if isinstance(item.get("rationale"), dict) else {}
    return " ".join(str(r.get(k, "")) for k in ("core_concept", "why_key_wins")).strip()[:2400]


def _entry(item):
    return {"stem": item["stem"][:2500], "key_text": (item_answer_text(item) or "")[:2500],
            "explanation": _explanation(item)}


def ask_reviewer(candidate, banked, reviewer, *, confirm=True):
    """Ids the reviewer calls repeats. With confirm, a repeat must be named twice."""
    def once(fallback=False):
        request = {"step": "repeat_review", "rules_version": "2.0", "auto_publish": False, "independent": True,
                   "format": "MC", "candidate": _entry(candidate),
                   "banked": [{"id": key, **_entry(item)} for key, item in banked],
                   **({"fallback": True} if fallback else {})}
        try:
            response = reviewer(request)
        except Exception:
            response = reviewer({**request, "fallback": True})
        verdicts = response.get("verdicts") if isinstance(response, dict) else None
        ids = {key for key, _ in banked}
        if (not isinstance(verdicts, list) or {v.get("id") for v in verdicts if isinstance(v, dict)} != ids
                or any(not isinstance(v.get("repeat"), bool) for v in verdicts)):
            raise ValueError("Repeat review returned an unusable answer")
        return {v["id"] for v in verdicts if v["repeat"]}
    first = once()
    if not first or not confirm:
        return first
    return first & once()


def compare(candidate, others, embed, reviewer=None, *, confirm=True):
    """Repeat matches between one candidate and (draft_id, item) pairs."""
    if not others:
        return []
    vectors = _vectors(embed, [candidate, *(item for _, item in others)])
    answer = answer_signature(item_answer_text(candidate))
    matches, review = [], []
    for draft_id, item in others:
        stem = cosine(vectors[candidate["stem"]], vectors[item["stem"]])
        fact = cosine(vectors[fact_text(candidate)], vectors[fact_text(item)])
        same_answer = answer is not None and answer_signature(item_answer_text(item)) == answer
        row = {"item_id": draft_id, "similarity": round(stem, 4), "fact_similarity": round(fact, 4),
               **({"same_answer": True} if same_answer else {})}
        if stem >= STEM_THRESHOLD or (same_answer and fact >= AUTO_THRESHOLD):
            matches.append({**row, "decided_by": "embedding"})
        elif fact >= REVIEW_THRESHOLD:
            review.append((fact, draft_id, item, row))
    review = sorted(review, key=lambda r: -r[0])[:REVIEW_LIMIT]
    if review and reviewer is not None:
        repeats = ask_reviewer(candidate, [(d, i) for _, d, i, _ in review], reviewer, confirm=confirm)
        matches += [{**row, "decided_by": "reviewer"} for _, d, _, row in review if d in repeats]
    elif review:
        # Without a reviewer the middle band falls back to the same-answer rule.
        matches += [{**row, "decided_by": "embedding"} for _, _, _, row in review
                    if row.get("same_answer") and row["fact_similarity"] >= 0.80]
    return sorted(matches, key=lambda m: -m["fact_similarity"])


def bank_repeat_checker(conn, owner_uid, embed, reviewer=None, *, confirm=True):
    """Drop-in for the acceptance-time duplicate check: True when the candidate
    repeats an approved question from any batch or lecture."""
    def check(item, draft_id):
        with conn.cursor() as cur:
            cur.execute(APPROVED_SQL, (owner_uid,))
            others = [(key, question) for key, question in cur.fetchall() if key != draft_id]
        return held(compare(item, others, embed, reviewer, confirm=confirm), len(others) + 1)
    return check


def calibrate(conn, owner_uid, embed, known_repeats):
    """Read-only: similarities for every same-answer pair among approved drafts,
    marked with whether it is a hand-confirmed repeat."""
    with conn.cursor() as cur:
        cur.execute(APPROVED_SQL, (owner_uid,))
        rows = cur.fetchall()
    vectors = _vectors(embed, [item for _, item in rows])
    known = {frozenset(pair) for pair in known_repeats}
    out = []
    for i, (a_id, a) in enumerate(rows):
        for b_id, b in rows[i + 1:]:
            same = answer_signature(item_answer_text(a)) == answer_signature(item_answer_text(b))
            stem = cosine(vectors[a["stem"]], vectors[b["stem"]])
            if not same and stem < 0.8:
                continue
            out.append({"a": a_id[:8], "b": b_id[:8], "same_answer": same,
                        "stem": round(stem, 4), "fact": round(cosine(vectors[fact_text(a)], vectors[fact_text(b)]), 4),
                        "known_repeat": frozenset((a_id, b_id)) in known})
    return sorted(out, key=lambda r: -r["fact"])


SWEEP_SQL = """
  select id::text, question_json, status from source_library_staging.generated_question_drafts_v2
   where owner_uid = %s::uuid and question_format = 'MC'
     and (status = 'approved_for_bank'
          or (status = 'needs_revision' and screening_json->>'bank_hold' = 'repeat_after_approval'))
   order by created_at, id
"""
HOLD_SQL = """
  update source_library_staging.generated_question_drafts_v2
     set status = 'needs_revision',
         screening_json = screening_json || jsonb_build_object('bank_hold', 'repeat_after_approval',
                                                               'repeat_of', %s::jsonb)
   where id = %s::uuid and owner_uid = %s::uuid and status = 'approved_for_bank'
"""
RESTORE_SQL = """
  update source_library_staging.generated_question_drafts_v2
     set status = 'approved_for_bank',
         screening_json = (screening_json - 'bank_hold' - 'repeat_of') || '{"repeat_restored": true}'::jsonb
   where id = %s::uuid and owner_uid = %s::uuid and status = 'needs_revision'
     and screening_json->>'bank_hold' = 'repeat_after_approval'
"""


def sweep(conn, owner_uid, embed, reviewer=None, *, confirm=True, write=True):
    """Apply the repeat rule to the bank, oldest first. A question that would be one
    repeat too many leaves the bank (reason recorded); one an earlier sweep removed
    that the rule now allows comes back. Returns what changed."""
    import json
    with conn.cursor() as cur:
        cur.execute(SWEEP_SQL, (owner_uid,))
        rows = cur.fetchall()
    size = len(rows)
    kept, changes = [], []
    for draft_id, item, status in rows:
        matches = compare(item, kept, embed, reviewer, confirm=confirm) if kept else []
        if held(matches, size):
            if status == "approved_for_bank":
                changes.append({"draft_id": draft_id, "action": "removed", "repeat_of": matches})
                if write:
                    with conn.cursor() as cur:
                        cur.execute(HOLD_SQL, (json.dumps(matches), draft_id, owner_uid))
                    conn.commit()
            continue
        kept.append((draft_id, item))
        if status != "approved_for_bank":
            changes.append({"draft_id": draft_id, "action": "restored", "repeats": len(matches)})
            if write:
                with conn.cursor() as cur:
                    cur.execute(RESTORE_SQL, (draft_id, owner_uid))
                conn.commit()
    return changes
