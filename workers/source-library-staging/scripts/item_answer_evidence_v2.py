"""Check that each MC/MS answer and distractor has source-linked justification.

This establishes traceability, not clinical truth. A human reviewer must verify
that passages genuinely prove the key and disprove alternatives.
"""
from reference_matter import is_reference_passage


def check(item, trusted_passages):
    if not isinstance(item, dict) or not isinstance(trusted_passages, list):
        raise ValueError("Item and indexed passages required")
    if item.get("format") not in ("MC", "MS"):
        return [{"rule_id": "R-12.4", "message": "Answer evidence for this format not implemented"}]
    indexed = {p["passage_id"]: p for p in trusted_passages
               if isinstance(p, dict) and p.get("passage_id") and p.get("excerpt")}
    options = item.get("options")
    keys = item.get("key")
    mapping = item.get("distractor_evidence")
    if not isinstance(options, list) or not isinstance(keys, list) or not isinstance(mapping, dict):
        return [{"rule_id": "R-12.4", "message": "Missing options, key or option evidence map"}]
    ids = [o.get("id") for o in options if isinstance(o, dict)]
    if len(ids) != len(options) or len(set(ids)) != len(ids) or not keys or any(k not in ids for k in keys):
        return [{"rule_id": "R-12.4", "message": "Invalid option identifiers or key"}]
    issues = []
    # Option evidence must be visible in the item's own cited source packet,
    # not merely somewhere in the broader retrieval context.
    citations = item.get("evidence")
    cited_ids = {citation.get("passage_id") for citation in citations
                 if isinstance(citation, dict) and citation.get("passage_id")} if isinstance(citations, list) else set()
    if set(mapping) != set(ids):
        issues.append({"rule_id": "R-12.4", "message": "Every keyed and incorrect option needs evidence"})
    for option_id in ids:
        entry = mapping.get(option_id)
        if not isinstance(entry, dict):
            issues.append({"rule_id": "R-12.4", "message": "Missing evidence for option " + str(option_id)})
            continue
        if entry.get("verdict") != ("supports_key" if option_id in keys else "refutes_distractor"):
            issues.append({"rule_id": "R-12.4", "message": "Incorrect evidence verdict for " + str(option_id)})
        refs = entry.get("passage_ids")
        explanation = entry.get("explanation")
        if not isinstance(refs, list) or not refs or any(pid not in indexed for pid in refs):
            issues.append({"rule_id": "R-12.4", "message": "Unresolved option evidence for " + str(option_id)})
        if isinstance(refs, list) and any(pid not in cited_ids for pid in refs):
            issues.append({"rule_id": "R-12.4", "message":
                           "Option " + str(option_id) + " references evidence absent from item citations"})
        if (isinstance(refs, list) and refs and all(pid in indexed for pid in refs)
                and all(is_reference_passage(indexed[pid].get("excerpt")) for pid in refs)):
            issues.append({"rule_id": "R-12.4", "message":
                           "Option " + str(option_id) + " is supported only by reference-list text"})
        if not isinstance(explanation, str) or not explanation.strip():
            issues.append({"rule_id": "R-12.4", "message": "Missing option justification for " + str(option_id)})
        elif option_id not in keys and any(phrase in explanation.casefold() for phrase in (
                "does not mention", "not mentioned", "doesn't mention",
                "does not endorse", "doesn't endorse", "not endorsed",
                "no mention of", "absence of evidence", "not discussed in the passage")):
            issues.append({"rule_id": "R-2.4", "message":
                           "Option " + str(option_id) + " relies on source silence rather than demonstrated falsehood"})
        if option_id not in keys and isinstance(explanation, str) and isinstance(refs, list):
            # A true contributing mechanism cannot become a false distractor
            # merely by inventing a source hierarchy that the passage lacks.
            ranking = ("primary", "secondary", "dominant", "principal", "main factor", "most important")
            source_text = " ".join(indexed[pid]["excerpt"] for pid in refs if pid in indexed).casefold()
            if any(term in explanation.casefold() for term in ranking) and not any(term in source_text for term in ranking):
                issues.append({"rule_id": "R-2.4", "message":
                               "Option " + str(option_id) + " uses an unsupported source ranking to dismiss an alternative"})
    return issues
