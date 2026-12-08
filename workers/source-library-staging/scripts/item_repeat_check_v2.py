"""Goals step 5: hold a question that tests the same fact by the same reasoning
as any question already in the bank, from any lecture or batch.

Two signals, both from bge-m3 embeddings of approved drafts:

- the stem alone (`stem` similarity), which catches reworded copies; and
- the stem with its correct answer (`fact` similarity), which catches the
  same fact asked from the same direction even when the stems differ in
  wording.

A pair with the same correct answer is a repeat when the fact similarity reaches
FACT_THRESHOLD. Any pair is a repeat when the stems reach STEM_THRESHOLD.
Thresholds were set from the 9 repeats found by hand in the first 149 approved
questions (see calibrate()); rerun calibration after changing the embedding model.
"""
from item_semantic_duplicates import answer_signature, cosine, item_answer_text

STEM_THRESHOLD = 0.85
FACT_THRESHOLD = 0.80

APPROVED_SQL = """
  select id::text, question_json from source_library_staging.generated_question_drafts_v2
   where owner_uid = %s::uuid and status = 'approved_for_bank' and question_format = 'MC'
"""


def fact_text(item):
    return item["stem"].strip() + "\nAnswer: " + (item_answer_text(item) or "")


def _vectors(embed, items):
    texts = [t for item in items for t in (item["stem"], fact_text(item))]
    return embed(texts)


def compare(candidate, others, embed):
    """Matches between one candidate and (draft_id, item) pairs."""
    if not others:
        return []
    vectors = _vectors(embed, [candidate, *(item for _, item in others)])
    answer = answer_signature(item_answer_text(candidate))
    matches = []
    for draft_id, item in others:
        stem = cosine(vectors[candidate["stem"]], vectors[item["stem"]])
        fact = cosine(vectors[fact_text(candidate)], vectors[fact_text(item)])
        same_answer = answer is not None and answer_signature(item_answer_text(item)) == answer
        if stem >= STEM_THRESHOLD or (same_answer and fact >= FACT_THRESHOLD):
            matches.append({"item_id": draft_id, "similarity": round(stem, 4), "fact_similarity": round(fact, 4),
                            **({"same_answer": True} if same_answer else {})})
    return sorted(matches, key=lambda m: -m["fact_similarity"])


def bank_repeat_checker(conn, owner_uid, embed):
    """Drop-in for the acceptance-time duplicate check: True when the candidate
    repeats an approved question."""
    def check(item, draft_id):
        with conn.cursor() as cur:
            cur.execute(APPROVED_SQL, (owner_uid,))
            others = [(key, question) for key, question in cur.fetchall() if key != draft_id]
        return bool(compare(item, others, embed))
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
