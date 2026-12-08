"""Class answer signals for NCE Board Questions.

Reads the site's per-question calibration (public.mbu_item_calibration: first-attempt
p-value across classmates) for NCE questions and flags the ones the class data says are weak:

- below_chance: fewer than 1 in 4 first attempts correct on a 4-choice question once
  MIN_LEARNERS classmates have answered it. A wrong choice is pulling harder than the key,
  which usually means a miskey or a second defensible answer. These are pulled from the site.
- near_universal: MIN_LEARNERS or more classmates and at least NEAR_UNIVERSAL correct. The
  question does not separate anyone; it stays on the site but is reported so the writer
  and recall counts can be tuned.

Question IDs on the site are <bank key>-NCE-<first 8 of draft id>, so signals are keyed by
that 8-character prefix.
"""
import re

MIN_LEARNERS = 8
BELOW_CHANCE = 0.25
NEAR_UNIVERSAL = 0.95
_ID = re.compile(r"NCE-([0-9a-f]{8})$", re.I)

SQL = """
select question_id, unique_learners, p_value
  from public.mbu_item_calibration
 where question_id ~* 'NCE-[0-9a-f]{8}$' and unique_learners >= %s and p_value is not null
"""


def classify(rows, min_learners=MIN_LEARNERS):
    """rows: (question_id, unique_learners, p_value). Returns {draft8: {signal, learners, p}}."""
    out = {}
    for qid, learners, p in rows:
        match = _ID.search(str(qid or ""))
        if not match or (learners or 0) < min_learners or p is None:
            continue
        if p < BELOW_CHANCE:
            signal = "below_chance"
        elif p >= NEAR_UNIVERSAL:
            signal = "near_universal"
        else:
            continue
        out[match.group(1).lower()] = {"signal": signal, "learners": int(learners), "p": round(float(p), 3)}
    return out


def fetch(conn, min_learners=MIN_LEARNERS):
    """Class signals from the live calibration table; empty if the table can't be read."""
    try:
        with conn.cursor() as cur:
            cur.execute(SQL, (min_learners,))
            return classify(cur.fetchall(), min_learners)
    except Exception as error:  # the export must not fail because class data is unavailable
        conn.rollback()
        print(f"class signals unavailable: {type(error).__name__}")
        return {}


def pulls(signals, draft_ids):
    """Map full draft IDs to a left-out reason for every below-chance question."""
    skip = {}
    for draft_id in draft_ids:
        s = signals.get(str(draft_id)[:8].lower())
        if s and s["signal"] == "below_chance":
            skip[draft_id] = (f"class data: {round(s['p'] * 100)}% of {s['learners']} classmates correct "
                              "on first try (below chance); check the key and the strongest wrong choice")
    return skip
