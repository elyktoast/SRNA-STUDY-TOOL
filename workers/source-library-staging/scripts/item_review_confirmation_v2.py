"""Confirm a model reviewer's flags before they hold a question.

Four staging rounds on the same Claude-written questions showed reviewer
verdicts changing with nothing changed in the question: a counterfactual that
passed in round 2 failed in round 4, explanations that passed in round 3 were
flagged in round 4. A held question then says more about the draw than about
the question.

So a flagged report gets one fresh, independent re-review. An issue holds the
question only when the second review raises the same issue again (same rule and
field). Issues the second review does not repeat are recorded as unconfirmed.
If the re-review is unavailable the first report stands: a flag is never
cleared without a second look.
"""


def _key(issue):
    return (issue.get("rule_id"), issue.get("field"))


def _rerun(rerun):
    try:
        second = rerun()
    except Exception:
        return None
    if not isinstance(second, dict) or second.get("status") not in ("pass", "flag"):
        return None
    return second


def _split(first, second):
    repeated = {_key(i) for i in second.get("issues", []) if isinstance(i, dict)}
    kept = [i for i in first["issues"] if _key(i) in repeated]
    dropped = [i for i in first["issues"] if _key(i) not in repeated]
    return kept, dropped


def _record(kept, dropped):
    return {"status": "confirmed" if kept else "cleared", "rereviewed": True,
            "unconfirmed": [{"rule_id": i.get("rule_id"), "field": i.get("field"),
                             "message": str(i.get("message", ""))[:300]} for i in dropped]}


def confirm_explanation(first, rerun):
    """Explanation evidence: keep only fields flagged twice; carry support from both reviews."""
    if not isinstance(first, dict) or first.get("status") != "flag":
        return first
    second = _rerun(rerun)
    if second is None:
        return {**first, "confirmation": {"status": "unavailable"}}
    kept, dropped = _split(first, second)
    held_fields = {i.get("field") for i in kept}
    support = [s for s in first.get("source_support", []) + second.get("source_support", [])
               if isinstance(s, dict) and not held_fields & set(s.get("fields", []))]
    return {**first, "status": "flag" if kept else "pass", "issues": kept,
            "source_support": support, "confirmation": _record(kept, dropped)}


def confirm_editorial(first, rerun):
    """Editorial quality: keep only criteria flagged twice.

    A counterfactual is a fresh blind solve on the changed stem, so when the
    second review's verification passes it replaces the first's.
    """
    if not isinstance(first, dict) or first.get("status") != "flag":
        return first
    second = _rerun(rerun)
    if second is None:
        return {**first, "confirmation": {"status": "unavailable"}}
    kept, dropped = _split(first, second)
    merged = {**first, "status": "flag" if kept else "pass", "issues": kept,
              "confirmation": _record(kept, dropped)}
    kept_rules = {i.get("rule_id") for i in kept}
    checks = dict(first.get("checks") or {})
    second_checks = second.get("checks") or {}
    for name, value in checks.items():
        if value == "flag" and second_checks.get(name) == "pass":
            checks[name] = "pass"
    merged["checks"] = checks
    proof = second.get("counterfactual_verification")
    if ("R-5.3" not in kept_rules and isinstance(proof, dict) and proof.get("status") == "pass"):
        merged["counterfactual_verification"] = proof
    if "R-1.4" not in kept_rules and isinstance(second.get("weak_solver"), dict):
        merged["weak_solver"] = second["weak_solver"]
    if not any(str(r).startswith("R-20.") for r in kept_rules) and isinstance(second.get("audit"), dict) \
            and second["audit"].get("status") in ("pass", "flag"):
        merged["audit"] = {**second["audit"], "status": "pass", "issues": []}
    return merged
