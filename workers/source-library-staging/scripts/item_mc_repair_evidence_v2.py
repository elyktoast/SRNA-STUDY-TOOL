"""Bounded source lookups for an MC source repair before its sole rewrite.

Uses the original owner, book and page/section scope. No model calls or writes.
"""
import re
from build_question_evidence import build_evidence


_REASON_PREFIX = "Explanatory claim lacks affirmative indexed support:"
_CLAIM_FILLER = re.compile(
    r"\b(?:no|not|none|any|source|sources|passage|passages|cited|span|spans|does|do|did|doesn't|lacks?|"
    r"missing|statement|states?|stating|that|this|these|those|the|a|an|in|on|of|for|to|as|is|are|be|"
    r"confirms?|confirming|supports?|supported|links?|linking|identif(?:y|ies)|refutes?|refuting|"
    r"discuss(?:es)?|mentions?|establish(?:es)?|shows?|says?|case|claim|premise|only|with|by|it|its|"
    r"can|cannot|could|may|fails?|lacks?|from|about|between|whether|which|while|but|and|or|nor|clinical|asserted|indexed|affirmative)\b", re.I)


def claim_query(message):
    """Search words for the fact a reviewer said the cited passage lacks.

    'Source does not identify tetracaine as an ester' -> 'tetracaine ester'. None when
    the reason names no clinical terms (for example a reviewer formatting failure)."""
    text = str(message or "").replace("\u2011", "-").replace("\u2010", "-")
    if text.startswith(_REASON_PREFIX):
        text = text[len(_REASON_PREFIX):]
    if re.search(r"asserted support without|too short or too long|no clinical (?:premise|claim)", text, re.I):
        return None
    words = [w for w in re.findall(r"[^\W_][\w'‑-]*", _CLAIM_FILLER.sub(" ", text)) if len(w) > 1]
    return " ".join(words[:6]) if len(words) >= 2 else None


def claim_lookups(conn, owner_uid, issues, existing, per_claim=2, cap=4):
    """Passages from ANY indexed book that state the specific missing facts.

    The item's first search was scoped to one book and section, so a true background
    fact (a drug's class, a monitor's mechanism) is often indexed elsewhere. Searching
    for the reviewer's named gap lets the rewrite cite it instead of deleting it."""
    found, seen_queries = [], set()
    for issue in issues:
        if issue.get("rule_id") != "R-2.4":
            continue
        query = claim_query(issue.get("message"))
        if not query or query in seen_queries:
            continue
        seen_queries.add(query)
        # Every word must match, so a long gap ('table raise transducer below heart')
        # can find nothing; fall back to its leading terms, never below two words.
        words, packet = query.split(), {"sources": []}
        for size in dict.fromkeys((len(words), 3, 2)):
            if size > len(words):
                continue
            try:
                packet = build_evidence(conn, owner_uid, " ".join(words[:size]), balance_books=True, limit=4)
            except ValueError:
                continue
            if packet["sources"]:
                break
        added = 0
        for passage in packet["sources"]:
            if passage["passage_id"] in existing:
                continue
            existing.add(passage["passage_id"])
            found.append(passage)
            added += 1
            if added == per_claim or len(found) == cap:
                break
        if len(found) == cap:
            break
    return found


def supplement(conn, args, item, issues):
    flagged = set()
    for issue in issues:
        if issue.get("rule_id") not in ("R-2.4", "R-12.4"):
            continue
        match = re.fullmatch(r"(?:rationale\.distractor_breakdown|distractor_evidence)\.([A-D])",
                             issue.get("field", ""))
        option_id = match[1] if match else issue.get("option_id")
        if option_id in ("A", "B", "C", "D"):
            flagged.add(option_id)
        if (issue.get("rule_id") == "R-2.4"
                and issue.get("field") == "concept_card.counterfactual"
                and isinstance(item.get("key"), list)):
            # A named alternate method needs its own positive definition. A
            # table listing its acronym cannot establish its measured quantity.
            flagged.update(o["id"] for o in item.get("options", [])
                           if isinstance(o, dict) and o.get("id") in ("A", "B", "C", "D")
                           and o["id"] not in item["key"])
    books = getattr(args, "textbook_ids", None) or [args.textbook_id]
    existing = {citation.get("passage_id") for citation in item.get("evidence", [])
                if isinstance(citation, dict)}
    claims = claim_lookups(conn, args.owner_uid, issues, existing)
    if not flagged or not all(books):
        return claims
    groups = []
    for option in item.get("options", []):
        if option.get("id") not in flagged or not isinstance(option.get("text"), str):
            continue
        from item_option_retrieval_audit_v2 import _content_fallback, _stem_anchor
        stem = item.get("stem") if isinstance(item.get("stem"), str) else ""
        # A long choice rarely matches every word; fall back to its most
        # specific words, anchored to the stem first.
        queries = list(dict.fromkeys(q for q in (option["text"],
                       _content_fallback(option["text"], _stem_anchor(stem, option["text"])),
                       _content_fallback(option["text"])) if q))
        by_book = []
        for book in books:
            found = []
            for query in queries:
                try:
                    packet = build_evidence(conn, args.owner_uid, query, textbook_id=book, limit=2,
                                            section_id=args.section_id, include_subsections=args.include_subsections,
                                            page_start=args.page_start, page_end=args.page_end)
                except ValueError:
                    continue
                found = [p for p in packet["sources"] if p["textbook_id"] == book]
                if found:
                    break
            by_book.append(found)
        groups.append([group[index] for index in range(2) for group in by_book if index < len(group)])
    result = list(claims)
    # Give each flagged option a chance at one new passage before taking a second.
    for index in range(max((len(group) for group in groups), default=0)):
        for group in groups:
            if index >= len(group):
                continue
            passage = group[index]
            if passage["passage_id"] in existing:
                continue
            existing.add(passage["passage_id"])
            result.append(passage)
            if len(result) == 4 + len(claims):
                return result
    return result
