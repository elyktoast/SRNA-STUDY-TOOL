"""Goals 'done when' measurements for one batch window (read-only).

Every number comes from the drafts the batch saved: accepted and attempted,
recall share by the auditor (or counted as recall), how often the quick model
solved accepted application questions, the auditor's pass rate, question-type
mix, hold reasons by rule, and minutes per accepted question.
"""
import re

DRAFTS_SQL = """
  select status, question_json, screening_json, created_at
    from source_library_staging.generated_question_drafts_v2
   where owner_uid = %s::uuid and question_format = 'MC' and created_at >= %s::timestamptz
     and (%s::timestamptz is null or created_at < %s::timestamptz)
   order by created_at
"""


TASK_TYPES = (("test one specific fact", "recall"), ("identify the problem", "two-step"),
              ("include one patient", "hidden detail"), ("set two clinical goals", "competing goals"),
              ("decide whether a monitor", "artifact or real"), ("describe how a reading", "trend"),
              ("require a calculation", "calculation with a decision"), ("ask for the first", "FIRST or BEST action"))


def task_type(task):
    text = str(task or "").lower()
    return next((name for prefix, name in TASK_TYPES if prefix.lower() in text), "not recorded")


def level(screening, question):
    eq = (screening.get("stages") or {}).get("editorial_quality") or {}
    if eq.get("counted_as") == "recall":
        return "recall"
    return (eq.get("audit") or {}).get("reasoning_level") or question.get("reasoning_level") or "unknown"


def rules(screening):
    found = set()
    for stage in (screening.get("stages") or {}).values():
        for issue in (stage or {}).get("issues") or []:
            if isinstance(issue, dict) and issue.get("rule_id"):
                found.add(issue["rule_id"])
    return found


def report(rows):
    accepted = [r for r in rows if r[0] == "approved_for_bank"]
    levels = [level(s or {}, q or {}) for _, q, s, _ in accepted]
    application = [r for r, lv in zip(accepted, levels) if lv in ("application", "analysis")]
    solved = sum(1 for _, _, s, _ in application
                 if ((s.get("stages") or {}).get("editorial_quality") or {}).get("weak_solver", {}).get("answered_correctly"))
    audits = [((s.get("stages") or {}).get("editorial_quality") or {}).get("audit") or {} for _, _, s, _ in accepted]
    audited = [a for a in audits if a.get("status")]
    types = {}
    for _, q, s, _ in accepted:
        t = task_type((s or {}).get("question_task"))
        types[t] = types.get(t, 0) + 1
    holds = {}
    for status, _, s, _ in rows:
        if status != "approved_for_bank":
            for rule in rules(s or {}):
                holds[rule] = holds.get(rule, 0) + 1
    minutes = ((rows[-1][3] - rows[0][3]).total_seconds() / 60) if len(rows) > 1 else 0
    def share(n, d):
        return round(n / d, 3) if d else None
    return {"drafts": len(rows), "accepted": len(accepted),
            "acceptance_rate": share(len(accepted), len(rows)),
            "recall_share": share(levels.count("recall"), len(levels)),
            "weak_solver_rate_on_application": share(solved, len(application)),
            "auditor_pass_rate": share(sum(a.get("status") == "pass" for a in audited), len(audited)),
            "question_types": dict(sorted(types.items(), key=lambda kv: -kv[1])),
            "holds_by_rule": dict(sorted(holds.items(), key=lambda kv: -kv[1])[:12]),
            "minutes_per_accepted": round(minutes / len(accepted), 1) if accepted else None}


def batch_report(conn, owner_uid, since, until=None):
    if not isinstance(since, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?", since):
        raise ValueError("since must be an ISO timestamp")
    with conn.cursor() as cur:
        cur.execute(DRAFTS_SQL, (owner_uid, since, until, until))
        return report(cur.fetchall())
