"""Rewrite 'the source states that X' rationale sentences to state X directly (rule R-9.4).

Only removes the attribution clause; the fact and its citation are unchanged, so the
explanation stays tied to the same passages. Returns None for a sentence the rewrite
cannot fix cleanly (for example 'the passage describes X as Y'), which needs a hand edit.
"""
import re

from item_text_checks import BOOK_VOICE

CLAUSE = re.compile(
    r"\b(?:the |both )?(?:supplied |cited |indexed |selected )?(?:source|passage|excerpt|text|textbook)s?\s+(?:\w+ly\s+)?"
    r"(?:states?|says|notes?|reports?|indicates?|adds?|mentions?|explains?)\s+(?:that\s+)?", re.I)


def _cap(text, at):
    return text[:at] + text[at:at + 1].upper() + text[at + 1:] if at < len(text) else text


def _hand_edits():
    import json, os
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "rationale_voice_hand_edits.json")
    with open(path, encoding="utf-8") as handle:
        return json.load(handle)


HAND_EDITS = _hand_edits()


def repair_text(text):
    if isinstance(text, str):
        for old, new in HAND_EDITS.items():
            text = text.replace(old, new)
    if not isinstance(text, str) or not (BOOK_VOICE.search(text) or CLAUSE.search(text)):
        return text
    out, pos, removed = [], 0, False
    for m in CLAUSE.finditer(text):
        out.append(text[pos:m.start()])
        pos, removed = m.end(), True
    fixed = "".join(out) + text[pos:]
    if removed:
        # "states that X and that Y" loses its verb: the second "that" now dangles.
        fixed = re.sub(r"\b(and|but|or),? that\b(,?)", r"\1\2", fixed)
    # Re-capitalize the first word of each sentence the clause used to start.
    fixed = re.sub(r"(^|[.!?]\s+)([a-z])", lambda m: m.group(1) + m.group(2).upper(), fixed)
    fixed = re.sub(r"\s{2,}", " ", fixed).replace(" ,", ",")
    return None if BOOK_VOICE.search(fixed) else fixed


def repair_item(item):
    """Return (repaired copy, list of fields needing a hand edit).

    Covers every field the R-9.4 check reads: rationale text fields, the
    distractor breakdown, and each distractor_evidence explanation.
    """
    import copy
    item = copy.deepcopy(item)
    manual = []

    def fix(container, key, label):
        new = repair_text(container[key])
        if new is None:
            manual.append(label)
        else:
            container[key] = new

    r = item.get("rationale") if isinstance(item.get("rationale"), dict) else {}
    for key, value in list(r.items()):
        if isinstance(value, str):
            fix(r, key, "rationale." + key)
    breakdown = r.get("distractor_breakdown") or {}
    for key, value in list(breakdown.items()):
        if isinstance(value, str):
            fix(breakdown, key, "rationale.distractor_breakdown." + key)
    for key, value in (item.get("distractor_evidence") or {}).items():
        if isinstance(value, dict) and isinstance(value.get("explanation"), str):
            fix(value, "explanation", "distractor_evidence." + key)
    return item, manual
