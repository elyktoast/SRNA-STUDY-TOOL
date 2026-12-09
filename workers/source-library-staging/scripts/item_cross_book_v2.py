"""Cross-book check (goals: one book's claim against every other indexed book).

A question's choices are checked only against the passages they cite. This
stage looks past them: it searches the other indexed books for the fact the
key rests on, and an independent reviewer marks each passage found as
supporting, conflicting with, or not addressing that fact. Every support or
conflict must quote the passage exactly, so a reviewer cannot invent a
disagreement.

Outcome, stored as the cross_book screening stage:
  corroborated   another book supports the key's fact          -> pass
  single_source  no other book addresses it                     -> pass, labelled
  conflict       another book states something different, or
                 makes a different choice correct under this stem -> flag (held)
  pending        the search or the reviewer was unavailable     -> held, retried later

A conflict is held so the author can either cite the stricter source, or make
the stem name the condition that settles the difference (for example
"supine" when books give different ages for different positions).
"""
import re

RULE = "R-2.9"
MAX_PASSAGES = 6
PER_BOOK = 2
QUOTE_MIN, QUOTE_MAX = 12, 400
RELATIONS = ("supports", "conflicts", "supports_other", "unrelated")


def _norm(text):
    return " ".join(re.sub(r"[^0-9a-z%./]+", " ", str(text).casefold()).split())


def _key_option(item):
    key = (item.get("key") or [None])[0]
    return next((o for o in item.get("options", []) if isinstance(o, dict) and o.get("id") == key), None)


def claim(item):
    """The fact the key rests on, in the writer's own words."""
    option = _key_option(item)
    rationale = item.get("rationale") if isinstance(item.get("rationale"), dict) else {}
    why = rationale.get("why_key_wins") or ((item.get("distractor_evidence") or {}).get(
        (item.get("key") or [""])[0]) or {}).get("explanation", "")
    return {"stem": str(item.get("stem", ""))[:1200], "key_text": str((option or {}).get("text", ""))[:300],
            "key_reason": str(why)[:800],
            "other_choices": [{"id": o["id"], "text": str(o.get("text", ""))[:300]}
                              for o in item.get("options", []) if isinstance(o, dict) and o is not option]}


def queries(item, topic):
    """Short searches: full-text search ANDs every word, so long text finds nothing."""
    option = _key_option(item) or {}
    out = []
    for q in (topic, option.get("text"), " ".join(filter(None, [topic, option.get("text")]))):
        if isinstance(q, str) and q.strip() and q.strip() not in out:
            out.append(q.strip()[:200])
    return out


def other_book_passages(search_many, owner_uid, item, topic, cited_ids, cited_books):
    """Passages from other books (then other passages of cited books), at most PER_BOOK per book."""
    requests = [(q, {"limit": 12}) for q in queries(item, topic)]
    if not requests:
        return []
    found = {}
    for batch in search_many(owner_uid, requests):
        for p in batch:
            if p["passage_id"] not in cited_ids and p["passage_id"] not in found:
                found[p["passage_id"]] = p
    ranked = sorted(found.values(), key=lambda p: (p["textbook_id"] in cited_books, -p.get("rank", 0)))
    per_book, chosen = {}, []
    for p in ranked:
        if per_book.get(p["textbook_id"], 0) < PER_BOOK:
            per_book[p["textbook_id"]] = per_book.get(p["textbook_id"], 0) + 1
            chosen.append(p)
        if len(chosen) == MAX_PASSAGES:
            break
    return chosen


def _label(p):
    return f"{p.get('filename', 'textbook')}, PDF p. {p.get('pdf_page_start')}"


def _normalize(response, by_id, others):
    """Usable verdicts, one per searched passage, or None.

    Staging showed both providers sometimes omit option_id, send a null quote
    for 'unrelated', or skip a passage. Shape slips are repaired; a passage
    with no verdict counts as unrelated (silence is never support or
    conflict). Only an answer with no usable verdict at all is rejected.
    Quotes are still checked against the passage afterwards.
    """
    verdicts = response.get("verdicts") if isinstance(response, dict) else None
    if not isinstance(verdicts, list):
        return None
    out = {}
    for v in verdicts:
        if not isinstance(v, dict) or v.get("passage_id") not in by_id or v["passage_id"] in out:
            continue
        relation = v.get("relation")
        option = v.get("option_id")
        if relation not in RELATIONS or (relation == "supports_other" and option not in others):
            relation, option = "unrelated", None
        reason = v.get("reason") if isinstance(v.get("reason"), str) and v.get("reason").strip() else "No reason given"
        out[v["passage_id"]] = {"passage_id": v["passage_id"], "relation": relation,
                                "quote": v.get("quote") if isinstance(v.get("quote"), str) else "",
                                "reason": reason[:300], "option_id": option if relation == "supports_other" else None}
    if not out:
        return None
    for pid in by_id:
        out.setdefault(pid, {"passage_id": pid, "relation": "unrelated", "quote": "",
                             "reason": "No verdict returned", "option_id": None})
    return [out[pid] for pid in by_id]


def review(item, passages, reviewer, *, confirm=False):
    """Run the independent judgment and check its quotes. Returns the stage report."""
    base = {"can_publish": False, "human_review_required": True, "clinical_truth_verified": False}
    if item.get("format") != "MC":
        return {**base, "status": "pass", "issues": [], "corroboration": "not_applicable"}
    if not passages:
        return {**base, "status": "pass", "issues": [], "corroboration": "single_source",
                "searched_passages": []}
    by_id = {p["passage_id"]: p for p in passages}
    others = {o["id"] for o in claim(item)["other_choices"]}
    request = None
    try:
        request = {"step": "corroboration_review", "rules_version": "2.0", "auto_publish": False,
                             "independent": True, "format": "MC", "claim": claim(item),
                             "passages": [{"passage_id": p["passage_id"], "source": _label(p),
                                           "excerpt": p["excerpt"][:3000]} for p in passages]}
        try:
            response = reviewer(request)
        except Exception as exc:
            # One retry for a transient upstream failure (staging run 3: three
            # checks ended PROVIDER_UPSTREAM). Rate limits are paced upstream.
            # The retry goes to Groq, a different provider, so it also covers a
            # Workers AI rate limit (staging re-check: every first try hit one).
            request = {**request, "fallback": True}
            response = reviewer(request)
        verdicts = _normalize(response, by_id, others)
        if verdicts is None and not request.get("fallback"):
            # An unusable answer also gets the Groq retry once.
            verdicts = _normalize(reviewer({**request, "fallback": True}), by_id, others)
        if verdicts is None:
            raise ValueError("Corroboration answer unusable")
        checked = []
        for v in verdicts:
            if v["relation"] != "unrelated":
                quote = v["quote"]
                if (not isinstance(quote, str) or not QUOTE_MIN <= len(quote) <= QUOTE_MAX
                        or _norm(quote) not in _norm(by_id[v["passage_id"]]["excerpt"])):
                    # An unverifiable quote cannot establish support or conflict.
                    v = {**v, "relation": "unrelated", "reason": "Quote not found in passage; ignored"}
            checked.append(v)
    except Exception as exc:
        return {**base, "status": "pending", "issues": [],
                "provider_rule": getattr(exc, "rule", "REVIEW_RESPONSE_INVALID")}
    sources = [{"passage_id": v["passage_id"], "textbook_id": by_id[v["passage_id"]]["textbook_id"],
                "source": _label(by_id[v["passage_id"]]), "relation": v["relation"],
                "quote": v["quote"] if v["relation"] != "unrelated" else None, "reason": v["reason"],
                "option_id": v["option_id"] if v["relation"] == "supports_other" else None}
               for v in checked]
    conflicts = [s for s in sources if s["relation"] in ("conflicts", "supports_other")]
    supports = [s for s in sources if s["relation"] == "supports"]
    if conflicts and confirm:
        # A conflict holds the question only when a fresh review repeats it.
        again = review(item, passages, reviewer)
        if again["status"] in ("pass", "flag"):
            repeated = {s["passage_id"] for s in again.get("sources", [])
                        if s["relation"] in ("conflicts", "supports_other")}
            conflicts = [s for s in conflicts if s["passage_id"] in repeated]
            if not conflicts:
                return {**base, "status": "pass", "issues": [],
                        "corroboration": "corroborated" if supports else "single_source", "sources": sources,
                        "confirmation": {"status": "cleared", "rereviewed": True}}
    if conflicts:
        issues = [{"rule_id": RULE, "field": "key",
                   "message": (f"Another textbook supports choice {s['option_id']} ({s['source']}): {s['reason']}"
                               if s["option_id"] else f"Another textbook disagrees ({s['source']}): {s['reason']}"),
                   "passage_id": s["passage_id"]} for s in conflicts]
        return {**base, "status": "flag", "issues": issues, "corroboration": "conflict", "sources": sources}
    return {**base, "status": "pass", "issues": [],
            "corroboration": "corroborated" if supports else "single_source", "sources": sources}


def cross_book_stage(item, *, topic, evidence_sources, search_many, owner_uid, reviewer, confirm=False):
    """Search the other books and judge them; never raises."""
    try:
        cited_ids = {s["passage_id"] for s in evidence_sources}
        cited_books = {s["textbook_id"] for s in evidence_sources}
        passages = other_book_passages(search_many, owner_uid, item, topic, cited_ids, cited_books)
    except Exception:
        return {"status": "pending", "issues": [], "can_publish": False, "human_review_required": True,
                "clinical_truth_verified": False, "provider_rule": "SEARCH_UNAVAILABLE"}
    return review(item, passages, reviewer, confirm=confirm)
