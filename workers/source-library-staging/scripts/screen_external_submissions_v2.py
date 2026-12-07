"""Screen MC questions written outside the tool (goals: Claude writes, the tool checks).

A submission is a finished MC question in the generator's item shape whose
evidence cites indexed passage IDs. It runs through every screening stage the
generator uses, with the tool's own rewrite turned off, and is stored as a
normal private staging draft. Clean drafts go through the same bank
acceptance as batch questions; anything else is held with its reasons so the
author can revise and resubmit. Nothing is published.
"""
from types import SimpleNamespace

AUTHOR_MAX = 80


def _args(owner_uid, topic, item, *, submission_id="external", textbook_id=None):
    for field in ("mode", "domain", "section", "objective"):
        if not isinstance(item.get(field), str) or not item[field].strip():
            raise ValueError("Submission needs mode, domain, section and objective")
    return SimpleNamespace(owner_uid=owner_uid, topic=topic, mode=item["mode"], domain=item["domain"],
                           section=item["section"], objective=item["objective"], format="MC",
                           item_id=submission_id, textbook_id=textbook_id, textbook_ids=None,
                           section_id=None, include_subsections=False, page_start=None, page_end=None,
                           limit=20, execute=True, confirm_paid_calls=True)


def _summary(saved, result):
    stages = (result.get("screening") or {}).get("stages") or {}
    held = {}
    for name, report in stages.items():
        if isinstance(report, dict) and report.get("status") not in ("passed", "skipped", None):
            held[name] = [issue.get("message") if isinstance(issue, dict) else str(issue)
                          for issue in (report.get("issues") or [])][:8]
    out = {"draft_status": saved["status"], "stages": held}
    if saved.get("acceptance_hold"):
        out["acceptance_hold"] = saved["acceptance_hold"]
    return out


def claim_next(conn, owner_uid):
    with conn.cursor() as cur:
        cur.execute("""
          update source_library_staging.external_question_submissions
             set status='screening'
           where id = (select id from source_library_staging.external_question_submissions
                        where owner_uid=%s::uuid and status='submitted'
                        order by submitted_at limit 1 for update skip locked)
          returning id::text, author, topic, item_json
        """, (owner_uid,))
        row = cur.fetchone()
    conn.commit()
    return row


def finish(conn, submission_id, *, status, draft_id=None, result=None, error=None):
    import json
    with conn.cursor() as cur:
        cur.execute("""
          update source_library_staging.external_question_submissions
             set status=%s, draft_id=%s::uuid, result_json=%s::jsonb, error=%s, screened_at=now()
           where id=%s::uuid and status='screening'
        """, (status, draft_id, None if result is None else json.dumps(result),
              None if error is None else error[:2000], submission_id))
    conn.commit()


def screen_submission(conn, owner_uid, submission, environ, secret, *,
                      execute=None, save=None, accept=None, duplicate_checker=None, semantic_lookup_factory=None):
    """Screen one claimed submission row; returns (status, draft_id, summary)."""
    if execute is None:
        from run_grounded_generation_v2 import execute
    if save is None:
        from item_draft_storage_v2 import save
    if accept is None or duplicate_checker is None:
        from item_batch_acceptance_v2 import accept_generated_batch_draft, bank_duplicate_checker
        accept = accept or accept_generated_batch_draft
        duplicate_checker = duplicate_checker or bank_duplicate_checker
    _id, author, topic, item = submission
    if not isinstance(author, str) or not 1 <= len(author.strip()) <= AUTHOR_MAX:
        raise ValueError("Invalid submission author")
    from run_grounded_generation_v2 import _cited_passage_ids
    cited = _cited_passage_ids(item)
    if not cited:
        raise ValueError("Submission cites no indexed passages")
    # The draft is filed under the book of the key's first cited passage and
    # scoped to every book the question cites.
    with conn.cursor() as cur:
        cur.execute("""
          select p.id::text, p.textbook_id::text from source_library_staging.passages p
            join source_library_staging.textbooks t on t.id = p.textbook_id
           where p.id = any(%s::uuid[]) and t.owner_uid = %s::uuid and t.status = 'ready'
        """, (list(dict.fromkeys(cited)), owner_uid))
        book_of = dict(cur.fetchall())
    if cited[0] not in book_of:
        raise ValueError("First cited passage is not in a ready textbook you own")
    books = list(dict.fromkeys(book_of[pid] for pid in cited if pid in book_of))
    if len(books) > 8:
        raise ValueError("Cite passages from at most 8 textbooks")
    args = _args(owner_uid, topic, item, submission_id=_id, textbook_id=books[0])
    args.textbook_ids = books if len(books) > 1 else None
    # The semantic index is required for the duplicate stage to complete;
    # without it the question can never be accepted.
    lookup = semantic_lookup_factory(conn, owner_uid, args.textbook_id) if semantic_lookup_factory else None
    result = execute(conn, args, environ, external_candidate=item, external_author=author.strip(),
                     hold_duplicates_before_review=True, semantic_lookup=lookup)
    saved = save(conn, {**result["save_payload"], "owner_uid": owner_uid})
    if saved["status"] == "pending_review":
        saved = accept(conn, owner_uid=owner_uid, saved=saved, result=result,
                       duplicate_check=duplicate_checker(conn, owner_uid, secret))
    status = "accepted" if saved["status"] == "approved_for_bank" else "held"
    return status, saved["draft_id"], _summary(saved, result)


def screen_pending(conn_factory, owner_uid, environ, secret, *, limit=1, screen=screen_submission,
                   semantic_lookup_factory=None):
    """Screen up to `limit` queued submissions, oldest first."""
    if type(limit) is not int or not 1 <= limit <= 5:
        raise ValueError("Screen 1 to 5 submissions per request")
    outcomes = []
    for _ in range(limit):
        with conn_factory() as conn:
            row = claim_next(conn, owner_uid)
            if row is None:
                break
            try:
                status, draft_id, summary = (screen(conn, owner_uid, row, environ, secret,
                                                    semantic_lookup_factory=semantic_lookup_factory)
                                             if semantic_lookup_factory else screen(conn, owner_uid, row, environ, secret))
            except ValueError as exc:
                conn.rollback()
                finish(conn, row[0], status="failed", error=str(exc))
                outcomes.append({"submission_id": row[0], "status": "failed", "error": str(exc)})
                continue
            except Exception as exc:
                conn.rollback()
                # Unavailable reviewers are not the question's fault: requeue it.
                with conn.cursor() as cur:
                    cur.execute("update source_library_staging.external_question_submissions set status='submitted' "
                                "where id=%s::uuid and status='screening'", (row[0],))
                conn.commit()
                outcomes.append({"submission_id": row[0], "status": "requeued", "error": type(exc).__name__})
                break
            finish(conn, row[0], status=status, draft_id=draft_id, result=summary)
            outcomes.append({"submission_id": row[0], "status": status, "draft_id": draft_id, **summary})
    return outcomes
