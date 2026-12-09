"""Goals step 7: a fixed test set of planted bad questions and known-good questions.

Rerun after every change to a model, prompt or check. Every planted question must
be held by the rule it was planted for, and every good question must clear the
deterministic checks. Deterministic plants run offline (unit tests and CI). Plants
that need a model reviewer (stem giveaway, second defensible answer, too easy,
another book contradicting the key)
run only when reviewers are supplied, against staging.

    python3 fixed_test_set_v2.py            # deterministic plants and good items
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURE = os.path.join(HERE, "fixtures", "fixed_test_set_v2.json")


def load(path=FIXTURE):
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if data.get("version") != 1 or not isinstance(data.get("cases"), list):
        raise ValueError("Unsupported fixed test set")
    return data["cases"]


def _rules(issues):
    return {i.get("rule_id") for i in issues if isinstance(i, dict)}


def deterministic_rules(case):
    """Rules the offline checks raise for one case."""
    import item_answer_evidence_v2
    import item_evidence_checks
    import item_text_checks
    from item_semantic_duplicates import screen, item_answer_text
    item = case["item"]
    passages = case.get("passages", {})
    rules = set()
    rules |= _rules(item_text_checks.check(item))
    rules |= _rules(item_evidence_checks.check(item, {
        pid: {"textbook_id": p["textbook_id"], "pdf_page": p["pdf_page"], "text": p["text"]}
        for pid, p in passages.items()}))
    rules |= _rules(item_answer_evidence_v2.check(item, [
        {"passage_id": pid, "excerpt": p["text"]} for pid, p in passages.items()]))
    if case.get("embedding") is not None:
        if screen(case["embedding"], case.get("neighbors", []), candidate_answer=item_answer_text(item)):
            rules.add("R-12.9")
    return rules


def model_rules(case, *, editorial_reviewer, weak_solver=None, auditor=None, corroboration_reviewer=None):
    """Rules the model reviewers raise for one case (staging only)."""
    if "other_book_passages" in case:
        # The cross-book plant brings its other-book passages, so no search runs.
        from item_cross_book_v2 import review
        if corroboration_reviewer is None:
            return set()
        return _rules(review(case["item"], case["other_book_passages"], corroboration_reviewer).get("issues", []))
    from item_board_quality_v2 import editorial
    report = editorial(case["item"], editorial_reviewer, weak_solver=weak_solver, auditor=auditor)
    return _rules(report.get("issues", []))


def run(cases, *, reviewers=None):
    """Return one result per case: planted cases must be held by their rule; good cases must not be held."""
    results = []
    for case in cases:
        if case["kind"] == "planted_model" and reviewers is None:
            results.append({"id": case["id"], "status": "skipped_needs_live_reviewers"})
            continue
        rules = deterministic_rules(case)
        if case["kind"] == "planted_model":
            rules |= model_rules(case, **reviewers)
        if case["kind"] == "good":
            ok = not (rules & set(case.get("must_not_raise", [])))
        else:
            ok = case["expect_rule"] in rules
        results.append({"id": case["id"], "status": "ok" if ok else "FAILED", "rules": sorted(r for r in rules if r)})
    return results


def main():
    results = run(load())
    failed = [r for r in results if r["status"] == "FAILED"]
    print(json.dumps({"results": results, "failed": len(failed)}, indent=1))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.path.insert(0, HERE)
    sys.exit(main())
