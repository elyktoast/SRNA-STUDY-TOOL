"""Run the cross-book check on bank questions approved before that check existed.

Searches the indexed books a question does not already cite and asks the
reviewer whether each passage supports the key, supports another choice, or
conflicts with the key (item_cross_book_v2). Outcomes:

- corroborated: the agreeing passages are saved as corroborating_sources, so
  the rationale lists every book that supports the answer;
- no other book addresses it: the question stays as it is;
- a confirmed conflict: the question leaves the bank (status needs_revision,
  reason recorded) so it can be fixed or replaced;
- provider unavailable: nothing is written; the next run tries again.

Never publishes. Each run handles at most `limit` questions, oldest first.
"""
import json

SELECT_SQL = """
  select d.id::text, d.topic, d.question_json, d.screening_json, d.evidence_json
    from source_library_staging.generated_question_drafts_v2 d
   where d.owner_uid = %s::uuid and d.status = 'approved_for_bank' and d.question_format = 'MC'
     and not (coalesce(d.screening_json->'stages', '{}'::jsonb) ? 'cross_book')
   order by d.created_at
   limit %s
"""

UPDATE_SQL = """
  update source_library_staging.generated_question_drafts_v2
     set screening_json = %s::jsonb, question_json = %s::jsonb, status = %s
   where id = %s::uuid and owner_uid = %s::uuid and status = 'approved_for_bank'
"""


def corroborate_approved(conn_factory, owner_uid, environ, *, limit=10, reviewer=None, stage=None, search=None):
    if type(limit) is not int or not 1 <= limit <= 20:
        raise ValueError("Check 1 to 20 approved questions per request")
    if environ.get("AI_CROSS_BOOK_OPT_IN") != "true":
        raise ValueError("Cross-book check is not enabled")
    if stage is None:
        from item_cross_book_v2 import cross_book_stage as stage
    if search is None:
        from search_passages import search_many as search
    if reviewer is None:
        from screen_external_submissions_v2 import default_reviewer
        reviewer = default_reviewer(environ)
    outcomes = []
    with conn_factory() as conn:
        with conn.cursor() as cur:
            cur.execute(SELECT_SQL, (owner_uid, limit))
            rows = cur.fetchall()
        for draft_id, topic, question, screening, evidence in rows:
            report = stage(question, topic=topic, evidence_sources=evidence,
                           search_many=lambda owner, requests: search(conn, owner, requests),
                           owner_uid=owner_uid, reviewer=reviewer,
                           confirm=environ.get("AI_CONFIRM_FLAGS_OPT_IN") == "true")
            if report["status"] == "pending":
                outcomes.append({"draft_id": draft_id, "status": "still_pending",
                                 "provider_rule": report.get("provider_rule")})
                continue
            screening = {**screening, "stages": {**screening.get("stages", {}), "cross_book": report},
                         "cross_book_after_approval": True}
            status = "approved_for_bank"
            if report["status"] == "pass":
                supports = [{k: s[k] for k in ("passage_id", "textbook_id", "source", "quote")}
                            for s in report.get("sources", []) if s.get("relation") == "supports"]
                if report.get("corroboration") == "corroborated" and supports:
                    question = {**question, "corroborating_sources": supports}
                result = "corroborated" if question.get("corroborating_sources") else "no_other_book"
            else:
                status, result = "needs_revision", "conflict"
                screening["bank_hold"] = "cross_book_conflict_after_approval"
            with conn.cursor() as cur:
                cur.execute(UPDATE_SQL, (json.dumps(screening), json.dumps(question), status, draft_id, owner_uid))
            conn.commit()
            outcomes.append({"draft_id": draft_id, "status": result,
                             "books": len(question.get("corroborating_sources") or [])})
    return outcomes
